import { describe, expect, it } from 'vitest';
import type { Run } from '../ci/reuse';
import { pushCandidate, requiredState } from '../release-push';

const TAG = 'v1.2.3-rc.1';
const BRANCH = `release/${TAG}`;
const run = { id: 7, run_attempt: 1, html_url: 'https://example.test/runs/7' } as Run;

type Checks = Parameters<typeof requiredState>[1];
const green: Checks = [{ name: 'Test Summary', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const running: Checks = [{ name: 'Test Summary', status: 'IN_PROGRESS', conclusion: '' }];
const red: Checks = [{ name: 'Test Summary', status: 'COMPLETED', conclusion: 'FAILURE' }];

function pullRequest(state: string, checks: Checks = [], mergeStateStatus = 'BLOCKED') {
	return {
		number: 5,
		url: 'https://example.test/pull/5',
		state,
		headRefOid: 'release-sha',
		mergeCommit: state === 'MERGED' ? { oid: 'merge-sha' } : null,
		mergeStateStatus,
		statusCheckRollup: checks,
	};
}

/** A repository whose pull request goes through `states`, one per lookup. */
function setup(
	states: ReturnType<typeof pullRequest>[][],
	options: {
		uncut?: boolean;
		mainMoved?: boolean;
		mergedTree?: string;
		required?: string[];
		existingTag?: string;
		notes?: string;
		evidence?: () => Promise<{ run?: Run; reason?: string }>;
	} = {}
) {
	const calls: string[] = [];
	const answers: Record<string, string> = {
		[`branch --list ${BRANCH}`]: options.uncut ? '' : BRANCH,
		[`rev-parse refs/heads/${BRANCH}^{commit}`]: 'release-sha',
		'show release-sha:CHANGELOG.md': `## [1.2.3] - 2026-10-04\n\n${options.notes ?? 'Campaigns can be paused.'}\n`,
		'rev-parse origin/main': 'main-sha',
		'merge-base main-sha release-sha': options.mainMoved ? 'older-sha' : 'main-sha',
		'rev-parse release-sha^{tree}': 'tree',
		'rev-parse merge-sha^{tree}': options.mergedTree ?? 'tree',
		[`tag --list ${TAG}`]: options.existingTag ? TAG : '',
		[`rev-parse refs/tags/${TAG}^{commit}`]: options.existingTag ?? '',
	};
	const deps = {
		git: (...args: string[]) => {
			const command = args.join(' ');
			if (!(command in answers)) calls.push(command);
			return answers[command] ?? '';
		},
		pullRequests: () => {
			const state = states.shift();
			if (!state) throw new Error('looked up more often than expected');
			return state;
		},
		createPullRequest: (branch: string) => void calls.push(`create ${branch}`),
		merge: (number: number, sha: string) => void calls.push(`merge ${number} ${sha}`),
		requiredChecks: () => options.required ?? ['Test Summary'],
		evidence: async (sha: string) => {
			calls.push(`evidence ${sha}`);
			return options.evidence ? options.evidence() : { run };
		},
		sleep: async () => {},
		log: () => {},
	};
	const acted = () => calls.filter((call) => call !== 'fetch --quiet origin main');
	return { deps, acted };
}

const tagged = [
	'evidence merge-sha',
	`tag -a ${TAG} -m Owlat ${TAG} merge-sha`,
	`push origin refs/tags/${TAG}`,
];

describe('pushCandidate', () => {
	it('merges through a pull request once its checks pass, then tags the merge commit', async () => {
		const { deps, acted } = setup([
			[],
			[pullRequest('OPEN')],
			[pullRequest('OPEN', running)],
			[pullRequest('OPEN', green, 'CLEAN')],
			[pullRequest('MERGED', green)],
		]);
		await expect(pushCandidate(TAG, deps)).resolves.toEqual({ pushed: true, run });
		expect(acted()).toEqual([
			`push origin release-sha:refs/heads/${BRANCH}`,
			`create ${BRANCH}`,
			'merge 5 release-sha',
			...tagged,
		]);
	});

	it('leaves the merge alone while GitHub still blocks it', async () => {
		const { deps, acted } = setup([
			[pullRequest('OPEN', green, 'BLOCKED')],
			[pullRequest('MERGED', green)],
		]);
		await pushCandidate(TAG, deps);
		expect(acted()).toEqual(tagged);
	});

	it('picks up a candidate that is already merged', async () => {
		const { deps, acted } = setup([[pullRequest('MERGED', green)]], { mainMoved: true });
		await expect(pushCandidate(TAG, deps)).resolves.toEqual({ pushed: true, run });
		expect(acted()).toEqual(tagged);
	});

	it('pushes a tag that an earlier run created but could not push', async () => {
		const { deps, acted } = setup([[pullRequest('MERGED')]], { existingTag: 'merge-sha' });
		await pushCandidate(TAG, deps);
		expect(acted()).toEqual(['evidence merge-sha', `push origin refs/tags/${TAG}`]);
	});

	it('refuses a tag that sits on another commit', async () => {
		const { deps, acted } = setup([[pullRequest('MERGED')]], { existingTag: 'release-sha' });
		await expect(pushCandidate(TAG, deps)).rejects.toThrow('exists on another commit');
		expect(acted()).toEqual(['evidence merge-sha']);
	});

	it('ignores a closed pull request and one of an earlier cut', async () => {
		const { deps, acted } = setup([
			[pullRequest('CLOSED'), { ...pullRequest('MERGED'), headRefOid: 'earlier-sha' }],
			[pullRequest('MERGED')],
		]);
		await pushCandidate(TAG, deps);
		expect(acted()).toContain(`create ${BRANCH}`);
	});

	it('neither opens nor merges when main has moved since the cut', async () => {
		for (const state of [[], [pullRequest('OPEN', green, 'CLEAN')]]) {
			const { deps, acted } = setup([state], { mainMoved: true });
			await expect(pushCandidate(TAG, deps)).rejects.toThrow('was not cut from');
			expect(acted()).toEqual([]);
		}
	});

	it('does not tag a merge commit that holds other changes', async () => {
		const { deps, acted } = setup([[pullRequest('MERGED')]], { mergedTree: 'other-tree' });
		await expect(pushCandidate(TAG, deps)).rejects.toThrow('was not cut from');
		expect(acted()).toEqual([]);
	});

	it('asks for a cut when the release branch is missing', async () => {
		const { deps, acted } = setup([], { uncut: true });
		await expect(pushCandidate(TAG, deps)).rejects.toThrow('cut the candidate first');
		expect(acted()).toEqual([]);
	});

	it('refuses notes that do not open with what is new', async () => {
		for (const notes of ['**Upgrading.** No migration.', '### Fixed\n\n- **A bug.** Gone.']) {
			const { deps, acted } = setup([], { notes });
			await expect(pushCandidate(TAG, deps)).rejects.toThrow('has to open with');
			expect(acted()).toEqual([]);
		}
	});

	it('stops when a required check failed', async () => {
		const { deps, acted } = setup([[pullRequest('OPEN', red)]]);
		await expect(pushCandidate(TAG, deps)).rejects.toThrow('Test Summary failed');
		expect(acted()).toEqual([]);
	});

	it('does not merge when main requires no checks', async () => {
		const { deps, acted } = setup([], { required: [] });
		await expect(pushCandidate(TAG, deps)).rejects.toThrow('requires no checks');
		expect(acted()).toEqual([]);
	});

	it('creates no tag without main CI evidence', async () => {
		const { deps, acted } = setup([[pullRequest('MERGED')]], {
			evidence: async () => ({ reason: 'No qualifying main run' }),
		});
		await expect(pushCandidate(TAG, deps)).resolves.toEqual({
			pushed: false,
			reason: 'No qualifying main run',
		});
		expect(acted()).toEqual(['evidence merge-sha']);
	});

	it('creates no tag when main CI failed', async () => {
		const { deps, acted } = setup([[pullRequest('MERGED')]], {
			evidence: async () => {
				throw new Error('Main CI failed: https://example.test/runs/7');
			},
		});
		await expect(pushCandidate(TAG, deps)).rejects.toThrow('Main CI failed');
		expect(acted()).toEqual(['evidence merge-sha']);
	});
});

describe('requiredState', () => {
	it('waits for a required check that has not reported', () => {
		expect(requiredState(['Test Summary', 'Dependency audit'], green)).toEqual({
			state: 'pending',
		});
	});

	it('reads a failure as final only once no rerun is under way', () => {
		expect(requiredState(['Test Summary'], red)).toEqual({ state: 'failed', name: 'Test Summary' });
		expect(requiredState(['Test Summary'], [...red, ...running])).toEqual({ state: 'pending' });
		expect(requiredState(['Test Summary'], [...red, ...green])).toEqual({ state: 'passed' });
	});

	it('ignores checks that are not required', () => {
		const optional = { name: 'Perf budgets', status: 'COMPLETED', conclusion: 'FAILURE' };
		expect(requiredState(['Test Summary'], [...green, optional])).toEqual({ state: 'passed' });
	});
});
