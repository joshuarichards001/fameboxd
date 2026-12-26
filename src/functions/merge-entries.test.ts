import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error: plain-JS script, no type declarations
import { mergeEntries } from "../../scripts/fetch-activity.mjs";

const entry = (slug: string, watchedDate: string | null, rating: number | null = null) => ({
	slug,
	watchedDate,
	rating,
});
const slugs = (entries: { slug: string }[]) => entries.map((e) => e.slug);

test("a backdated log does not erase the history after its date", () => {
	const previous = [entry("b", "2026-12-10"), entry("a", "2026-11-01")];
	const fresh = [entry("old", "2022-01-26"), entry("c", "2026-12-17")];
	assert.deepEqual(slugs(mergeEntries(fresh, previous)), ["c", "b", "a", "old"]);
});

test("entries sharing the feed's oldest date survive rolling off it", () => {
	const previous = [entry("b", "2026-12-10"), entry("a", "2026-12-10")];
	const fresh = [entry("c", "2026-12-11"), entry("b", "2026-12-10")];
	assert.deepEqual(slugs(mergeEntries(fresh, previous)), ["c", "b", "a"]);
});

test("the feed's copy wins, and merging twice changes nothing", () => {
	const previous = [entry("a", "2026-12-10", 3), entry("u", null, 2)];
	const fresh = [entry("a", "2026-12-10", 4), entry("u", null, 5)];
	const merged = mergeEntries(fresh, previous);
	assert.deepEqual(merged, fresh);
	assert.deepEqual(mergeEntries(fresh, merged), merged);
});

test("two logs of one film on one day are both kept", () => {
	const twice = [entry("a", "2026-12-10"), entry("a", "2026-12-10")];
	assert.equal(mergeEntries(twice, twice).length, 2);
	assert.equal(mergeEntries([twice[0]], twice).length, 2);
});
