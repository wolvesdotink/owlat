/**
 * The checks a write request passes before it runs or waits for approval:
 * every target lies in one of the client's mailboxes, and every address, time
 * and folder is one this server allows. Wire ids arrive as plain strings and
 * are turned into row ids here, so a malformed or foreign id is a refusal, not
 * a throw.
 *
 * Not a Convex function module; `mcp/actions.ts` calls it.
 */

import { v } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { isValidEmail, normalizeEmail } from '../lib/inputGuards';
import { literalUnion } from '../lib/literalUnion';
import { MCP_THREAD_TOOL_NAMES, type McpCurrentAction } from '../lib/validators/mcp';
import { openStoredInlineBody } from '../lib/messageBodyStore';
import { isAllowedHookTarget } from '../mail/filterValidation';
import { plainBody, withheldFor } from './mailText';
import type { McpScopes } from './permissions';
import { UNKNOWN_MAILBOX } from './reads';
import { SNOOZE_DAYS_MAX } from './writeTools';

const UNKNOWN_THREAD = 'No conversation with that id is available to this connection.';
const UNKNOWN_DRAFT = 'No draft with that id is available to this connection.';
const NOT_ITS_DRAFT =
	'This connection may only change and send drafts it created itself. Create a draft of your own instead.';
export const DRAFT_CHANGED =
	'That draft changed since you read it. Call read_draft again and base the change on its version.';
/** Decided actions read back to find the draft an earlier approval created. */
const OWN_ACTIONS_SCAN = 200;

/** A write as it arrives from the wire: ids are still plain strings. */
export const writeRequestValidator = v.union(
	v.object({
		tool: v.literal('create_draft'),
		mailboxId: v.string(),
		to: v.array(v.string()),
		cc: v.array(v.string()),
		subject: v.string(),
		body: v.string(),
		inReplyToMessageId: v.optional(v.string()),
	}),
	v.object({
		tool: v.literal('update_draft'),
		draftId: v.string(),
		basedOnEdit: v.number(),
		to: v.optional(v.array(v.string())),
		cc: v.optional(v.array(v.string())),
		subject: v.optional(v.string()),
		body: v.optional(v.string()),
	}),
	v.object({ tool: v.literal('discard_draft'), draftId: v.string() }),
	v.object({
		tool: v.literal('send_draft'),
		draftId: v.string(),
		sendAt: v.optional(v.number()),
	}),
	v.object({
		tool: literalUnion(['create_folder', 'create_label']),
		mailboxId: v.string(),
		name: v.string(),
	}),
	v.object({
		tool: literalUnion(MCP_THREAD_TOOL_NAMES),
		threadIds: v.array(v.string()),
		isOn: v.optional(v.boolean()),
		folderId: v.optional(v.string()),
		labelId: v.optional(v.string()),
		until: v.optional(v.number()),
	})
);
export type WriteRequest = typeof writeRequestValidator.type;

type Refused = { ok: false; status: 'denied' | 'invalid'; message: string };
type Checked =
	| {
			ok: true;
			mailboxId: Id<'mailboxes'>;
			threadId?: Id<'mailThreads'>;
			action: McpCurrentAction;
	  }
	| Refused;

function refuse(status: 'denied' | 'invalid', message: string): Refused {
	return { ok: false, status, message };
}

function addresses(raw: string[]): string[] | null {
	const normalized = raw.map(normalizeEmail);
	return normalized.every(isValidEmail) ? [...new Set(normalized)] : null;
}

/**
 * Did this client create the draft? A draft made before drafts named their
 * client is known by the approved action that made it.
 */
async function isOwnDraft(
	ctx: QueryCtx,
	client: Doc<'mcpClients'>,
	draft: Doc<'mailDrafts'>
): Promise<boolean> {
	if (draft.createdByMcpClientId !== undefined) return draft.createdByMcpClientId === client._id;
	const approved = await ctx.db
		.query('mcpPendingActions')
		.withIndex('by_client_and_status', (q) => q.eq('clientId', client._id).eq('status', 'approved'))
		.order('desc')
		.take(OWN_ACTIONS_SCAN);
	return approved.some((action) => action.resultDraftId === draft._id);
}

type Reach = {
	client: Doc<'mcpClients'>;
	mailboxIds: ReadonlySet<Id<'mailboxes'>>;
	scopes: McpScopes;
};

