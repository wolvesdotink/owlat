/**
 * The read tools behind the Postbox MCP server, one internal query per tool.
 *
 * Each one resolves the client's reach through `resolveMcpAccess` first and
 * reads only inside it; ids arrive as plain strings from the wire and are
 * normalized here, so a malformed or foreign id is a refusal, not a throw. No
 * tool writes: reading a thread does not mark it read.
 *
 * Mail text leaves through `mcp/mailText.ts`, which withholds what the
 * connection may not see and filters the rest, and `mcp/protocol.ts` fences the
 * whole result as untrusted data.
 */

import { v } from 'convex/values';
import { internalQuery, type QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { parseSearchQuery } from '@owlat/shared/mailSearch';
import { scrubForInjection } from '../assistant/prompt';
import { openStoredInlineBody } from '../lib/messageBodyStore';
import { normalizeClause } from '../mail/mailbox/searchClause';
import { searchMailbox, searchMailboxes } from '../mail/mailbox/search';
import { SEARCH_LIMIT_MAX } from './readTools';
import { accessRefusal, resolveMcpAccess, writeModesIn, type McpReach } from './access';
import {
	bodyFields,
	isSealedMail,
	plainBody,
	scrubbed,
	shownSubject,
	withheldFor,
} from './mailText';
import type { McpScopes } from './permissions';
import type { McpActivityOutcome } from '../lib/validators/mcp';

/** A stored body larger than this stays out of the action that would load it. */
const STORED_BODY_MAX_BYTES = 4 * 1024 * 1024;

type Audit = { mailboxId?: Id<'mailboxes'>; threadId?: Id<'mailThreads'>; resultCount?: number };

/** A body still to load, and what decides whether the client may see it. */
export type StoredBody = {
	index: number;
	subject: string;
	textBodyStorageId?: Id<'_storage'>;
	htmlBodyStorageId?: Id<'_storage'>;
	isSecurityShown: boolean;
};

export type ToolOutcome =
	| {
			status: 'ok';
			payload: Record<string, unknown>;
			audit: Audit;
			// A write's answer is logged as the step it reached, not as `ok`.
			logAs?: McpActivityOutcome;
			// Owlat's own words about an action, not mail: sent without the untrusted fence.
			isAction?: true;
			// Bodies kept in file storage, which a query cannot read: the HTTP action
			// fills them into `payload.messages` (`mcp/storedBodies.ts`).
			storedBodies?: StoredBody[];
	  }
	| { status: 'denied' | 'invalid'; message: string; audit: Audit };

export const UNKNOWN_MAILBOX = 'No mailbox with that id is available to this connection.';

export function denied(message: string, audit: Audit = {}): ToolOutcome {
	return { status: 'denied', message, audit };
}

export function iso(ms: number): string {
	return new Date(ms).toISOString();
}

export function person(address: string, name: string | undefined) {
	return name ? { name: scrubForInjection(name), address } : { address };
}

/** The client's mailbox with this wire id, or null when it is not one of them. */
export async function pickMailbox(
	ctx: QueryCtx,
	clientId: Id<'mcpClients'>,
	rawMailboxId: string
): Promise<
	{ ok: true; mailbox: Doc<'mailboxes'>; access: McpReach } | { ok: false; outcome: ToolOutcome }
> {
	const access = await resolveMcpAccess(ctx, clientId);
	if (!access.ok) return { ok: false, outcome: denied(accessRefusal(access.reason)) };
	const mailboxId = ctx.db.normalizeId('mailboxes', rawMailboxId);
	const mailbox = mailboxId ? access.mailboxes.find((m) => m._id === mailboxId) : undefined;
	if (!mailbox) return { ok: false, outcome: denied(UNKNOWN_MAILBOX) };
	return { ok: true, mailbox, access };
}

export const listMailboxes = internalQuery({
	args: { clientId: v.id('mcpClients') },
	handler: async (ctx, args): Promise<ToolOutcome> => {
		const access = await resolveMcpAccess(ctx, args.clientId);
		if (!access.ok) return denied(accessRefusal(access.reason));
		const mailboxes = [];
		for (const mailbox of access.mailboxes) {
			const modeOf = await writeModesIn(ctx, access, mailbox);
			mailboxes.push({
				mailbox_id: mailbox._id,
				address: mailbox.address,
				name: mailbox.displayName?.trim() || mailbox.address,
				kind: mailbox.scope === 'shared' ? 'team_inbox' : 'personal',
				may: {
					organize: modeOf('postbox:organize'),
					trash: modeOf('postbox:trash'),
					draft: modeOf('postbox:draft'),
					send: modeOf('postbox:send'),
				},
			});
		}
		return { status: 'ok', payload: { mailboxes }, audit: { resultCount: mailboxes.length } };
	},
});

export const listFolders = internalQuery({
	args: { clientId: v.id('mcpClients'), mailboxId: v.string() },
	handler: async (ctx, args): Promise<ToolOutcome> => {
		const picked = await pickMailbox(ctx, args.clientId, args.mailboxId);
		if (!picked.ok) return picked.outcome;
		const rows = await ctx.db
			.query('mailFolders')
			.withIndex('by_mailbox', (q) => q.eq('mailboxId', picked.mailbox._id))
			.collect(); // bounded: one mailbox's folders
		const folders = rows.map((folder) => ({
			folder_id: folder._id,
			name: scrubForInjection(folder.name),
			...(folder.role ? { role: folder.role } : {}),
			total: folder.totalCount,
			unread: folder.unseenCount,
		}));
		return {
			status: 'ok',
			payload: { mailbox_id: picked.mailbox._id, folders },
			audit: { mailboxId: picked.mailbox._id, resultCount: folders.length },
		};
	},
});

export const listLabels = internalQuery({
	args: { clientId: v.id('mcpClients'), mailboxId: v.string() },
	handler: async (ctx, args): Promise<ToolOutcome> => {
		const picked = await pickMailbox(ctx, args.clientId, args.mailboxId);
		if (!picked.ok) return picked.outcome;
		const rows = await ctx.db
			.query('mailLabels')
			.withIndex('by_mailbox', (q) => q.eq('mailboxId', picked.mailbox._id))
			.collect(); // bounded: one mailbox's labels
		const labels = rows.map((label) => ({
			label_id: label._id,
			name: scrubForInjection(label.name),
			...(label.parentId ? { parent_id: label.parentId } : {}),
		}));
		return {
			status: 'ok',
			payload: { mailbox_id: picked.mailbox._id, labels },
			audit: { mailboxId: picked.mailbox._id, resultCount: labels.length },
		};
	},
});

/** A message as the lists show it, with the text the connection may see. */
async function searchHit(ctx: QueryCtx, message: Doc<'mailMessages'>, scopes: McpScopes) {
	const body = plainBody(await openStoredInlineBody(ctx.db, message));
	const withheld = withheldFor(message, body, scopes);
	return {
		withheld,
		hit: {
			message_id: message._id,
			thread_id: message.threadId,
			mailbox_id: message.mailboxId,
			folder_id: message.folderId,
			from: person(message.fromAddress, message.fromName),
			to: message.toAddresses,
			subject: shownSubject(message.subject, withheld),
			...(withheld ? { text_withheld: withheld } : { snippet: scrubbed(message.snippet) }),
			received_at: iso(message.receivedAt),
			unread: !message.flagSeen,
			flagged: message.flagFlagged,
			label_ids: message.labelIds,
			has_attachments: message.attachments.length > 0,
		},
	};
}

/**
 * Does the search compare text of the mail itself, or the names of its files? Then a hit on a withheld
 * message would confirm a guess about them, code by code, so it is left out.
 */
function searchesText(clause: ReturnType<typeof normalizeClause>): boolean {
	const { text, phrases, subject, filename, not } = clause;
	return Boolean(
		text ||
		phrases?.length ||
		subject ||
		filename ||
		not?.text?.length ||
		not?.subject?.length ||
		not?.filename?.length
	);
}

export const searchMail = internalQuery({
	args: {
		clientId: v.id('mcpClients'),
		query: v.string(),
		mailboxId: v.optional(v.string()),
		limit: v.number(),
		cursor: v.optional(v.string()),
	},
	handler: async (ctx, args): Promise<ToolOutcome> => {
		const access = await resolveMcpAccess(ctx, args.clientId);
		if (!access.ok) return denied(accessRefusal(access.reason));
		let targets = access.mailboxes.map((mailbox) => mailbox._id);
		if (args.mailboxId !== undefined) {
			const wanted = ctx.db.normalizeId('mailboxes', args.mailboxId);
			targets = targets.filter((id) => id === wanted);
			if (targets.length === 0) return denied(UNKNOWN_MAILBOX);
		}
		const { or, ...primary } = parseSearchQuery(args.query);
		const clauses = [primary, ...(or ?? [])].map(normalizeClause);
		// One mailbox pages natively, so free text reaches every match. Across
		// several, free text gives one page per mailbox, as in the web app.
		// A text search reads full pages whatever the limit: with a page of one, an
		// empty page that has a next one would tell that a withheld message matched.
		const isTextSearch = clauses.some(searchesText);
		const limit = isTextSearch ? SEARCH_LIMIT_MAX : args.limit;
		const page =
			targets.length === 1
				? await searchMailbox(ctx, targets[0]!, clauses, limit, args.cursor)
				: await searchMailboxes(ctx, targets, clauses, limit, args.cursor);
		const results = [];
		for (const message of page.messages) {
			const { hit, withheld } = await searchHit(ctx, message, access.scopes);
			if (!(isTextSearch && withheld)) results.push(hit);
		}
		return {
			status: 'ok',
			payload: { results, next_cursor: page.nextCursor },
			audit: {
				...(targets.length === 1 ? { mailboxId: targets[0] } : {}),
				resultCount: results.length,
			},
		};
	},
});

async function isStoredBodyLoadable(ctx: QueryCtx, message: Doc<'mailMessages'>): Promise<boolean> {
	const storageId = message.textBodyStorageId ?? message.htmlBodyStorageId;
	const file = storageId ? await ctx.db.system.get(storageId) : null;
	return file !== null && file.size <= STORED_BODY_MAX_BYTES;
}

/**
 * One message of a conversation. A body kept in file storage comes back as the
 * snippet, with `stored` naming what the HTTP action still has to load.
 */
async function threadMessage(
	ctx: QueryCtx,
	message: Doc<'mailMessages'>,
	scopes: McpScopes
): Promise<{ shown: Record<string, unknown>; stored?: Omit<StoredBody, 'index'> }> {
	const plain = plainBody(await openStoredInlineBody(ctx.db, message));
	const withheld = withheldFor(message, plain, scopes);
	const isStoredElsewhere = !plain && message.snippet !== '';
	const shown = {
		message_id: message._id,
		folder_id: message.folderId,
		from: person(message.fromAddress, message.fromName),
		to: message.toAddresses,
		cc: message.ccAddresses,
		date: iso(message.receivedAt),
		subject: shownSubject(message.subject, withheld),
		unread: !message.flagSeen,
		...(withheld
			? { body: '', text_withheld: withheld }
			: isStoredElsewhere
				? { body: scrubbed(message.snippet), body_is_snippet_only: true }
				: bodyFields(plain)),
		...(message.flagDraft ? { draft: true } : {}),
		attachments:
			isSealedMail(message) && withheld
				? []
				: message.attachments.map((attachment) => ({
						filename: scrubForInjection(attachment.filename),
						size: attachment.size,
					})),
	};
	if (withheld || !isStoredElsewhere || !(await isStoredBodyLoadable(ctx, message))) {
		return { shown };
	}
	return {
		shown,
		stored: {
			subject: message.subject,
			...(message.textBodyStorageId ? { textBodyStorageId: message.textBodyStorageId } : {}),
			...(message.htmlBodyStorageId ? { htmlBodyStorageId: message.htmlBodyStorageId } : {}),
			isSecurityShown: scopes.has('postbox:security-mail') || message.outbound !== undefined,
		},
	};
}

/**
 * Up to `limit` messages of a thread, newest first, all of them older than
 * `before` when it is given. The index orders by `receivedAt`, then by
 * `_creationTime`, so a message with the same `receivedAt` as `before` is
 * older only when it was created first: the page boundary between two such
 * messages skips neither.
 */
async function threadMessagesBefore(
	ctx: QueryCtx,
	threadId: Id<'mailThreads'>,
	before: Doc<'mailMessages'> | null,
	limit: number
): Promise<Array<Doc<'mailMessages'>>> {
	if (!before) {
		return ctx.db
			.query('mailMessages')
			.withIndex('by_thread_and_received', (q) => q.eq('threadId', threadId))
			.order('desc')
			.take(limit);
	}
	const sameTime = await ctx.db
		.query('mailMessages')
		.withIndex('by_thread_and_received', (q) =>
			q
				.eq('threadId', threadId)
				.eq('receivedAt', before.receivedAt)
				.lt('_creationTime', before._creationTime)
		)
		.order('desc')
		.take(limit);
	if (sameTime.length >= limit) return sameTime;
	const earlier = await ctx.db
		.query('mailMessages')
		.withIndex('by_thread_and_received', (q) =>
			q.eq('threadId', threadId).lt('receivedAt', before.receivedAt)
		)
		.order('desc')
		.take(limit - sameTime.length);
	return [...sameTime, ...earlier];
}

export const readThread = internalQuery({
	args: {
		clientId: v.id('mcpClients'),
		messageId: v.string(),
		maxMessages: v.number(),
		beforeMessageId: v.optional(v.string()),
	},
	handler: async (ctx, args): Promise<ToolOutcome> => {
		const access = await resolveMcpAccess(ctx, args.clientId);
		if (!access.ok) return denied(accessRefusal(access.reason));
		const seedId = ctx.db.normalizeId('mailMessages', args.messageId);
		const seed = seedId ? await ctx.db.get(seedId) : null;
		// A message outside the client's mailboxes reads exactly like a missing
		// one, so the answer does not confirm that an id exists elsewhere.
		if (!seed || !access.mailboxes.some((mailbox) => mailbox._id === seed.mailboxId)) {
			return denied('No message with that id is available to this connection.');
		}
		let before: Doc<'mailMessages'> | null = null;
		if (args.beforeMessageId !== undefined) {
			const beforeId = ctx.db.normalizeId('mailMessages', args.beforeMessageId);
			before = beforeId ? await ctx.db.get(beforeId) : null;
			// Only a message this read could have returned: the seed's thread in
			// the seed's mailbox, which the check above already allowed. Any other
			// id, a teammate's message in the same thread included, gets the
			// answer an unknown id gets.
			if (!before || before.threadId !== seed.threadId || before.mailboxId !== seed.mailboxId) {
				return denied('No message with that before_message_id is in this conversation.');
			}
		}
		const newest = await threadMessagesBefore(ctx, seed.threadId, before, args.maxMessages + 1);
		const hasOlder = newest.length > args.maxMessages;
		const inMailbox = newest
			.slice(0, args.maxMessages)
			.filter((message) => message.mailboxId === seed.mailboxId)
			.reverse();
		const messages = [];
		const storedBodies: StoredBody[] = [];
		for (const message of inMailbox) {
			const { shown, stored } = await threadMessage(ctx, message, access.scopes);
			if (stored) storedBodies.push({ index: messages.length, ...stored });
			messages.push(shown);
		}
		return {
			status: 'ok',
			payload: {
				thread_id: seed.threadId,
				mailbox_id: seed.mailboxId,
				messages,
				has_older_messages: hasOlder,
			},
			audit: { mailboxId: seed.mailboxId, threadId: seed.threadId, resultCount: messages.length },
			...(storedBodies.length > 0 ? { storedBodies } : {}),
		};
	},
});
