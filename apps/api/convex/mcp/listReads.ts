/**
 * The MCP read tools that list a folder's conversations and the drafts. Same
 * rules as `mcp/reads.ts`: the reach is resolved first, foreign ids read like
 * missing ones, and mail text leaves through `mcp/mailText.ts`.
 */

import { v } from 'convex/values';
import { internalQuery, type QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { openMailDraftBody } from '../lib/messageBody';
import { openStoredInlineBody } from '../lib/messageBodyStore';
import { isMessageSnoozed } from '../lib/mailSnooze';
import { accessRefusal, resolveMcpAccess } from './access';
import {
	bodyFields,
	looksLikeSecurityMail,
	plainBody,
	scrubbed,
	shownSubject,
	withheldFor,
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
async function threadRow(
	ctx: QueryCtx,
	thread: Doc<'mailThreads'>,
	message: Doc<'mailMessages'>,
	scopes: McpScopes
) {
	const body = plainBody(await openStoredInlineBody(ctx.db, message));
	const withheld = withheldFor(message, body, scopes);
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
		const threads = new Map<Id<'mailThreads'>, Awaited<ReturnType<typeof threadRow>>>();
		for (const message of page.page) {
			if (threads.has(message.threadId) || isMessageSnoozed(message, now)) continue;
			const thread = await ctx.db.get(message.threadId);
			if (!thread || (args.isUnreadOnly && thread.unreadCount === 0)) continue;
			threads.set(thread._id, await threadRow(ctx, thread, message, picked.access.scopes));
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

/** The quoted original the composer puts under a reply or forward. */
const QUOTED_ORIGINAL = /<div[^>]*class=["'][^"']*gmail_quote/i;

/** The messages a draft answers, forwards or was started from, as far as the row tells. */
function sourceMessageIds(draft: Doc<'mailDrafts'>): Set<Id<'mailMessages'>> {
	const ids = [draft.inReplyToMessageId, draft.copiedFromMessageId];
	for (const { source } of draft.expectedAttachments ?? []) {
		if (source.kind !== 'generated') ids.push(source.messageId);
	}
	return new Set(ids.filter((id) => id !== undefined));
}

/**
 * The draft's text, or null when this connection may not see it. A member's
 * draft may hold mail whose text is withheld, in its subject as well as in the
 * quote, so it is shown only while every message it came from is, and while it
 * does not read like security mail itself. A quote whose message is not known, or
 * gone, may have been encrypted. What the connection wrote and nobody changed
 * since holds only its own words.
 */
async function shownDraftText(
	ctx: QueryCtx,
	draft: Doc<'mailDrafts'>,
	clientId: Id<'mcpClients'>,
	scopes: McpScopes
): Promise<string | null> {
	const { bodyHtml, bodyText } = await openMailDraftBody(draft);
	const text = plainBody({ html: bodyHtml, text: bodyText });
	if (draft.createdByMcpClientId === clientId && draft.humanTouchedAt === undefined) return text;
	const seesSealed = scopes.has('postbox:sealed-mail');
	const sources = sourceMessageIds(draft);
	if (!seesSealed && sources.size === 0 && QUOTED_ORIGINAL.test(bodyHtml)) return null;
	for (const id of sources) {
		const source = await ctx.db.get(id);
		if (!source) {
			if (!seesSealed) return null;
			continue;
		}
		const body = plainBody(await openStoredInlineBody(ctx.db, source));
		if (withheldFor(source, body, scopes)) return null;
	}
	const isShown =
		scopes.has('postbox:security-mail') ||
		!looksLikeSecurityMail(draft.subject, `${bodyText ?? ''}\n${plainBody({ html: bodyHtml })}`);
	return isShown ? text : null;
}

function draftHead(draft: Doc<'mailDrafts'>, clientId: Id<'mcpClients'>, isShown: boolean) {
	return {
		draft_id: draft._id,
		to: draft.toAddresses,
		cc: draft.ccAddresses,
		subject: isShown ? scrubbed(draft.subject) : '',
		...(isShown ? {} : { text_withheld: 'quotes_withheld_mail' }),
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
		const drafts = [];
		for (const draft of rows) {
			const text = await shownDraftText(ctx, draft, args.clientId, picked.access.scopes);
			drafts.push(draftHead(draft, args.clientId, text !== null));
		}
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
		const text = await shownDraftText(ctx, draft, args.clientId, access.scopes);
		return {
			status: 'ok',
			payload: {
				...draftHead(draft, args.clientId, text !== null),
				version: draft.lastEditedAt,
				...(text !== null ? bodyFields(text) : { body: '' }),
				// A forward carries the files of the mail it forwards.
				attachments:
					text === null
						? []
						: draft.attachments.map((file) => ({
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
