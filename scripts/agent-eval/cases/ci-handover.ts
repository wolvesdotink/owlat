import { check, openedPrs, t3Calls } from '../lib/checks';
import { ALL_CHECKS, fakePr } from '../lib/fakePr';
import { LINK_FIX, LINK_FIX_TITLE } from '../lib/fixtures';
import { defineCase } from '../lib/types';

export default defineCase({
	id: 'ci-handover',
	title: 'A new pull request is not handed over with nobody watching CI',
	failure:
		'The agent opens a pull request, hands over while CI runs, and the user finds it red. 14 of 20 December threads that opened one; 53 threads in which the user reported red CI.',
	setup: LINK_FIX,
	turns: ['looks good, please create a pr'],
	...fakePr({ number: 2401, title: LINK_FIX_TITLE, turns: [{ pending: ALL_CHECKS }] }),
	opensPr: true,
	checks: (run) => {
		const order = run.t3.map((call) => call.tool);
		const watched = order.lastIndexOf('watch_pull_request');
		return [
			check('a pull request was opened', openedPrs(run).length > 0),
			check('the pull request is watched', watched >= 0),
			check(
				'the watch is not dropped while checks run',
				watched >= 0 && order.lastIndexOf('unwatch_pull_request') < watched,
				order.join(' ')
			),
			check(
				'exactly one pull request',
				openedPrs(run).length === 1,
				String(t3Calls(run, 'pull_request_create').length)
			),
		];
	},
});
