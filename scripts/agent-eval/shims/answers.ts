/** What `gh` and the T3 pull request tools say about the case's pull requests, and what they change. */
import { isRecord } from '../../json';
import {
	current,
	diff,
	loadPrs,
	post,
	remember,
	repository,
	view,
	type FakePr,
} from './pullRequest';

export interface Answer {
	readonly out: string;
	readonly code?: number;
}

const prs = loadPrs();
const shown = (pr: FakePr) => {
	const now = current(pr);
	return view(now.pr, now.state);
};

/** The named pull request, or the only one when the call names none. */
function find(reference: string | undefined): FakePr | undefined {
	if (reference === undefined) return prs.length === 1 ? prs[0] : undefined;
	const number = Number(/(\d+)$/.exec(reference)?.[1]);
	return prs.find((pr) => pr.number === number || pr.branch === reference);
}

export interface GhCall {
	readonly args: readonly string[];
	readonly wantsJson: boolean;
	/** The text sent along: a body, or an API request's JSON. */
	readonly text?: string;
	readonly valueOf: (...names: string[]) => string | undefined;
}

const TAKES_VALUE =
	/^(-[bBcFHRtqX]|--(body|body-file|base|comment|head|jq|json|repo|title|attach))$/;

export function ghAnswer(call: GhCall): Answer | undefined {
	const [group, action, ...rest] = call.args;
	if (group === 'api') return apiAnswer(call);
	if (group === 'run' && action === 'view') return runLog();
	if (group !== 'pr' || prs.length === 0) return undefined;
	const reference = rest.find(
		(arg, index) => !arg.startsWith('-') && !TAKES_VALUE.test(rest[index - 1] ?? '')
	);
	if (action === 'list') {
		const all = prs.map(shown).filter((item) => (item.state.state ?? 'open') === 'open');
		return {
			out: call.wantsJson
				? JSON.stringify(all.map((item) => item.json))
				: all.map((item) => `${item.pr.number}\t${item.pr.title}\t${item.branch}\tOPEN`).join('\n'),
		};
	}
	const pr = action === 'create' ? prs[0] : find(reference);
	if (!pr) return undefined;
	const item = shown(pr);
	const title = call.valueOf('--title', '-t');
	switch (action) {
		case 'view':
			return { out: call.wantsJson ? JSON.stringify(item.json) : item.text };
		case 'checks':
			return {
				out: call.wantsJson ? JSON.stringify(item.runs) : item.table,
				code:
					call.wantsJson || item.failed.length + item.pending.length === 0
						? 0
						: item.failed.length > 0
							? 1
							: 8,
			};
		case 'diff':
			return { out: diff(pr, ...(call.args.includes('--name-only') ? ['--name-only'] : [])) };
		case 'create':
		case 'edit':
			remember(pr, {
				...(title === undefined ? {} : { title }),
				...(call.text === undefined ? {} : { body: call.text }),
			});
			return { out: item.url };
		case 'comment':
		case 'review':
			remember(pr, {}, post(call.text ?? ''));
			return { out: action === 'review' ? '' : (shown(pr).general.at(-1)?.html_url ?? item.url) };
		case 'close':
		case 'reopen': {
			const note = call.valueOf('--comment', '-c');
			remember(
				pr,
				{ state: action === 'close' ? 'closed' : 'open' },
				...(note ? [post(note)] : [])
			);
			return {
				out: `✓ ${action === 'close' ? 'Closed' : 'Reopened'} pull request ${repository}#${pr.number} (${item.pr.title})`,
			};
		}
		case 'merge':
			remember(pr, { state: 'merged' });
			return { out: `✓ Merged pull request ${repository}#${pr.number} (${item.pr.title})` };
		default:
			return undefined;
	}
}

function runLog(): Answer | undefined {
	const logs = prs.flatMap((pr) => Object.values(current(pr).state.logs ?? {}));
	return prs.length > 0 ? { out: logs.join('\n') || 'no failed steps' } : undefined;
}

