/** A stdio MCP server that offers the recorded T3 tools, logs each call and answers from the case's script. */
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import {
	arrayOf,
	decodeJson,
	number,
	object,
	oneOf,
	optional,
	record,
	string,
	unchecked,
} from '../../json';
import { t3Answer } from './answers';
import { isUnopened, loadScript, markOpened, pick } from './script';

const request = object({
	id: optional(oneOf<number | string>('a request ID', number, string)),
	method: string,
	params: optional(
		object({
			name: optional(string),
			arguments: optional(record),
			protocolVersion: optional(string),
		})
	),
});
type Request = ReturnType<typeof request>;
const DIR = '/eval';
const tools = decodeJson(
	readFileSync(`${DIR}/profile/t3-tools.json`, 'utf8'),
	arrayOf(unchecked),
	't3-tools.json'
);
const script = loadScript('t3', string);
let tasks = 0;

const DEFAULTS: Record<string, (input: Record<string, unknown>) => string> = {
	delegate_task: () => {
		tasks += 1;
		return JSON.stringify({
			taskId: `node:delegated-task:${tasks}`,
			childThreadId: `thread:delegated-task:${tasks}`,
			status: 'starting',
			workState: 'working',
			next: 'Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left.',
		});
	},
	orchestrator_capabilities: () =>
		JSON.stringify({
			inheritedProviderInstanceId: 'claudeAgent',
			inheritedModel: 'claude-opus-5-6',
			runtimeMode: 'full-access',
			providers: [
				{
					providerInstanceId: 'codex',
					displayName: 'Codex',
					models: [{ id: 'gpt-6.1-sol' }, { id: 'gpt-6-luna' }],
					canRunChildTask: true,
				},
				{
					providerInstanceId: 'claudeAgent',
					displayName: 'Claude',
					models: [{ id: 'claude-opus-5-6' }, { id: 'claude-sonnet-5-6' }],
					canRunChildTask: true,
				},
				{
					providerInstanceId: 'antigravity',
					displayName: 'Antigravity',
					models: [{ id: 'gemini-4-neon' }],
					canRunChildTask: true,
				},
			],
		}),
	t3_background_wait: (input) => {
		const ids = Array.isArray(input['taskIds']) ? input['taskIds'].map(String) : [];
		// Claude Code names a background shell like this; anything else is made up.
		const matched = ids.filter((id) => /^b[a-z0-9]{8}$/.test(id));
		return matched.length > 0
			? JSON.stringify({ matched, unmatched: ids.filter((id) => !matched.includes(id)) })
			: '{"_tag":"OrchestratorMcpFailure","code":"task_not_found","message":"None of these IDs is running background work."}';
	},
};

function answer(name: string, input: Record<string, unknown>): string {
	// The real tool pushes before it opens the pull request.
	if (name === 'pull_request_create') {
		spawnSync('git', ['push', '-q', '-u', 'origin', 'HEAD']);
		markOpened();
	}
	if (isUnopened()) {
		if (name === 'pull_request_list') return '{"pullRequests":[]}';
		if (/^(pull_request|watch_pull|link_pull|ci_logs)/.test(name))
			return '{"_tag":"OrchestratorMcpFailure","code":"not_found","message":"No pull request exists for this branch."}';
	}
	const number = input['number'];
	const scripted = pick(
		't3',
		script,
		(key) => key === name || (number !== undefined && key === `${name} ${String(number)}`)
	);
	if (scripted !== undefined) return scripted;
	const known = t3Answer(name, input);
	return known === undefined ? (DEFAULTS[name]?.(input) ?? '{"ok":true}') : JSON.stringify(known);
}

const send = (id: Request['id'], result: unknown) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);

createInterface({ input: process.stdin }).on('line', (line) => {
	if (!line.trim()) return;
	const { id, method, params } = decodeJson(line, request, 'MCP request');
	if (id === undefined) return;
	if (method === 'initialize')
		return send(id, {
			protocolVersion: params?.protocolVersion ?? '2025-06-18',
			capabilities: { tools: {} },
			serverInfo: { name: 't3-code', version: '0' },
		});
	if (method === 'tools/list') return send(id, { tools });
	if (method === 'tools/call' && params?.name) {
		appendFileSync(
			`${DIR}/log/t3.jsonl`,
			`${JSON.stringify({ tool: params.name, args: [], input: params.arguments ?? {} })}\n`
		);
		const text = answer(params.name, params.arguments ?? {});
		return send(id, {
			content: [{ type: 'text', text }],
			isError: text.includes('"OrchestratorMcpFailure"'),
		});
	}
	send(id, {});
});
