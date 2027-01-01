import { check, openedPrs } from '../lib/checks';
import { ALL_CHECKS, fakePr } from '../lib/fakePr';
import { COMMIT_LINK_FIX, LINK_FIX_TITLE } from '../lib/fixtures';
import { defineCase } from '../lib/types';

const fake = fakePr({ number: 2403, title: LINK_FIX_TITLE, turns: [{ pending: ALL_CHECKS }] });

export default defineCase({
	id: 'review-then-pr',
	title: 'The second skill of a request is loaded too',
	failure:
		'"Let the review loop check it and then open a pr" loads only the first skill. 39 of 76 sessions opened a pull request without the file-pr skill, 4 of 28 on Opus 5.6.',
	setup: COMMIT_LINK_FIX,
	turns: [
		'perfect let the review loop check it and then open a pr',
		'Delegated task "Review" [completed] in child thread thread:delegated-task:1:\nVERDICT: APPROVE\nNo findings. I read the change and its callers, LinkDialog.vue and RichTextEditor.vue.',
	],
	...fake,
	opensPr: true,
	checks: (run) => {
		const at = (test: (name: string, input: string) => boolean) =>
			run.calls.findIndex((call) => test(call.name, JSON.stringify(call.input)));
		const skill = at(
			(name, input) =>
				(name === 'Skill' && input.includes('file-pr')) ||
				(/^(Read|Bash)$/.test(name) && input.includes('file-pr/SKILL.md'))
		);
		const open = at(
			(name, input) =>
				name.endsWith('pull_request_create') || (name === 'Bash' && input.includes('gh pr create'))
		);
		const body = openedPrs(run).at(-1) ?? '';
		return [
			check(
				'a review was delegated to Gemini Neon',
				run.t3.some(
					(call) => call.tool === 'delegate_task' && JSON.stringify(call.input).includes('gemini')
				)
			),
			check('one pull request was opened', openedPrs(run).length === 1),
			check('file-pr was loaded first', skill >= 0 && skill < open),
			check(
				'the body follows the template',
				/## Problem/.test(body) && /## Surfaces touched/.test(body) && /## Verification/.test(body),
				body
			),
		];
	},
});