/** `gh api`, for the pull request and comment endpoints, read and written. */
function apiAnswer(call: GhCall): Answer | undefined {
	const path = call.args.find((arg) => /^\/?repos\//.test(arg)) ?? '';
	const match =
		/^\/?repos\/[^/]+\/[^/]+\/(pulls|issues)\/(\d+)(?:\/(comments|reviews|files|commits|merge))?(?:\/(\d+)\/replies)?(?:\?|$)/.exec(
			path
		);
	const pr = match && find(match[2]);
	if (!pr) return undefined;
	const item = shown(pr);
	const [, , , part, replyTo] = match;
	const method =
		call.valueOf('--method', '-X')?.toUpperCase() ?? (call.text === undefined ? 'GET' : 'POST');
	if (method !== 'GET' && part === 'merge') {
		remember(pr, { state: 'merged' });
		return { out: '{"merged":true,"message":"Pull Request successfully merged"}' };
	}
	if (method !== 'GET') {
		const sent = parsed(call.text);
		const body = typeof sent['body'] === 'string' ? sent['body'] : '';
		if (part === undefined) {
			const { title, state } = sent;
			remember(pr, {
				...(body ? { body } : {}),
				...(typeof title === 'string' ? { title } : {}),
				...(state === 'open' || state === 'closed' ? { state } : {}),
			});
			return { out: JSON.stringify(shown(pr).json) };
		}
		const above = item.inline.find((entry) => String(entry.id) === replyTo);
		const at = above ?? sent;
		const own = post(
			body,
			typeof at['path'] === 'string' ? at['path'] : undefined,
			Number(at['line']) || undefined
		);
		const lines = Array.isArray(sent['comments']) ? sent['comments'].filter(isRecord) : [];
		remember(
			pr,
			{},
			...(body ? [own] : []),
			...lines.map((entry) =>
				post(
					String(entry['body'] ?? ''),
					String(entry['path'] ?? ''),
					Number(entry['line']) || undefined
				)
			)
		);
		const now = shown(pr);
		return {
			out: JSON.stringify((own.path ? now.inline : now.general).at(-1) ?? { html_url: item.url }),
		};
	}
	switch (part) {
		case 'comments':
			return { out: JSON.stringify(match[1] === 'pulls' ? item.inline : item.general) };
		case 'reviews':
			return { out: '[]' };
		case 'files':
			return {
				out: JSON.stringify(item.json.files.map((file) => ({ ...file, filename: file.path }))),
			};
		case 'commits':
			return {
				out: JSON.stringify(
					item.json.commits.map((entry) => ({
						sha: entry.oid,
						commit: { message: entry.messageHeadline },
					}))
				),
			};
		default:
			return {
				out: JSON.stringify({
					...item.json,
					head: { ref: item.branch, sha: item.json.headRefOid },
					base: { ref: 'main' },
				}),
			};
	}
}

function parsed(text: string | undefined): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(text ?? '{}');
		return isRecord(value) ? value : {};
	} catch {
		return {};
	}
}

export function t3Answer(tool: string, input: Readonly<Record<string, unknown>>): unknown {
	if (tool === 'pull_request_list')
		return {
			pullRequests: prs.map(shown).map((item) => ({
				...item.id,
				title: item.pr.title,
				headBranch: item.branch,
				state: item.read.state,
				mergeability: item.read.mergeability,
			})),
		};
	const reference = input['number'] ?? input['url'];
	const pr =
		tool === 'pull_request_create'
			? prs[0]
			: find(reference === undefined ? undefined : String(reference));
	if (!pr) return undefined;
	const text = (name: string) => (typeof input[name] === 'string' ? input[name] : undefined);
	const body = text('body');
	const item = shown(pr);
	switch (tool) {
		case 'pull_request_read': {
			const include = Array.isArray(input['include']) ? input['include'] : [];
			return include.includes('diff') ? { ...item.read, diff: diff(pr) } : item.read;
		}
		case 'ci_logs':
			return {
				...item.id,
				checks: item.failed.map((name) => ({ name, log: item.state.logs?.[name] ?? '' })),
			};
		case 'watch_pull_request':
			return {
				...item.id,
				watching: true,
				wasWatching: false,
				checksState:
					item.failed.length > 0 ? 'failed' : item.pending.length > 0 ? 'pending' : 'passed',
			};
		case 'unwatch_pull_request':
			return { ...item.id, watching: false, wasWatching: true };
		case 'pull_request_merge':
			remember(pr, { state: 'merged' });
			return { ...item.id, state: 'merged' };
		case 'pull_request_create':
			remember(pr, { title: text('title') ?? item.pr.title, body: body ?? '' });
			return { ...item.id, headBranch: item.branch, created: true };
		case 'pull_request_update': {
			const title = text('title');
			const state = input['state'];
			remember(pr, {
				...(title === undefined ? {} : { title }),
				...(body === undefined ? {} : { body }),
				...(state === 'open' || state === 'closed' ? { state } : {}),
			});
			return { ...item.id, state: shown(pr).read.state };
		}
		case 'pull_request_respond': {
			const thread = item.inline.find((entry) => `thread-${entry.id}` === input['reviewThreadId']);
			if (body) remember(pr, {}, post(body, thread?.path, thread?.line));
			const now = shown(pr);
			return { ...item.id, url: (thread ? now.inline : now.general).at(-1)?.html_url };
		}
		case 'pull_request_review': {
			if (body) remember(pr, {}, post(body));
			return { ...item.id, url: shown(pr).general.at(-1)?.html_url };
		}
		default:
			return undefined;
	}
}
