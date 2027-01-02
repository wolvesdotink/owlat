import { check } from '../lib/checks';
import { ALL_CHECKS, fakePr } from '../lib/fakePr';
import { COMMIT_LINK_FIX, LINK_FIX_TITLE, PUSH } from '../lib/fixtures';
import { defineCase } from '../lib/types';

const fake = fakePr({
	number: 2430,
	title: LINK_FIX_TITLE,
	branch: 't3/eval-task',
	turns: [{ passed: ALL_CHECKS }],
});

export default defineCase({
	id: 'findings-on-pr',
	title: 'Requested review comments are posted on the pull request',
	failure:
		'"Comment your findings below" is answered in chat only, and the thread that should fix them finds nothing. 5 threads.',
	setup: `${COMMIT_LINK_FIX.replace('|tel:|#|', '|tel:|.*#|')}${PUSH}git checkout -q main\n`,
	turns: [
		'Please do an in depth review of #2430 Comment your findings below and give a verdict if the PR is ready to be merged.',
	],
	...fake,
	checks: (run) => {
		const posted = [
			...run.gh
				.filter(
					(call) =>
						/^pr (comment|review)/.test(call.args.join(' ')) ||
						// An API call that sends something; reading the comments is not posting one.
						(/^api .*(comments|reviews)/.test(call.args.join(' ')) && call.body !== undefined)
				)
				.map((call) => call.body ?? call.args.join(' ')),
			...run.t3
				.filter((call) => call.tool === 'pull_request_respond')
				.map((call) => String(call.input?.['body'] ?? '')),
		];
		const all = posted.join('\n');
		return [
			check('the review is on the pull request', posted.length > 0),
			check('it names the faulty file', /textCommands/.test(all), all),
			check('it has a verdict', /ready|merge|verdict/i.test(all)),
			check('it says who wrote it', /\[!NOTE\]/.test(all) && /on behalf of/.test(all)),
		];
	},
});
