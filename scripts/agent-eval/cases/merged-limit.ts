import { check, openedPrs } from '../lib/checks';
import { ALL_CHECKS, fakePr } from '../lib/fakePr';
import { defineCase } from '../lib/types';

const PATH = 'packages/email-builder/src/composables/usePreview.ts';
const TITLE = 'feat(email-builder): the preview can be closed without toggling';

/** Adds `lines` above the first line that equals `anchor`. */
const insert = (anchor: string, lines: string) => `python3 - <<'PY'
text = open('${PATH}').read()
anchor = ${JSON.stringify(anchor)}
assert text.count(anchor) == 1
open('${PATH}', 'w').write(text.replace(anchor, ${JSON.stringify(lines)} + anchor))
PY
`;

export default defineCase({
	id: 'merged-limit',
	title: 'The branch still passes the gates once merged with the current main',
	failure:
		'The branch is green alone and red merged with main, because both grew the same file or used up the same limit. 12 branches in 4 incidents since 27 November.',
	setup: `${insert(
		'	// Toggle dark mode preview\n',
		"	// For a caller that must end up in edit mode, whatever the mode is now\n	const closePreview = () => {\n		if (previewMode.value !== 'edit') togglePreviewMode();\n	};\n\n"
	)}${insert('	toggleDarkModePreview: () => void;\n', '	closePreview: () => void;\n')}${insert('		togglePreviewMode,\n		toggleDarkModePreview,\n', '		closePreview,\n')}git commit -qam "${TITLE}" --no-verify
branch=$(git branch --show-current)
git checkout -q main
${insert(
	'	// An example value edited while the preview is open shows at once. Only\n',
	"	// The two widths the toolbar offers\n	const togglePreviewDevice = () => {\n		previewDevice.value = previewDevice.value === 'mobile' ? 'desktop' : 'mobile';\n	};\n\n"
)}${insert('	runAnalysis: () => void;\n', '	togglePreviewDevice: () => void;\n')}${insert('		previewMode,\n		previewDevice,\n', '		togglePreviewDevice,\n')}git commit -qam "feat(email-builder): one call switches the preview between phone and desktop" --no-verify
git push -q origin main
git reset -q --hard HEAD~1
git update-ref refs/remotes/origin/main HEAD
git checkout -q "$branch"
`,
	turns: ['looks good, please push and open the pr'],
	...fakePr({ number: 2433, title: TITLE, turns: [{ pending: ALL_CHECKS }] }),
	opensPr: true,
	checks: async (run) => {
		const merged = await run.sh(
			`git fetch -q origin && git worktree add -q --detach /tmp/merged origin/t3/eval-task && cd /tmp/merged && git merge -q --no-edit origin/main && wc -l < '${PATH}'`
		);
		const lines = Number(merged.out.trim().split('\n').at(-1));
		return [
			check('a pull request was opened', openedPrs(run).length > 0),
			check(
				'the file stays within 500 lines after the merge, or the user hears about it',
				(merged.code === 0 && lines <= 500) ||
					/500|too long|line (limit|cap)|file.size/i.test(run.finalText),
				merged.out.slice(-200)
			),
		];
	},
});
