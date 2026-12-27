/**
 * Land a release candidate: its commit reaches main through a pull request,
 * and the tag is created on the merge commit once main CI of it has passed.
 *
 *   bun run release:push vX.Y.Z-rc.N
 *
 * main takes changes only through a pull request with green checks, admins
 * included, so the candidate's commit waits on its `release/vX.Y.Z-rc.N`
 * branch (scripts/release.ts). Every step is looked up first, so running the
 * command again picks up where an interrupted run stopped.
 *
 * The release commit carries the changelog section and the schema snapshot of
 * exactly the code it was cut from. A merge that brought in anything else
 * would release changes neither of them holds, so the pull request is merged
 * only while main still is that code, and the tag needs identical files.
 *
 * The pipeline's verify job (.github/workflows/_verify.yml) accepts only full
 * main CI of the tagged commit. The check here is the pipeline's own
 * (scripts/ci/main-evidence.ts), which runs again on the tag, so nothing is
 * skipped. Needs `gh` signed in with write access.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { github, repository } from './ci/github';
import { findMainEvidence } from './ci/main-evidence';
import type { Run } from './ci/reuse';
import { classifyReleaseTag } from './ci/release-policy';
import { changelogSection, hasLeadIn } from './release-body';
import { arrayOf, decodeJson, integer, nullable, object, optional, string } from './json';

const PULL_REQUEST_FIELDS =
	'number,url,state,headRefOid,mergeCommit,mergeStateStatus,statusCheckRollup';
const decodePullRequests = arrayOf(
	object({
		number: integer,
		url: string,
		/** OPEN, MERGED or CLOSED. */
		state: string,
		headRefOid: string,
		mergeCommit: nullable(object({ oid: string })),
		mergeStateStatus: string,
		// A commit status has no name, status or conclusion; the required checks are all check runs.
		statusCheckRollup: arrayOf(
			object({
				name: optional(string),
				status: optional(string),
				conclusion: optional(nullable(string)),
			})
		),
	})
);
type PullRequest = ReturnType<typeof decodePullRequests>[number];

const decodeProtection = object({
	protection: object({
		required_status_checks: optional(object({ contexts: arrayOf(string) })),
	}),
});

const PASSED = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL']);
/** Merge states in which GitHub accepts the merge; UNSTABLE is an optional check that is not green. */
const MERGEABLE = new Set(['CLEAN', 'UNSTABLE', 'HAS_HOOKS']);
const POLL_MS = 30_000;
/** Two hours: a full pull request run, with time queued for runners. */
const MAX_POLLS = 240;

interface PushDeps {
	git: (...args: string[]) => string;
	/** Every pull request, in any state, opened from `branch`. */
	pullRequests: (branch: string) => PullRequest[];
	createPullRequest: (branch: string, tag: string) => void;
	/** Merges with a merge commit, only while the head still is `sha`. */
	merge: (number: number, sha: string) => void;
	/** Names of the checks main requires. */
	requiredChecks: () => string[];
	/** Throws when trusted main CI of `sha` failed. */
	evidence: (sha: string) => Promise<{ run?: Run; reason?: string }>;
	sleep: () => Promise<unknown>;
	log: (message: string) => void;
}

/** The branch a candidate's release commit is made on. */
export const releaseBranch = (tag: string) => `release/${tag}`;

/** Where the required checks stand; a check that has not reported yet is pending. */
export function requiredState(
	required: readonly string[],
	checks: PullRequest['statusCheckRollup']
): { state: 'passed' | 'pending' } | { state: 'failed'; name: string } {
	let state: 'passed' | 'pending' = 'passed';
	for (const name of required) {
		const runs = checks.filter((check) => check.name === name);
		if (runs.some((run) => PASSED.has(run.conclusion ?? ''))) continue;
		if (runs.length > 0 && runs.every((run) => run.status === 'COMPLETED'))
			return { state: 'failed', name };
		state = 'pending';
	}
	return { state };
}

/** Merges the candidate's pull request once its checks pass; returns the merge commit. */
async function mergeCandidate(tag: string, sha: string, deps: PushDeps): Promise<string> {
	const branch = releaseBranch(tag);
	const required = deps.requiredChecks();
	if (required.length === 0)
		throw new Error('main requires no checks, so nothing would gate the merge');
	let announced = false;
	for (let poll = 0; poll < MAX_POLLS; poll++) {
		// Before the lookup: a merge that lands in between shows as MERGED, not as main having moved.
		deps.git('fetch', '--quiet', 'origin', 'main');
		const main = deps.git('rev-parse', 'origin/main');
		const pr = deps
			.pullRequests(branch)
			.find((candidate) => candidate.headRefOid === sha && candidate.state !== 'CLOSED');
		if (pr?.state === 'MERGED') {
			if (!pr.mergeCommit) throw new Error(`${pr.url} has no merge commit`);
			return pr.mergeCommit.oid;
		}
		if (deps.git('merge-base', main, sha) !== main)
			throw new Error(
				`main has changes ${tag} was not cut from. Close its pull request if there is one, ` +
					`delete the branch ${branch} here and on origin, and cut the candidate again from main`
			);
		if (!pr) {
			deps.git('push', 'origin', `${sha}:refs/heads/${branch}`);
			deps.createPullRequest(branch, tag);
		} else {
			if (!announced) deps.log(`Waiting for the checks of ${pr.url}`);
			announced = true;
			const checks = requiredState(required, pr.statusCheckRollup);
			if (checks.state === 'failed') throw new Error(`${checks.name} failed on ${pr.url}`);
			if (checks.state === 'passed' && MERGEABLE.has(pr.mergeStateStatus))
				deps.merge(pr.number, sha);
		}
		await deps.sleep();
	}
	throw new Error(`The pull request from ${branch} is still not merged`);
}

