import { v, type Infer } from 'convex/values';
import { MAIL_AGENT_SCOPES, MAIL_AGENT_UNATTENDED_SCOPES } from '@owlat/shared/mailAgentScopes';
import { literalUnion } from '../literalUnion';

/**
 * The two levels a connection had before scopes. A row still stores one, kept in
 * step with its scopes, because a page of the previous release reads it. What a
 * connection may do is decided by its scopes alone (`mcp/permissions.ts`).
 */
export const MCP_CLIENT_ACCESS = ['read', 'read_write'] as const;
export type McpClientAccess = (typeof MCP_CLIENT_ACCESS)[number];
export const mcpClientAccessValidator = literalUnion(MCP_CLIENT_ACCESS);

export const mailAgentScopeValidator = literalUnion(MAIL_AGENT_SCOPES);
export const mailAgentUnattendedScopeValidator = literalUnion(MAIL_AGENT_UNATTENDED_SCOPES);

/** The tools that change nothing. */
export const MCP_READ_TOOL_NAMES = [
	'list_mailboxes',
	'list_folders',
	'list_labels',
	'list_threads',
	'search_mail',
	'read_thread',
	'list_drafts',
	'read_draft',
	'list_pending_actions',
	'get_action_status',
] as const;

/** The tools that change a batch of conversations; all of them share one argument shape. */
export const MCP_THREAD_TOOL_NAMES = [
	'mark_threads',
	'star_threads',
	'archive_threads',
	'unarchive_threads',
	'move_threads',
	'label_threads',
	'snooze_threads',
	'unsnooze_threads',
	'pin_threads',
	'mute_threads',
	'trash_threads',
	'restore_threads',
	'report_spam',
	'not_spam',
] as const;
export type McpThreadToolName = (typeof MCP_THREAD_TOOL_NAMES)[number];

/** The tools that change something. Each needs a scope and, unless allowed to run unattended, an approval. */
export const MCP_WRITE_TOOL_NAMES = [
	...MCP_THREAD_TOOL_NAMES,
	'create_folder',
	'create_label',
	'create_draft',
	'update_draft',
	'discard_draft',
	'send_draft',
] as const;

/**
 * Names the one-conversation tools had. A call to one is read as its batch
 * tool (`mcp/writeTools.ts`), and rows stored under these names stay readable.
 */
export const MCP_LEGACY_TOOL_NAMES = ['archive_thread', 'move_thread', 'label_thread'] as const;
export type McpLegacyToolName = (typeof MCP_LEGACY_TOOL_NAMES)[number];

/** Every tool an MCP client can call. */
export const MCP_TOOL_NAMES = [...MCP_READ_TOOL_NAMES, ...MCP_WRITE_TOOL_NAMES] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];
export type McpWriteToolName = (typeof MCP_WRITE_TOOL_NAMES)[number];

/** A tool name as the activity log stores it. */
export const mcpToolNameValidator = literalUnion([...MCP_TOOL_NAMES, ...MCP_LEGACY_TOOL_NAMES]);

