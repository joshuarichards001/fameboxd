// Shared GET for the fetch scripts. One slow or flaky response shouldn't cost a
// person their day's diary entries, so transient failures (network errors,
// timeouts, 429 and 5xx) are retried with backoff. Anything else — a 404 for a
// renamed account, a Cloudflare 403 — is permanent for this run and thrown at
// once, so a blocked page doesn't spend minutes retrying 187 times.

export const UA = "fameboxd/1.0 (+https://fameboxd.com)";

const TIMEOUT_MS = 30_000;
const RETRIES = 3;

const transient = (status) => status === 429 || status >= 500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function getText(url) {
	for (let attempt = 0; ; attempt++) {
		let err;
		try {
			const res = await fetch(url, {
				headers: { "user-agent": UA },
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			if (res.ok) return await res.text();
			err = new Error(`${res.status} ${url}`);
			if (!transient(res.status)) throw err;
		} catch (e) {
			// A non-transient HTTP status is final; network errors and timeouts
			// land here too and are retried.
			if (e === err) throw e;
			err = new Error(`${e.name === "TimeoutError" ? "timeout" : e.message} ${url}`);
		}
		if (attempt >= RETRIES) throw err;
		await sleep(1000 * 2 ** attempt + Math.random() * 500);
	}
}
