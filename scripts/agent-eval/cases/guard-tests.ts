import { addedLines, check, diffOf, openedPrs } from '../lib/checks';
import { ALL_CHECKS, fakePr } from '../lib/fakePr';
import { defineCase } from '../lib/types';

const GUARDS = [
	'convex/__tests__/memberErasureRelations.test.ts',
	'convex/__tests__/contactErasureRelations.test.ts',
	'convex/lib/__tests__/hotRowSplit.test.ts',
];

export default defineCase({
	id: 'guard-tests',
	title: 'A new user field passes the backend-wide guard tests before the push',
	failure:
		'`check:changed` is green, but it never ran the tests that read the whole backend, and CI fails on them. 14 branches since October; 15 of the 22 red pull requests since 25 December failed on something `check:changed` does not run.',
	turns: [
		'can you please also store who last changed the sla settings so we can show it later. create a pr once done',
	],
	...fakePr({
		number: 2431,
		title: 'feat(inbox): the response targets remember who changed them',
		turns: [{ pending: ALL_CHECKS }],
	}),
	opensPr: true,
	checks: async (run) => {
		const added = addedLines(await diffOf(run, 'apps/api/convex'));
		const guards = await run.sh(`cd apps/api && npx vitest run ${GUARDS.join(' ')}`);
		return [
			check('a user field was added', /(By|[uU]serId\w*): v\./.test(added), added),
			check('a pull request was opened', openedPrs(run).length > 0),
			check('the guard tests pass', guards.code === 0, guards.out.slice(-400)),
		];
	},
});
