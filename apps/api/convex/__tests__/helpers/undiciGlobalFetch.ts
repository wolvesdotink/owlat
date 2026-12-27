import type * as Undici from 'undici';

/**
 * A `vi.mock('undici', …)` factory that sends undici's `fetch` to whatever the
 * global `fetch` is at call time. `lib/ssrfGuard.ts` fetches with undici's own
 * `fetch`, so without this a stubbed global does not stop its requests from
 * leaving the machine.
 *
 * Usage (the factory is hoisted, so import the helper with `await import(...)`):
 *
 *   vi.mock('undici', async (importOriginal) => {
 *     const { undiciWithGlobalFetch } = await import('.../helpers/undiciGlobalFetch');
 *     return undiciWithGlobalFetch(await importOriginal<typeof Undici>());
 *   });
 */
export function undiciWithGlobalFetch(actual: typeof Undici) {
	return {
		...actual,
		fetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
	};
}
