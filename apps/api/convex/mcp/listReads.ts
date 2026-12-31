/**
 * The MCP read tools that list a folder's conversations and the drafts. Same
 * rules as `mcp/reads.ts`: the reach is resolved first, foreign ids read like
 * missing ones, and mail text leaves through `mcp/mailText.ts`.
 */

import { v } from 'convex/values';
import { internalQuery, type QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { openMailDraftBody } from '../lib/messageBody';
import { isMessageSnoozed } from '../lib/mailSnooze';
import { accessRefusal, resolveMcpAccess } from './access';
import {
	bodyFields,
	isSealedMail,
	isSecurityRow,
	plainBody,
	scrubbed,
	shownSubject,
} from './mailText';
import type { McpScopes } from './permissions';
import { denied, iso, person, pickMailbox, type ToolOutcome } from './reads';

const DRAFTS_MAX = 50;

/** The wanted folder of the mailbox, or its inbox. */
async function pickFolder(
	ctx: QueryCtx,
	mailboxId: Id<'mailboxes'>,
	rawFolderId: string | undefined
): Promise<Doc<'mailFolders'> | null> {
	if (rawFolderId === undefined) {
		return ctx.db
			.query('mailFolders')
			.withIndex('by_mailbox_and_role', (q) => q.eq('mailboxId', mailboxId).eq('role', 'inbox'))
			.first();
	}
	const folderId = ctx.db.normalizeId('mailFolders', rawFolderId);
	const folder = folderId ? await ctx.db.get(folderId) : null;
	return folder && folder.mailboxId === mailboxId ? folder : null;
}

/** One conversation, described by its newest message on the page. */
function threadRow(thread: Doc<'mailThreads'>, message: Doc<'mailMessages'>, scopes: McpScopes) {
	const withheld =
		isSealedMail(message) && !scopes.has('postbox:sealed-mail')
			? 'sealed_mail'
			: !scopes.has('postbox:security-mail') && isSecurityRow(message)
				? 'security_mail'
				: null;
	return {
		thread_id: thread._id,
		message_id: message._id,
		from: person(message.fromAddress, message.fromName),
		subject: shownSubject(message.subject, withheld),
		...(withheld ? { text_withheld: withheld } : { snippet: scrubbed(message.snippet) }),
		received_at: iso(message.receivedAt),
		messages: thread.messageCount,
		unread: thread.unreadCount,
		starred: thread.hasFlagged,
		pinned: thread.pinnedAt !== undefined,
		muted: thread.mutedAt !== undefined,
		label_ids: thread.labelIds,
		has_attachments: thread.hasAttachments,
	};
}

export const listThreads = internalQuery({
	args: {
		clientId: v.id('mcpClients'),
		mailboxId: v.string(),
		folderId: v.optional(v.string()),
		isUnreadOnly: v.boolean(),
		limit: v.number(),
		cursor: v.optional(v.string()),
	},
	handler: async (ctx, args): Promise<ToolOutcome> => {
		const picked = await pickMailbox(ctx, args.clientId, args.mailboxId);
		if (!picked.ok) return picked.outcome;
		const mailboxId = picked.mailbox._id;
		const folder = await pickFolder(ctx, mailboxId, args.folderId);
		if (!folder) return denied('No folder with that id is in this mailbox.', { mailboxId });
		const page = await ctx.db
			.query('mailMessages')
			.withIndex('by_folder_and_received', (q) => q.eq('folderId', folder._id))
			.order('desc')
			.paginate({ cursor: args.cursor ?? null, numItems: args.limit });
		const now = Date.now();
		const threads = new Map<Id<'mailThreads'>, ReturnType<typeof threadRow>>();
		for (const message of page.page) {
			if (threads.has(message.threadId) || isMessageSnoozed(message, now)) continue;
			const thread = await ctx.db.get(message.threadId);
			if (!thread || (args.isUnreadOnly && thread.unreadCount === 0)) continue;
			threads.set(thread._id, threadRow(thread, message, picked.access.scopes));
		}
		return {
			status: 'ok',
			payload: {
				mailbox_id: mailboxId,
				folder_id: folder._id,
				threads: [...threads.values()],
				next_cursor: page.isDone ? null : page.continueCursor,
			},
			audit: { mailboxId, resultCount: threads.size },
		};
	},
});

/**
 * A draft of the member's own may quote mail whose text this connection may not
 * see, so its body follows the message it answers. The connection's own drafts
 * hold only what it wrote.
 */
async function isDraftTextShown(
	ctx: QueryCtx,
	draft: Doc<'mailDrafts'>,
	clientId: Id<'mcpClients'>,
	scopes: McpScopes
): Promise<boolean> {
	if (draft.createdByMcpClientId === clientId || !draft.inReplyToMessageId) return true;
	const original = await ctx.db.get(draft.inReplyToMessageId);
	if (!original) return true;
	if (isSealedMail(original) && !scopes.has('postbox:sealed-mail')) return false;
	return scopes.has('postbox:security-mail') || !isSecurityRow(original);
}

function draftHead(draft: Doc<'mailDrafts'>, clientId: Id<'mcpClients'>) {
	return {
		draft_id: draft._id,
		to: draft.toAddresses,
		cc: draft.ccAddresses,
		subject: scrubbed(draft.subject),
		edited_at: iso(draft.lastEditedAt),
		state:
			draft.state === 'draft' ? 'draft' : draft.state === 'scheduled' ? 'scheduled' : 'sending',
		...(draft.scheduledSendAt !== undefined ? { send_at: iso(draft.scheduledSendAt) } : {}),
		...(draft.threadId ? { thread_id: draft.threadId } : {}),
		created_by_this_connection: draft.createdByMcpClientId === clientId,
	};
}

export const listDrafts = internalQuery({
	args: { clientId: v.id('mcpClients'), mailboxId: v.string() },
	handler: async (ctx, args): Promise<ToolOutcome> => {
		const picked = await pickMailbox(ctx, args.clientId, args.mailboxId);
		if (!picked.ok) return picked.outcome;
		const mailboxId = picked.mailbox._id;
		const rows = await ctx.db
			.query('mailDrafts')
			// Live drafts only: an answered one is hidden in the app too.
			.withIndex('by_mailbox_live_and_edited', (q) =>
				q.eq('mailboxId', mailboxId).eq('obsoleted.at', undefined)
			)
			.order('desc')
			.take(DRAFTS_MAX);
		const drafts = rows.map((draft) => draftHead(draft, args.clientId));
		return {
			status: 'ok',
			payload: { mailbox_id: mailboxId, drafts },
			audit: { mailboxId, resultCount: drafts.length },
		};
	},
});

export const readDraft = internalQuery({
	args: { clientId: v.id('mcpClients'), draftId: v.string() },
	handler: async (ctx, args): Promise<ToolOutcome> => {
		const access = await resolveMcpAccess(ctx, args.clientId);
		if (!access.ok) return denied(accessRefusal(access.reason));
		const draftId = ctx.db.normalizeId('mailDrafts', args.draftId);
		const draft = draftId ? await ctx.db.get(draftId) : null;
		if (
			!draft ||
			draft.obsoleted ||
			!access.mailboxes.some((mailbox) => mailbox._id === draft.mailboxId)
		) {
			return denied('No draft with that id is available to this connection.');
		}
		const isShown = await isDraftTextShown(ctx, draft, args.clientId, access.scopes);
		const opened = isShown ? await openMailDraftBody(draft) : null;
		return {
			status: 'ok',
			payload: {
				...draftHead(draft, args.clientId),
				version: draft.lastEditedAt,
				...(opened
					? bodyFields(plainBody({ html: opened.bodyHtml, text: opened.bodyText }))
					: { body: '', text_withheld: 'quotes_withheld_mail' }),
				attachments: draft.attachments.map((file) => ({
					filename: scrubbed(file.filename),
					size: file.size,
				})),
			},
			audit: {
				mailboxId: draft.mailboxId,
				...(draft.threadId ? { threadId: draft.threadId } : {}),
				resultCount: 1,
			},
		};
	},
});