/** A draft this client may write: reachable, its own and still being composed. */
async function ownDraft(
	ctx: QueryCtx,
	reach: Reach,
	rawDraftId: string
): Promise<{ ok: true; draft: Doc<'mailDrafts'> } | Refused> {
	const draftId = ctx.db.normalizeId('mailDrafts', rawDraftId);
	const draft = draftId ? await ctx.db.get(draftId) : null;
	if (!draft || !reach.mailboxIds.has(draft.mailboxId)) return refuse('denied', UNKNOWN_DRAFT);
	if (!(await isOwnDraft(ctx, reach.client, draft))) return refuse('denied', NOT_ITS_DRAFT);
	if (draft.state !== 'draft') return refuse('invalid', 'That draft is already being sent.');
	return { ok: true, draft };
}

async function checkCreateDraft(
	ctx: QueryCtx,
	reach: Reach,
	request: Extract<WriteRequest, { tool: 'create_draft' }>
): Promise<Checked> {
	const mailboxId = ctx.db.normalizeId('mailboxes', request.mailboxId);
	if (!mailboxId || !reach.mailboxIds.has(mailboxId)) return refuse('denied', UNKNOWN_MAILBOX);
	const to = addresses(request.to);
	const cc = addresses(request.cc);
	if (!to || !cc) return refuse('invalid', 'to and cc must hold valid email addresses.');
	const content = {
		tool: 'create_draft',
		to,
		cc,
		subject: request.subject,
		body: request.body,
	} as const;
	if (request.inReplyToMessageId === undefined) return { ok: true, mailboxId, action: content };
	const messageId = ctx.db.normalizeId('mailMessages', request.inReplyToMessageId);
	const message = messageId ? await ctx.db.get(messageId) : null;
	if (!message || message.mailboxId !== mailboxId) {
		return refuse('denied', 'No message with that id is in this mailbox.');
	}
	// An empty subject takes over the message's own (`mcp/draftWrites.ts`), which
	// the client could then read back, or mail to anyone.
	if (request.subject === '') {
		const body = plainBody(await openStoredInlineBody(ctx.db, message));
		if (withheldFor(message, body, reach.scopes)) {
			return refuse(
				'invalid',
				'The text of that message is withheld from this connection, so its subject cannot be taken over. Pass a subject.'
			);
		}
	}
	return {
		ok: true,
		mailboxId,
		threadId: message.threadId,
		action: { ...content, inReplyToMessageId: message._id },
	};
}

async function checkDraftWrite(
	ctx: QueryCtx,
	reach: Reach,
	request: Extract<WriteRequest, { tool: 'update_draft' | 'discard_draft' | 'send_draft' }>
): Promise<Checked> {
	const found = await ownDraft(ctx, reach, request.draftId);
	if (!found.ok) return found;
	const { draft } = found;
	const target = {
		ok: true as const,
		mailboxId: draft.mailboxId,
		...(draft.threadId ? { threadId: draft.threadId } : {}),
	};
	switch (request.tool) {
		case 'discard_draft':
			return { ...target, action: { tool: 'discard_draft', draftId: draft._id } };
		case 'send_draft': {
			if (draft.toAddresses.length + draft.ccAddresses.length + draft.bccAddresses.length === 0) {
				return refuse('invalid', 'That draft has no recipients.');
			}
			if (request.sendAt !== undefined && request.sendAt <= Date.now()) {
				return refuse('invalid', 'send_at must be in the future.');
			}
			return {
				...target,
				action: {
					tool: 'send_draft',
					draftId: draft._id,
					...(request.sendAt !== undefined ? { sendAt: request.sendAt } : {}),
				},
			};
		}
		case 'update_draft': {
			const to = request.to && addresses(request.to);
			const cc = request.cc && addresses(request.cc);
			if (to === null || cc === null) {
				return refuse('invalid', 'to and cc must hold valid email addresses.');
			}
			if (draft.lastEditedAt !== request.basedOnEdit) {
				return refuse('invalid', DRAFT_CHANGED);
			}
			return {
				...target,
				action: {
					tool: 'update_draft',
					draftId: draft._id,
					basedOnEdit: request.basedOnEdit,
					...(to ? { to } : {}),
					...(cc ? { cc } : {}),
					...(request.subject !== undefined ? { subject: request.subject } : {}),
					...(request.body !== undefined ? { body: request.body } : {}),
				},
			};
		}
	}
}

type ThreadRequest = Extract<WriteRequest, { threadIds: string[] }>;

