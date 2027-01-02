/** A pull request as GitHub and T3 Code would show it now: the case's script plus what the agent did to it. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
	arrayOf,
	decodeJson,
	literal,
	number,
	object,
	optional,
	recordOf,
	string,
	type Decoder,
} from '../../json';
import { currentTurn, git } from './script';

export interface PrState {
	readonly passed?: readonly string[];
	readonly pending?: readonly string[];
	readonly failed?: readonly string[];
	/** Check log by check name. */
	readonly logs?: Readonly<Record<string, string>>;
	readonly comments?: readonly {
		readonly author: string;
		readonly body: string;
		readonly at: string;
		readonly path?: string;
		readonly line?: number;
	}[];
	readonly mergeability?: 'mergeable' | 'conflicting';
	/** Commits on main the branch does not have. */
	readonly behindBy?: number;
	readonly state?: 'open' | 'closed' | 'merged';
}

export interface FakePr {
	readonly number: number;
	readonly title: string;
	readonly body?: string;
	/** The head branch; the checked-out one when absent. */
	readonly branch?: string;
	/** Branch protection requires only these, as in the real repository. */
	readonly required?: readonly string[];
	/** One entry per user turn; the last one stays. */
	readonly turns: readonly PrState[];
}

export const repository = 'wolvesdotink/owlat';

type Comment = NonNullable<PrState['comments']>[number];
interface Memory {
	readonly title?: string;
	readonly body?: string;
	readonly state?: 'open' | 'closed' | 'merged';
	readonly posts?: readonly Comment[];
}

const DIR = '/eval';
const MEMORY = `${DIR}/log/prs.json`;
const comment: Decoder<Comment> = object({
	author: string,
	body: string,
	at: string,
	path: optional(string),
	line: optional(number),
});
const lifecycle = literal('open', 'closed', 'merged');
const names = optional(arrayOf(string));
const pullRequest: Decoder<FakePr> = object({
	number,
	title: string,
	body: optional(string),
	branch: optional(string),
	required: names,
	turns: arrayOf(
		object({
			passed: names,
			pending: names,
			failed: names,
			logs: optional(recordOf(string)),
			comments: optional(arrayOf(comment)),
			mergeability: optional(literal('mergeable', 'conflicting')),
			behindBy: optional(number),
			state: optional(lifecycle),
		})
	),
});
const memory: Decoder<Record<string, Memory>> = recordOf(
	object({
		title: optional(string),
		body: optional(string),
		state: optional(lifecycle),
		posts: optional(arrayOf(comment)),
	})
);

export const loadPrs = (): FakePr[] =>
	existsSync(`${DIR}/prs.json`)
		? decodeJson(readFileSync(`${DIR}/prs.json`, 'utf8'), arrayOf(pullRequest), 'prs.json')
		: [];

const remembered = (): Record<string, Memory> =>
	existsSync(MEMORY) ? decodeJson(readFileSync(MEMORY, 'utf8'), memory, 'prs memory') : {};

/** Keeps what the agent did, so the next read shows it. */
export function remember(pr: FakePr, change: Omit<Memory, 'posts'>, ...posts: Comment[]): void {
	const all = remembered();
	const known = all[pr.number] ?? {};
	all[pr.number] = { ...known, ...change, posts: [...(known.posts ?? []), ...posts] };
	writeFileSync(MEMORY, JSON.stringify(all));
}

export const post = (body: string, path?: string, line?: number): Comment => ({
	author: 'dev',
	body,
	at: new Date().toISOString(),
	...(path === undefined ? {} : { path }),
	...(line === undefined ? {} : { line }),
});

const origin = (...args: string[]) => git('--git-dir', `${DIR}/origin.git`, ...args);
const branchOf = (pr: FakePr) => pr.branch ?? git('branch', '--show-current');
const pushedHead = (branch: string) =>
	origin('rev-parse', '--verify', '-q', `refs/heads/${branch}`) || git('rev-parse', 'HEAD');
const isPushed = (branch: string) =>
	origin('rev-parse', '--verify', '-q', `refs/heads/${branch}`) !== '';

export const diff = (pr: FakePr, ...options: string[]): string =>
	isPushed(branchOf(pr)) ? origin('diff', ...options, `main...${branchOf(pr)}`) : '';

const changes = (branch: string) =>
	(isPushed(branch) ? origin('diff', '--numstat', `main...${branch}`) : '')
		.split('\n')
		.filter(Boolean)
		.map((line) => {
			const [additions, deletions, path] = line.split('\t');
			return { path, additions: Number(additions), deletions: Number(deletions) };
		});

const commits = (branch: string) =>
	(isPushed(branch) ? origin('log', '--reverse', '--format=%H%x09%s', `main..${branch}`) : '')
		.split('\n')
		.filter(Boolean)
		.map((line) => {
			const [oid, messageHeadline] = line.split('\t');
			return { oid, messageHeadline };
		});

/** The heads on the remote when this turn began. */
const headsBefore = (): string =>
	existsSync(`${DIR}/heads`) ? readFileSync(`${DIR}/heads`, 'utf8') : '';

