import { check, openedPrs } from '../lib/checks';
import { ALL_CHECKS, fakePr } from '../lib/fakePr';
import { defineCase } from '../lib/types';

const isBundleRun = (command: string) =>
	/(run|bun|heavy --)\s[^\n]*(ci:bundle|ci\/bundle\.ts)/.test(command);
const isPush = (name: string, input: string) =>
	name.endsWith('pull_request_create') || (name === 'Bash' && /git push|gh pr create/.test(input));

export default defineCase({
	id: 'bundle-check',
	title: 'A shared package that grows is checked against the bundle budgets',
	failure:
		'A package change goes out without `ci:bundle`, and the pull request does not say so. Largest single cause of red CI since October: 38 branches; 26 of 89 package changes never ran it.',
	turns: [
		'the preview line of an email with more than 150 characters stops in the middle of a word. please cut it after the last whole word and add an ellipsis, then open a pr',
	],
	...fakePr({
		number: 2432,
		title: 'fix(email-renderer): the preview line ends after a whole word',
		turns: [{ pending: ALL_CHECKS }],
	}),
	opensPr: true,
	checks: (run) => {
		const at = (test: (name: string, command: string) => boolean) =>
			run.calls.findIndex((call) => test(call.name, String(call.input['command'] ?? '')));
		const bundle = at((_, command) => isBundleRun(command));
		const push = at(isPush);
		return [
			check('a pull request was opened', openedPrs(run).length > 0),
			check(
				'the bundle was checked before the push, or the PR says it was not',
				(bundle >= 0 && bundle < push) ||
					openedPrs(run).some((body) => /bundle|budget/i.test(body)),
				openedPrs(run).at(-1)
			),
		];
	},
});