/** The named conversations, all reachable and all in one mailbox. */
async function reachableThreads(
	ctx: QueryCtx,
	reach: Reach,
	rawThreadIds: string[]
): Promise<{ ok: true; mailboxId: Id<'mailboxes'>; threadIds: Id<'mailThreads'>[] } | Refused> {
	const threadIds = new Set<Id<'mailThreads'>>();
	let mailboxId: Id<'mailboxes'> | undefined;
	for (const raw of rawThreadIds) {
		const threadId = ctx.db.normalizeId('mailThreads', raw);
		const thread = threadId ? await ctx.db.get(threadId) : null;
		if (!thread || !reach.mailboxIds.has(thread.mailboxId)) return refuse('denied', UNKNOWN_THREAD);
		if (mailboxId !== undefined && mailboxId !== thread.mailboxId) {
			return refuse('invalid', 'All conversations of one call must be in the same mailbox.');
		}
		mailboxId = thread.mailboxId;
		threadIds.add(thread._id);
	}
	if (mailboxId === undefined) return refuse('invalid', 'thread_ids must not be empty.');
	return { ok: true, mailboxId, threadIds: [...threadIds] };
}

/** The fields one thread tool needs beside its conversations, checked in their mailbox. */
async function checkThreadFields(
	ctx: QueryCtx,
	mailboxId: Id<'mailboxes'>,
	request: ThreadRequest
): Promise<
	| {
			ok: true;
			fields: { folderId?: Id<'mailFolders'>; labelId?: Id<'mailLabels'>; until?: number };
	  }
	| Refused
> {
	switch (request.tool) {
		case 'move_threads': {
			const folderId = ctx.db.normalizeId('mailFolders', request.folderId ?? '');
			const folder = folderId ? await ctx.db.get(folderId) : null;
			if (!folder || folder.mailboxId !== mailboxId) {
				return refuse('denied', 'No folder with that id is in this conversation’s mailbox.');
			}
			// Trash and Spam have tools of their own under another permission; Sent
			// and Drafts hold what their names say and nothing filed there by hand.
			if (!isAllowedHookTarget(folder)) {
				return refuse(
					'invalid',
					'Conversations cannot be moved into Trash, Spam, Sent or Drafts with this tool.'
				);
			}
			return { ok: true, fields: { folderId: folder._id } };
		}
		case 'label_threads': {
			const labelId = ctx.db.normalizeId('mailLabels', request.labelId ?? '');
			const label = labelId ? await ctx.db.get(labelId) : null;
			if (!label || label.mailboxId !== mailboxId) {
				return refuse('denied', 'No label with that id is in this conversation’s mailbox.');
			}
			return { ok: true, fields: { labelId: label._id } };
		}
		case 'snooze_threads': {
			const now = Date.now();
			const until = request.until ?? 0;
			if (until <= now) return refuse('invalid', 'until must be in the future.');
			if (until > now + SNOOZE_DAYS_MAX * 24 * 60 * 60 * 1000) {
				return refuse('invalid', `until must be at most ${SNOOZE_DAYS_MAX} days ahead.`);
			}
			return { ok: true, fields: { until } };
		}
		default:
			return { ok: true, fields: {} };
	}
}

async function checkThreadWrite(
	ctx: QueryCtx,
	reach: Reach,
	request: ThreadRequest
): Promise<Checked> {
	const threads = await reachableThreads(ctx, reach, request.threadIds);
	if (!threads.ok) return threads;
	const extra = await checkThreadFields(ctx, threads.mailboxId, request);
	if (!extra.ok) return extra;
	const [first, ...others] = threads.threadIds;
	return {
		ok: true,
		mailboxId: threads.mailboxId,
		...(first && others.length === 0 ? { threadId: first } : {}),
		action: {
			tool: request.tool,
			threadIds: threads.threadIds,
			...(request.isOn !== undefined ? { isOn: request.isOn } : {}),
			...extra.fields,
		},
	};
}

/**
 * Check a write against what the client reaches now and turn its wire ids
 * into row ids. A target outside the client's mailboxes reads like a missing
 * one, so the answer never confirms an id that exists elsewhere.
 */
export async function checkRequest(
	ctx: QueryCtx,
	reach: Reach,
	request: WriteRequest
): Promise<Checked> {
	switch (request.tool) {
		case 'create_draft':
			return checkCreateDraft(ctx, reach, request);
		case 'update_draft':
		case 'discard_draft':
		case 'send_draft':
			return checkDraftWrite(ctx, reach, request);
		case 'create_folder':
		case 'create_label': {
			const mailboxId = ctx.db.normalizeId('mailboxes', request.mailboxId);
			if (!mailboxId || !reach.mailboxIds.has(mailboxId)) return refuse('denied', UNKNOWN_MAILBOX);
			return { ok: true, mailboxId, action: { tool: request.tool, name: request.name } };
		}
		default:
			return checkThreadWrite(ctx, reach, request);
	}
}