export function isMcpWriteTool(name: McpToolName): name is McpWriteToolName {
	return (MCP_WRITE_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * How one tool call, or one step of a write, ended: `ok`, `denied` (the client
 * lost access to what it asked for), `invalid` (bad arguments), `error` (the
 * server failed, or an approved write could not run). A write adds a row when
 * it is asked for (`pending_approval`) and one when it leaves that state
 * (`approved`, `rejected`, `expired`, `cancelled`).
 */
export const mcpActivityOutcomeValidator = v.union(
	v.literal('ok'),
	v.literal('denied'),
	v.literal('invalid'),
	v.literal('error'),
	v.literal('pending_approval'),
	v.literal('approved'),
	v.literal('rejected'),
	v.literal('expired'),
	v.literal('cancelled')
);
export type McpActivityOutcome = Infer<typeof mcpActivityOutcomeValidator>;

/**
 * Where a write waiting for approval stands. `approved` ran, `failed` was
 * approved but could not run (access gone, the draft already sent, ...),
 * `cancelled` went with its revoked token.
 */
export const MCP_ACTION_STATUSES = [
	'pending',
	'approved',
	'rejected',
	'expired',
	'failed',
	'cancelled',
] as const;
export type McpActionStatus = (typeof MCP_ACTION_STATUSES)[number];
export const mcpActionStatusValidator = literalUnion(MCP_ACTION_STATUSES);

/**
 * One write a client asked for, with its targets already checked against the
 * mailbox when it was asked. Approval checks them again.
 */
export const mcpActionValidator = v.union(
	v.object({
		tool: v.literal('create_draft'),
		to: v.array(v.string()),
		cc: v.array(v.string()),
		subject: v.string(),
		body: v.string(),
		inReplyToMessageId: v.optional(v.id('mailMessages')),
	}),
	v.object({
		tool: v.literal('send_draft'),
		draftId: v.id('mailDrafts'),
		// Absent: it goes out as soon as it is approved.
		sendAt: v.optional(v.number()),
	}),
	v.object({
		tool: v.literal('update_draft'),
		draftId: v.id('mailDrafts'),
		// The draft's `lastEditedAt` the client read: an edit since then wins.
		basedOnEdit: v.number(),
		to: v.optional(v.array(v.string())),
		cc: v.optional(v.array(v.string())),
		subject: v.optional(v.string()),
		body: v.optional(v.string()),
	}),
	v.object({ tool: v.literal('discard_draft'), draftId: v.id('mailDrafts') }),
	v.object({ tool: literalUnion(['create_folder', 'create_label']), name: v.string() }),
	// `isOn` is the asked state of the tools that switch something: read, starred,
	// labelled, pinned, muted. The other fields belong to the tool that names them.
	v.object({
		tool: literalUnion(MCP_THREAD_TOOL_NAMES),
		threadIds: v.array(v.id('mailThreads')),
		isOn: v.optional(v.boolean()),
		folderId: v.optional(v.id('mailFolders')),
		labelId: v.optional(v.id('mailLabels')),
		until: v.optional(v.number()),
	}),
	// The one-conversation tools, as actions stored before the batch tools.
	v.object({ tool: v.literal('archive_thread'), threadId: v.id('mailThreads') }),
	v.object({
		tool: v.literal('move_thread'),
		threadId: v.id('mailThreads'),
		folderId: v.id('mailFolders'),
	}),
	v.object({
		tool: v.literal('label_thread'),
		threadId: v.id('mailThreads'),
		labelId: v.id('mailLabels'),
		add: v.boolean(),
	})
);
export type McpAction = Infer<typeof mcpActionValidator>;
export type McpLegacyAction = Extract<McpAction, { tool: McpLegacyToolName }>;
/** An action as it runs: a stored one-conversation action is read as its batch tool. */
export type McpCurrentAction = Exclude<McpAction, McpLegacyAction>;
export type McpThreadAction = Extract<McpAction, { tool: McpThreadToolName }>;

/**
 * One reversible effect of a write, with what it replaced. Undo restores an
 * entry only while the mail still is as the write left it (`mcp/undo.ts`).
 */
export const mcpChangeValidator = v.union(
	v.object({
		kind: v.literal('folder'),
		messageId: v.id('mailMessages'),
		before: v.id('mailFolders'),
		after: v.id('mailFolders'),
	}),
	v.object({
		kind: literalUnion(['seen', 'flagged']),
		messageId: v.id('mailMessages'),
		after: v.boolean(),
	}),
	v.object({
		kind: v.literal('label'),
		messageId: v.id('mailMessages'),
		labelId: v.id('mailLabels'),
		after: v.boolean(),
	}),
	v.object({
		kind: v.literal('snooze'),
		messageId: v.id('mailMessages'),
		before: v.union(v.number(), v.null()),
		after: v.union(v.number(), v.null()),
	}),
	v.object({
		kind: literalUnion(['pin', 'mute']),
		threadId: v.id('mailThreads'),
		after: v.boolean(),
	})
);
export type McpChange = Infer<typeof mcpChangeValidator>;
