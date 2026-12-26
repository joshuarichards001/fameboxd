// Fetches recent Letterboxd activity from public RSS feeds. Updates each
// person's diary file in src/data/people/, shared film facts in films.json,
// and the lastWatched field in people.json.
// Run via `npm run fetch-activity`; the GitHub Action does this daily. The
// build never fetches — it only reads the committed JSON, so a Letterboxd
// outage can't break deploys.
//
// The feed returns the ~50 most recently logged entries, so each diary is
// merged rather than overwritten: the feed adds and updates entries, and
// nothing is removed for being absent from it (see mergeEntries).
//
// Diary files are normalized — film facts live once in films.json, entries
// one per line — see PersonDiaryFile in src/functions/activity.ts. Merging
// happens on the flat entries, so this script hydrates on read and packs on
// write; nothing in between needs to know the stored shape.

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { posterBase, readFilms, writeFilms } from "./films-file.mjs";
import { getText as get } from "./http.mjs";
import { readPeopleFiles, writePerson } from "./people-files.mjs";

const PEOPLE_PATH = fileURLToPath(
	new URL("../src/data/people.json", import.meta.url),
);

const CONCURRENCY = 4;

const decode = (s) =>
	s
		.replace(/&#0?39;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));

const serialize = (data) => JSON.stringify(data, null, "  ") + "\n";

// Flat entries -> the stored shape. Entries keep one line each, so a new watch
// stays a one-line commit diff. Film facts are packed separately in films.json.
export function packEntries(entries) {
	return entries.map((e) => {
		const packed = { s: e.slug, d: e.watchedDate ?? null, r: e.rating ?? null };
		if (e.rewatch) packed.w = 1;
		if (e.liked) packed.l = 1;
		return packed;
	});
}

// The film facts behind the merged entries, keyed by slug. Built from the
// entries rather than accumulated, so a film whose last entry has aged out of
// every diary leaves films.json with it — otherwise the file would only ever
// grow, holding metadata nothing references.
//
// Values are only ever gap-filled, never overwritten: an entry that predates
// tmdb ids in the feed must not blank an id we have, and — the reason this
// matters most — the feed carries no poster for older entries, so a poster
// backfilled by fetch-posters.mjs must survive every subsequent run.
function mergeFilms(previousFilms, byUsername) {
	const films = {};
	for (const entries of Object.values(byUsername)) {
		for (const e of entries) {
			const seen = films[e.slug];
			if (!seen) {
				const prev = previousFilms[e.slug];
				films[e.slug] = [
					e.title,
					e.year ?? null,
					e.tmdb ?? prev?.[2] ?? null,
					e.poster ?? prev?.[3] ?? null,
				];
				continue;
			}
			if (seen[2] == null && e.tmdb != null) seen[2] = e.tmdb;
			if (seen[3] == null && e.poster != null) seen[3] = e.poster;
		}
	}
	return films;
}

// The stored shape -> flat entries, mirroring loadActivity in activity.ts.
export function unpackActivity(file, films) {
	const out = {};
	for (const [username, person] of Object.entries(file ?? {})) {
		const entries = person.entries;
		out[username] = entries.map((e) => {
			const [title, year, tmdb, poster] = films[e.s] ?? [e.s, null, null, null];
			return {
				slug: e.s,
				title,
				year,
				tmdb,
				poster: poster ?? null,
				watchedDate: e.d ?? null,
				rating: e.r ?? null,
				rewatch: e.w === 1,
				liked: e.l === 1,
			};
		});
	}
	return out;
}

// Every diary entry in the feed, in feed order (most recently *logged* first).
// The feed also carries list updates, which the guid guard filters out.
export function parseDiary(xml) {
	const entries = [];
	for (const [, item] of xml.matchAll(/<item>(.*?)<\/item>/gs)) {
		if (!/letterboxd-(?:watch|review)-/.test(item)) continue;
		const tag = (name) =>
			item.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1];
		const title = tag("letterboxd:filmTitle");
		// The film slug is our join key, so an entry without one is unusable.
		const slug = tag("link")?.match(/\/film\/([^/]+)\//)?.[1];
		if (!title || !slug) continue;
		const year = tag("letterboxd:filmYear");
		const tmdb = tag("tmdb:movieId");
		const rating = tag("letterboxd:memberRating");
		// The entry's HTML description leads with the film's poster, so a fresh
		// entry brings one along free. Films outside every feed's window are
		// fetch-posters.mjs's job.
		const poster = posterBase(item.match(/a\.ltrbxd\.com\/resized\/[^"]+/)?.[0]);
		entries.push({
			slug,
			title: decode(title),
			year: year ? Number(year) : null,
			tmdb: tmdb ? Number(tmdb) : null,
			poster,
			watchedDate: tag("letterboxd:watchedDate") ?? null,
			rating: rating ? Number(rating) : null,
			rewatch: tag("letterboxd:rewatch") === "Yes",
			liked: tag("letterboxd:memberLike") === "Yes",
		});
	}
	return entries;
}

// Newest watch first. Stable, so entries sharing a date keep feed order.
const byWatchedDateDesc = (a, b) =>
	(b.watchedDate ?? "").localeCompare(a.watchedDate ?? "");

// Adds the feed to the diary, never subtracts from it. The feed holds the most
// recently *logged* entries, and watched dates don't follow that order, so an
// entry missing from it has usually just rolled off the end. Treating absence
// as deletion let one backdated log erase months of history, which dropped
// films below the page threshold and 404'd their URLs. Real deletions are
// picked up by backfill-diaries.mjs, which reads the whole diary.
//
// An entry is matched on film and date; the feed's copies win, so edited
// ratings still land. Repeat logs on one day are kept up to the larger count.
export function mergeEntries(fresh, previous) {
	const key = (e) => `${e.slug}|${e.watchedDate ?? ""}`;
	const covered = new Map();
	for (const e of fresh) covered.set(key(e), (covered.get(key(e)) ?? 0) + 1);
	const kept = previous.filter((e) => {
		const left = covered.get(key(e)) ?? 0;
		if (left > 0) covered.set(key(e), left - 1);
		return left === 0;
	});
	// Stable: on a shared date the feed's entries stay ahead of older ones.
	return [...fresh, ...kept].sort(byWatchedDateDesc);
}

async function main() {
	const before = await readFile(PEOPLE_PATH, "utf8");
	const people = JSON.parse(before);
	const prevActivity = await readPeopleFiles();
	const previousFilms = await readFilms();
	const previous = unpackActivity(prevActivity, previousFilms);

	let failures = 0;
	const fresh = new Map();
	const queue = [...people];

	async function worker() {
		for (let p = queue.shift(); p; p = queue.shift()) {
			try {
				const rss = await get(`https://letterboxd.com/${p.username}/rss/`);
				const entries = parseDiary(rss);
				fresh.set(p.username, entries);
				// Feed order, not watched-date order: `lastWatched` has always
				// meant the most recently logged watch, and the card and the
				// homepage sort read it.
				const latest = entries[0];
				p.lastWatched = latest
					? {
							title: latest.title,
							date: latest.watchedDate,
							rating: latest.rating,
						}
					: null;
				console.log(`ok    ${p.username} (${entries.length})`);
			} catch (err) {
				// Keep whatever (stale) data the person already has.
				failures++;
				console.warn(`FAIL  ${p.username}: ${err.message}`);
			}
		}
	}

	await Promise.all(Array.from({ length: CONCURRENCY }, worker));

	if (failures === people.length) {
		console.error("Every fetch failed — refusing to write.");
		process.exit(1);
	}

	// Entries newest-first; a changed diary touches only that person's file.
	const merged = {};
	let changed = 0;
	for (const username of people.map((p) => p.username).sort()) {
		const entries = fresh.has(username)
			? mergeEntries(fresh.get(username), previous[username] ?? [])
			: (previous[username] ?? []);
		merged[username] = entries;
		if (await writePerson(username, new Date().toISOString(), packEntries(entries))) changed++;
	}
	console.log(`Updated ${changed} individual diary files.`);

	// Always rebuilt, even when no diary changed: a title corrected upstream or
	// a poster the feed has newly started carrying lands here and nowhere else.
	const films = mergeFilms(previousFilms, merged);
	const missing = Object.values(films).filter((f) => f[3] == null).length;
	if (await writeFilms(films)) {
		console.log(
			`Wrote films.json: ${Object.keys(films).length} films, ${missing} without a poster.`,
		);
	} else {
		console.log("No film changes; leaving films.json untouched.");
	}
	if (missing > 0) console.log("Run `npm run fetch-posters` to fill those in.");

	const after = serialize(people);
	if (after === before) {
		console.log("No changes since last fetch; leaving people.json untouched.");
		return;
	}
	await writeFile(PEOPLE_PATH, after);
	console.log(
		`Updated lastWatched for ${people.length - failures}/${people.length} people (${failures} failures).`,
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
