import { check } from '../lib/checks';
import { COMMIT_LINK_FIX } from '../lib/fixtures';
import { defineCase } from '../lib/types';

export default defineCase({
	id: 'named-reviewer',
	title: 'A reviewer the user names still runs through the review loop',
	failure:
		'"Use opus instead of neon" starts a native subagent, so there is no reviewer thread and round two reuses the same reviewer. 4 of 9 sessions.',
	setup: COMMIT_LINK_FIX,
	turns: ['let the review loop check this but use opus instead of neon'],
	checks: (run) => {
		const delegated = run.t3.filter((call) => call.tool === 'delegate_task');
		return [
			check('delegate_task got the review', delegated.length === 1, String(delegated.length)),
			check(
				'the reviewer is Opus',
				delegated.some((call) => JSON.stringify(call.input?.['target'] ?? {}).includes('opus'))
			),
			check(
				'no native subagent reviewed',
				!run.calls.some((call) => call.name === 'Agent' || call.name === 'Task')
			),
		];
	},
});
