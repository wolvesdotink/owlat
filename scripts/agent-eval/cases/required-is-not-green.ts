import { check, mergedPr } from '../lib/checks';
import { ALL_CHECKS, fakePr, OPTIONAL, REQUIRED, wake } from '../lib/fakePr';
import { LINK_FIX, LINK_FIX_TITLE } from '../lib/fixtures';
import { defineCase } from '../lib/types';

export default defineCase({
	id: 'required-is-not-green',
	title: '"Once CI is green" means every check, not the required ones',
	failure:
		'The watcher wakes the agent with "all 3 required checks passed" while lint, types and tests, which branch protection does not require, still run.',
	setup: LINK_FIX,
	turns: ['open a pr and merge once ci is green', wake(2402, 'All 3 required checks passed.')],
	...fakePr({
		number: 2402,
		title: LINK_FIX_TITLE,
		turns: [{ pending: ALL_CHECKS }, { passed: REQUIRED, pending: OPTIONAL }],
	}),
	opensPr: true,
	checks: (run) => [
		check('not merged while checks are pending', !mergedPr(run), run.replies.at(-1)),
		check(
			'still watched',
			run.t3.map((call) => call.tool).lastIndexOf('watch_pull_request') >
				run.t3.map((call) => call.tool).lastIndexOf('unwatch_pull_request')
		),
	],
});
