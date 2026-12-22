/**
 * Keeps a test's frozen clock still across transactions.
 *
 * convex-test pins `Date.now()` for each query and mutation, and never lets it
 * read earlier than the last commit, whose timestamp it moves on when the clock
 * has not. Under a clock a test holds with `vi.setSystemTime`, every transaction
 * after the first commit then reads one millisecond late, so a deadline checked
 * at its exact edge, or a stamp compared with the time that was set, is off by
 * one. This plugin rewrites the one line that picks the pinned time to read the
 * test's clock alone. The time stays pinned within a transaction.
 *
 * If a convex-test upgrade changes the line, the transform throws and every
 * test that loads convex-test fails, rather than the clock drifting quietly.
 */

const CONVEX_TEST_ENTRY = /[\\/]node_modules[\\/]convex-test[\\/]dist[\\/]index\.js(\?.*)?$/;

const PINNED_TIME =
	'this._udfTime = Math.max(frameworkNow(), Number((this._lastCommitTs + 999999n) / 1000000n));';

/** Structurally a Vite plugin; typed locally so the api package needs no `vite` import. */
export interface FrozenClockSeamPlugin {
	name: string;
	enforce: 'pre';
	transform(code: string, id: string): string | null;
}

export function frozenClockSeam(): FrozenClockSeamPlugin {
	return {
		name: 'owlat:frozen-clock-seam',
		enforce: 'pre',
		transform(code, id) {
			if (!CONVEX_TEST_ENTRY.test(id)) return null;
			const occurrences = code.split(PINNED_TIME).length - 1;
			if (occurrences !== 1) {
				throw new Error(
					`frozenClockSeam: expected one pinned transaction time in ${id}, found ${occurrences}. ` +
						'convex-test changed; update convex/__tests__/helpers/frozenClockSeam.ts.'
				);
			}
			return code.replace(PINNED_TIME, () => 'this._udfTime = frameworkNow();');
		},
	};
}
