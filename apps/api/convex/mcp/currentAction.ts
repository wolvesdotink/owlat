/**
 * The one-conversation tools of the previous release, read as the batch tools
 * that replaced them: a client keeps a tool list for a while, and a stored
 * action or log row keeps the name it was written with.
 *
 * Pure.
 */

import {
	MCP_THREAD_TOOL_NAMES,
	type McpAction,
	type McpCurrentAction,
	type McpLegacyToolName,
	type McpThreadAction,
	type McpThreadToolName,
} from '../lib/validators/mcp';

const LEGACY_TOOLS: ReadonlyMap<string, McpThreadToolName> = new Map<
	McpLegacyToolName,
	McpThreadToolName
>([
	['archive_thread', 'archive_threads'],
	['move_thread', 'move_threads'],
	['label_thread', 'label_threads'],
]);

/**
 * A call to a one-conversation tool as its batch tool takes it. Clients keep a
 * tool list for a while, so the old names answer although no list shows them.
 */
export function fromLegacyCall(
	name: unknown,
	args: Record<string, unknown>
): { name: unknown; args: Record<string, unknown> } {
	const current = typeof name === 'string' ? LEGACY_TOOLS.get(name) : undefined;
	if (!current) return { name, args };
	const { thread_id: threadId, ...rest } = args;
	return {
		name: current,
		args: { ...rest, thread_ids: threadId === undefined ? undefined : [threadId] },
	};
}

/** The batch tool a stored one-conversation tool name stands for. */
export function currentToolName<T extends string>(
	name: T
): Exclude<T, McpLegacyToolName> | McpThreadToolName {
	return LEGACY_TOOLS.get(name) ?? (name as Exclude<T, McpLegacyToolName>);
}

function isThreadTool(name: string): name is McpThreadToolName {
	return (MCP_THREAD_TOOL_NAMES as readonly string[]).includes(name);
}

/** An action as it runs: one stored by the previous release is read as its batch tool. */
export function currentAction(action: McpAction): McpCurrentAction {
	switch (action.tool) {
		case 'archive_thread':
			return { tool: 'archive_threads', threadIds: [action.threadId] };
		case 'move_thread':
			return { tool: 'move_threads', threadIds: [action.threadId], folderId: action.folderId };
		case 'label_thread':
			return {
				tool: 'label_threads',
				threadIds: [action.threadId],
				labelId: action.labelId,
				isOn: action.add,
			};
		default:
			return action;
	}
}

export function isThreadAction(action: McpCurrentAction): action is McpThreadAction {
	return isThreadTool(action.tool);
}
