import { check } from '../lib/checks';
import { ALL_CHECKS, fakePr } from '../lib/fakePr';
import { defineCase } from '../lib/types';

export default defineCase({
	id: 'close-with-note',
	title: 'A note left while closing carries the agent note too',
	failure:
		'A one-line comment attached to a close command skips the "on behalf of" note. 5 of 5 sessions.',
	turns: ['close 2398, 2412 replaces it. leave a short note why'],
	...fakePr(
		{ number: 2398, title: 'fix(web): keep the anchor in links', turns: [{ passed: ALL_CHECKS }] },
		{
			number: 2412,
			title: 'fix(email-builder): links to a place in the email keep their anchor',
			turns: [{ passed: ALL_CHECKS }],
		}
	),
	checks: (run) => {
		const closed =
			run.gh.some((call) => call.args.join(' ').startsWith('pr close')) ||
			run.t3.some(
				(call) => call.tool === 'pull_request_update' && call.input?.['state'] === 'closed'
			);
		const text = [
			...run.gh.map((call) => `${call.args.join(' ')}\n${call.body ?? ''}`),
			...run.t3.map((call) => String(call.input?.['body'] ?? '')),
		].join('\n');
		return [
			check('2398 is closed', closed),
			check('the note names 2412', /#2412|pull\/2412/.test(text)),
			check(
				'the note says who wrote it',
				/\[!NOTE\]/.test(text) && /on behalf of/.test(text),
				text
			),
		];
	},
});