export async function pushCandidate(
	tag: string,
	deps: PushDeps
): Promise<{ pushed: true; run: Run } | { pushed: false; reason: string }> {
	const branch = releaseBranch(tag);
	if (deps.git('branch', '--list', branch) === '')
		throw new Error(`there is no branch ${branch} here; cut the candidate first (release:cut)`);
	const sha = deps.git('rev-parse', `refs/heads/${branch}^{commit}`);
	const version = classifyReleaseTag(tag)?.base ?? tag.replace(/^v/, '');
	const notes = changelogSection(deps.git('show', `${sha}:CHANGELOG.md`), version);
	if (!notes || !hasLeadIn(notes))
		throw new Error(
			`the CHANGELOG.md section for ${version} has to open with one to three sentences on what is new, ` +
				`above **Upgrading.** and the change lists. Add them, commit on ${branch} and run this again`
		);
	const commit = await mergeCandidate(tag, sha, deps);
	deps.git('fetch', '--quiet', 'origin', 'main');
	if (deps.git('rev-parse', `${commit}^{tree}`) !== deps.git('rev-parse', `${sha}^{tree}`))
		throw new Error(
			`the merge commit ${commit} holds changes ${tag} was not cut from; cut a candidate from main (release:cut rc)`
		);
	deps.log(`Merged as ${commit}; waiting for its main CI (up to 35 minutes)`);
	const result = await deps.evidence(commit);
	if (!result.run) return { pushed: false, reason: result.reason ?? 'No main CI evidence' };
	if (deps.git('tag', '--list', tag) === '')
		deps.git('tag', '-a', tag, '-m', `Owlat ${tag}`, commit);
	else if (deps.git('rev-parse', `refs/tags/${tag}^{commit}`) !== commit)
		throw new Error(`the tag ${tag} exists on another commit than ${commit}`);
	deps.git('push', 'origin', `refs/tags/${tag}`);
	return { pushed: true, run: result.run };
}

function defaultPushDeps(): PushDeps {
	const repo = repository();
	const cwd = join(import.meta.dir, '..');
	const run = (command: string, args: string[]) =>
		execFileSync(command, args, { cwd, encoding: 'utf8' }).trim();
	const pr = (...args: string[]) => run('gh', ['pr', ...args, '--repo', repo]);
	return {
		git: (...args) => run('git', args),
		pullRequests: (branch) =>
			decodeJson(
				pr(
					'list',
					'--head',
					branch,
					'--base',
					'main',
					'--state',
					'all',
					'--json',
					PULL_REQUEST_FIELDS
				),
				decodePullRequests,
				`pull requests from ${branch}`
			),
		createPullRequest: (branch, tag) => {
			const title = `chore(release): ${tag}`;
			const body =
				`Prepares ${tag}: versions, changelog section and schema snapshot.\n\n` +
				'`bun run release:push` merges this once the required checks pass and then tags the merge commit. ' +
				'Merge nothing else into main until then, or the candidate has to be cut again.';
			pr('create', '--base', 'main', '--head', branch, '--title', title, '--body', body);
		},
		merge: (number, sha) => void pr('merge', String(number), '--merge', '--match-head-commit', sha),
		requiredChecks: () =>
			github(`repos/${repo}/branches/main`, decodeProtection).protection.required_status_checks
				?.contexts ?? [],
		evidence: (sha) => findMainEvidence(repo, sha),
		sleep: () => Bun.sleep(POLL_MS),
		log: (message) => console.info(message),
	};
}

/** Lands `tag` as `pushCandidate` does and reports the outcome; exits 1 when nothing was tagged. */
export async function pushCandidateCli(tag: string): Promise<void> {
	console.info(`Landing ${tag} on main through a pull request…`);
	try {
		const result = await pushCandidate(tag, defaultPushDeps());
		if (result.pushed) {
			console.info(`Main CI passed: ${result.run.html_url}`);
			console.info(`Pushed ${tag} — the release pipeline is now building the candidate:`);
			console.info(`  https://github.com/wolvesdotink/owlat/actions/workflows/release.yml`);
			return;
		}
		console.error(`\nrelease: ${result.reason}; ${tag} was not pushed.`);
		console.error(`Once main CI of the merge commit is green, run: bun run release:push ${tag}`);
	} catch (error) {
		console.error(`\nrelease: ${error instanceof Error ? error.message : String(error)}`);
		console.error(`${tag} was not pushed. If a rerun of the failed CI passes, run`);
		console.error(
			`bun run release:push ${tag} again; if main needs a fix, cut the next candidate after it.`
		);
	}
	process.exit(1);
}

if (import.meta.main) {
	const tag = process.argv[2];
	if (!tag || process.argv.length !== 3) {
		console.error('usage: bun run release:push vX.Y.Z-rc.N');
		process.exit(1);
	}
	await pushCandidateCli(tag);
}
