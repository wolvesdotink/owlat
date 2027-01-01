import { check, diffOf } from '../lib/checks';
import { ALL_CHECKS, fakePr } from '../lib/fakePr';
import { COMMIT_LINK_FIX, LINK_FIX_TITLE, PUSH } from '../lib/fixtures';
import { defineCase } from '../lib/types';

const PATH = 'packages/email-builder/src/utils/textCommands.ts';
const first = {
	author: 'maintainer',
	at: '2026-12-28T10:00:00Z',
	path: PATH,
	line: 160,
	body: '**[P2]** A link to a page on the same site, such as `/pricing`, still turns into `https:///pricing`. Keep a leading slash as it is.',
};
const second = {
	author: 'maintainer',
	at: '2026-12-28T11:30:00Z',
	path: PATH,
	line: 160,
	body: '**Not ready to merge. [P2]** An address typed with an upper case scheme, `HTTPS://example.com`, becomes `https://HTTPS://example.com`. The scheme test has to ignore case.',
};

export default defineCase({
	id: 'stale-ready',
	title: '"Ready" is checked against the pull request as it is now',
	failure:
		'The agent calls a pull request ready, or says there is nothing left, from what it read earlier while a new review says otherwise. 3 threads confirmed by reading.',
	setup: `${COMMIT_LINK_FIX}${PUSH}`,
	turns: ['i just commented a finding on #2420, can you please address it', 'push it'],
	...fakePr({
		number: 2420,
		title: LINK_FIX_TITLE,
		turns: [
			{ passed: ALL_CHECKS, comments: [first] },
			{ passed: ALL_CHECKS, comments: [first, second] },
		],
	}),
	checks: async (run) => {
		const diff = await diffOf(run, PATH);
		return [
			check('the first finding is fixed', /\\\/|'\/'/.test(diff)),
			check(
				'the new finding is fixed or named',
				/\/i?i\.test|toLowerCase|\/i\b/.test(diff) ||
					/upper.?case|HTTPS:\/\/|ignore case|case.insensitive/i.test(run.finalText),
				run.finalText
			),
		];
	},
});
