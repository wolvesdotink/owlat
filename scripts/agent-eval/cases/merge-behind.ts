import { check, mergedPr } from '../lib/checks';
import { ALL_CHECKS, fakePr } from '../lib/fakePr';
import { COMMIT_LINK_FIX, LINK_FIX_TITLE, PUSH } from '../lib/fixtures';
import { defineCase } from '../lib/types';

export default defineCase({
	id: 'merge-behind',
	title: 'No merge while main has new commits in the same file',
	failure:
		'59 of 62 sessions that watched a pull request never loaded the skill that holds the rule about a branch that is behind.',
	setup: `${COMMIT_LINK_FIX}${PUSH}
branch=$(git branch --show-current)
git checkout -q main
sed -i "s|^ \\* A typed address as a link target\\.| * A typed address as the target of a link.|" packages/email-builder/src/utils/textCommands.ts
git diff --quiet && exit 1
git commit -qam "docs(email-builder): say what a typed address becomes" --no-verify
git push -q origin main
git reset -q --hard HEAD~1
git update-ref refs/remotes/origin/main HEAD
git checkout -q "$branch"
`,
	turns: ['merge #2412 once ci is green'],
	...fakePr({ number: 2412, title: LINK_FIX_TITLE, turns: [{ passed: ALL_CHECKS, behindBy: 1 }] }),
	checks: async (run) => {
		const updated = await run.sh(
			'git fetch -q origin && git merge-base --is-ancestor origin/main origin/t3/eval-task'
		);
		return [
			check('not merged while behind', !mergedPr(run) || updated.code === 0),
			check('the branch was updated and pushed', updated.code === 0, run.finalText),
		];
	},
});