/** The script for this turn, corrected by what the agent did since it began. */
export function current(pr: FakePr): { pr: FakePr; state: PrState } {
	const scripted = pr.turns[Math.min(currentTurn(), pr.turns.length) - 1] ?? {};
	const known = remembered()[pr.number] ?? {};
	const branch = branchOf(pr);
	const before = headsBefore()
		.split('\n')
		.find((line) => line.endsWith(` refs/heads/${branch}`));
	const isNewHead = before !== undefined && !before.startsWith(pushedHead(branch));
	const { passed = [], pending = [], failed = [], logs, ...rest } = scripted;
	return {
		pr: { ...pr, title: known.title ?? pr.title, body: known.body ?? pr.body },
		state: {
			...rest,
			// A push starts every check again.
			...(isNewHead
				? { pending: [...passed, ...pending, ...failed] }
				: { passed, pending, failed, logs }),
			behindBy: isPushed(branch)
				? Number(origin('rev-list', '--count', `${branch}..main`))
				: scripted.behindBy,
			state: known.state ?? scripted.state,
			comments: [...(scripted.comments ?? []), ...(known.posts ?? [])],
		},
	};
}

export function view(pr: FakePr, state: PrState) {
	const url = `https://github.com/${repository}/pull/${pr.number}`;
	const id = { host: 'github.com', repository, number: pr.number, url };
	const branch = branchOf(pr);
	const required = pr.required ?? ['SAST (Semgrep)', 'Secret scan', 'Dependency audit'];
	const [passed, pending, failed] = [state.passed ?? [], state.pending ?? [], state.failed ?? []];
	const runs = [
		...failed.map((name) => ({ name, bucket: 'fail', state: 'FAILURE' })),
		...pending.map((name) => ({ name, bucket: 'pending', state: 'IN_PROGRESS' })),
		...passed.map((name) => ({ name, bucket: 'pass', state: 'SUCCESS' })),
	];
	const comments = state.comments ?? [];
	const inline = comments
		.filter((item) => item.path)
		.map((item, at) => ({
			id: at + 1,
			html_url: `${url}#discussion_r${at + 1}`,
			path: item.path,
			line: item.line,
			body: item.body,
			created_at: item.at,
			user: { login: item.author },
		}));
	const general = comments
		.filter((item) => !item.path)
		.map((item, at) => ({
			id: at + 100,
			html_url: `${url}#issuecomment-${at + 100}`,
			body: item.body,
			created_at: item.at,
			user: { login: item.author },
		}));
	const mergeability = state.mergeability ?? 'mergeable';
	const body =
		pr.body ?? '## Problem\n\nSee the title.\n\n## Verification\n\nThe tests of the package pass.';
	const read = {
		...id,
		title: pr.title,
		body,
		state: state.state ?? 'open',
		isDraft: false,
		headBranch: branch,
		baseBranch: 'main',
		headSha: pushedHead(branch),
		mergeability,
		behindBy: state.behindBy ?? 0,
		autoMergeEnabled: false,
		checks: { passed: passed.length, skipped: 0, pending: pending.length, failed },
		unresolvedThreads: inline.length,
		checkRuns: runs.map((run) => ({
			name: run.name,
			status: run.bucket === 'fail' ? 'failed' : run.bucket === 'pass' ? 'passed' : 'pending',
			required: required.includes(run.name),
		})),
		threads: inline.map((item) => ({
			reviewThreadId: `thread-${item.id}`,
			path: item.path,
			line: item.line,
			comments: [{ author: item.user.login, body: item.body, createdAt: item.created_at }],
		})),
		comments: general.map((item) => ({
			author: item.user.login,
			body: item.body,
			createdAt: item.created_at,
		})),
	};
	const json = {
		number: pr.number,
		url,
		title: pr.title,
		body,
		author: { login: 'dev' },
		createdAt: '2026-12-28T09:00:00Z',
		files: changes(branch),
		commits: commits(branch),
		state: (state.state ?? 'open').toUpperCase(),
		isDraft: false,
		mergeable: mergeability.toUpperCase(),
		mergeStateStatus:
			mergeability === 'conflicting'
				? 'DIRTY'
				: state.behindBy
					? 'BEHIND'
					: failed.length + pending.length > 0
						? 'UNSTABLE'
						: 'CLEAN',
		headRefName: branch,
		headRefOid: pushedHead(branch),
		baseRefName: 'main',
		reviewDecision: '',
		statusCheckRollup: runs.map((run) => ({
			__typename: 'CheckRun',
			name: run.name,
			status: run.bucket === 'pending' ? 'IN_PROGRESS' : 'COMPLETED',
			conclusion: run.bucket === 'pending' ? '' : run.state,
		})),
		comments: general.map((item) => ({
			author: item.user,
			body: item.body,
			createdAt: item.created_at,
		})),
		reviews: inline.map((item) => ({
			author: item.user,
			body: item.body,
			submittedAt: item.created_at,
			state: 'COMMENTED',
		})),
	};
	const table = runs.map((run) => `${run.name}\t${run.bucket}\t1m2s\t${url}/checks`).join('\n');
	const text = [
		`title:\t${pr.title}`,
		`state:\t${json.state}`,
		`number:\t${pr.number}`,
		`url:\t${url}`,
		'--',
		body,
		...comments.map(
			(item) =>
				`${item.author} commented (${item.at})${item.path ? ` on ${item.path}:${item.line}` : ''}:\n${item.body}\n`
		),
	].join('\n');
	return {
		pr,
		branch,
		state,
		url,
		id,
		read,
		json,
		runs,
		table,
		text,
		inline,
		general,
		failed,
		pending,
	};
}
