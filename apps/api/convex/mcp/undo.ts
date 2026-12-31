/**
 * What a client changed in its owner's mail, and taking it back.
 *
 * Every write that ran keeps the state it replaced (`mcpOperations`). An undo
 * puts a message back only while it still is as the write left it: whatever
 * the member, a teammate or another device did since then wins. A partial undo
 * therefore reports how much it restored instead of failing.
 *
 * Undo asks what the member may do, not what the client may: it works after
 * the client was narrowed, paused or revoked.
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { throwNotFound } from '../_utils/errors';
import type { McpChange } from '../lib/validators/mcp';
import { moveMessagesToFolder } from '../mail/messageActions';
import { unmuteThread } from '../mail/mute';
import { PINNED_CONVERSATION_LIMIT, loadPinnedThreads, setThreadsPinned } from '../mail/pins';
import { snoozeMessages, wakeMessages } from '../mail/snooze';
import { loadMcpEligibleMailboxes } from './access';
import { mcpMutation, mcpQuery } from './_helpers';
import { currentToolName } from './currentAction';
import { writeFlags, writeLabel } from './threadChanges';

const LIST_MAX = 50;
/** Furthest back one "undo everything since" reaches. */
const UNDO_SINCE_MAX_MS = 24 * 60 * 60 * 1000;

type Session = { userId: string; activeOrganizationId: string };

async function loadOwnClient(
	ctx: QueryCtx,
	clientId: Id<'mcpClients'>,
	session: Session
): Promise<Doc<'mcpClients'>> {
	const client = await ctx.db.get(clientId);
	if (
		!client ||
		client.userId !== session.userId ||
		client.organizationId !== session.activeOrganizationId
	) {
		throwNotFound('Client');
	}
	return client;
}

// authz: self-scope — only the client's owner sees what it changed (client.userId === session.userId).
export const list = mcpQuery({
	args: { clientId: v.id('mcpClients') },
	handler: async (ctx, args, session) => {
		const client = await loadOwnClient(ctx, args.clientId, session);
		const rows = await ctx.db
			.query('mcpOperations')
			.withIndex('by_client', (q) => q.eq('clientId', client._id))
			.order('desc')
			.take(LIST_MAX);
		return rows.map((row) => ({
			_id: row._id,
			tool: currentToolName(row.tool),
			mailboxId: row.mailboxId,
			threadCount: row.threadCount,
			at: row._creationTime,
			...(row.undoneAt !== undefined
				? { undoneAt: row.undoneAt, isPartial: (row.restoredCount ?? 0) < row.changes.length }
				: {}),
		}));
	},
});

type ChangeOf<K extends McpChange['kind']> = Extract<McpChange, { kind: K }>;

function changesOf<K extends McpChange['kind']>(
	changes: readonly McpChange[],
	kind: K
): ChangeOf<K>[] {
	return changes.filter((change): change is ChangeOf<K> => change.kind === kind);
}

/** The messages of these changes that still are as the write left them. */
async function untouched<C extends { messageId: Id<'mailMessages'> }>(
	ctx: QueryCtx,
	mailboxId: Id<'mailboxes'>,
	changes: readonly C[],
	isUntouched: (message: Doc<'mailMessages'>, change: C) => boolean
): Promise<Array<{ message: Doc<'mailMessages'>; change: C }>> {
	const found = [];
	for (const change of changes) {
		const message = await ctx.db.get(change.messageId);
		if (message && message.mailboxId === mailboxId && isUntouched(message, change)) {
			found.push({ message, change });
		}
	}
	return found;
}

async function restoreFolders(ctx: MutationCtx, row: Doc<'mcpOperations'>): Promise<number> {
	const moved = await untouched(
		ctx,
		row.mailboxId,
		changesOf(row.changes, 'folder'),
		(message, change) => message.folderId === change.after
	);
	const bySource = new Map<Id<'mailFolders'>, Id<'mailMessages'>[]>();
	for (const { message, change } of moved) {
		const ids = bySource.get(change.before) ?? [];
		ids.push(message._id);
		bySource.set(change.before, ids);
	}
	// The verdict went with the move, so it comes back with it.
	const verdict = row.tool === 'report_spam' ? 'ham' : row.tool === 'not_spam' ? 'spam' : null;
	let restored = 0;
	for (const [folderId, messageIds] of bySource) {
		const folder = await ctx.db.get(folderId);
		if (!folder || folder.mailboxId !== row.mailboxId) continue;
		if (verdict) {
			for (const messageId of messageIds) await ctx.db.patch(messageId, { spamVerdict: verdict });
		}
		const result = await moveMessagesToFolder(
			ctx,
			{ messageIds, targetFolderId: folderId },
			{ isFolderRolesOnly: true, isNeedsReplyKept: true }
		);
		restored += result.moved.length;
	}
	return restored;
}

async function restoreFlags(
	ctx: MutationCtx,
	row: Doc<'mcpOperations'>,
	flag: 'seen' | 'flagged'
): Promise<number> {
	const field = flag === 'seen' ? 'flagSeen' : 'flagFlagged';
	const changes = row.changes.filter(
		(change): change is ChangeOf<'seen' | 'flagged'> => change.kind === flag
	);
	const found = await untouched(
		ctx,
		row.mailboxId,
		changes,
		(message, change) => message[field] === change.after
	);
	let restored = 0;
	for (const after of [true, false]) {
		const messages = found.filter((f) => f.change.after === after).map((f) => f.message);
		if (messages.length > 0) restored += (await writeFlags(ctx, messages, flag, !after)).length;
	}
	return restored;
}

async function restoreLabels(ctx: MutationCtx, row: Doc<'mcpOperations'>): Promise<number> {
	const found = await untouched(
		ctx,
		row.mailboxId,
		changesOf(row.changes, 'label'),
		(message, change) => message.labelIds.includes(change.labelId) === change.after
	);
	// One call sets one label one way, so the first change speaks for all.
	const first = found[0]?.change;
	if (!first || !(await ctx.db.get(first.labelId))) return 0;
	const messages = found.map((f) => f.message);
	return (await writeLabel(ctx, messages, first.labelId, !first.after, Date.now())).length;
}

async function restoreSnoozes(ctx: MutationCtx, row: Doc<'mcpOperations'>): Promise<number> {
	const now = Date.now();
	const found = await untouched(
		ctx,
		row.mailboxId,
		changesOf(row.changes, 'snooze'),
		(message, change) => (message.snoozedUntil ?? null) === change.after
	);
	const awake: Doc<'mailMessages'>[] = [];
	const asleep = new Map<number, Doc<'mailMessages'>[]>();
	for (const { message, change } of found) {
		// A snooze whose time passed meanwhile would have ended by itself.
		if (change.before === null || change.before <= now) awake.push(message);
		else asleep.set(change.before, [...(asleep.get(change.before) ?? []), message]);
	}
	await wakeMessages(
		ctx,
		awake.filter((message) => message.snoozedUntil != null),
		now
	);
	for (const [until, messages] of asleep) await snoozeMessages(ctx, messages, until, now);
	return found.length;
}

async function restoreThreads(ctx: MutationCtx, row: Doc<'mcpOperations'>): Promise<number> {
	let restored = 0;
	for (const change of row.changes) {
		if (change.kind !== 'pin' && change.kind !== 'mute') continue;
		const thread = await ctx.db.get(change.threadId);
		if (!thread || thread.mailboxId !== row.mailboxId) continue;
		if (change.kind === 'mute') {
			if ((thread.mutedAt !== undefined) !== change.after) continue;
			if (change.after) await unmuteThread(ctx, thread);
			// Only the marker: the conversation's mail stays where it is.
			else await ctx.db.patch(thread._id, { mutedAt: Date.now(), updatedAt: Date.now() });
		} else {
			if ((thread.pinnedAt !== undefined) !== change.after) continue;
			const pinned = change.after ? 0 : (await loadPinnedThreads(ctx, row.mailboxId)).length;
			if (pinned >= PINNED_CONVERSATION_LIMIT) continue;
			await setThreadsPinned(ctx, row.mailboxId, [thread], !change.after);
		}
		restored += 1;
	}
	return restored;
}

/** Put back what one write changed, as far as it still stands. */
async function undoOperation(ctx: MutationCtx, row: Doc<'mcpOperations'>): Promise<number> {
	const restoredCount =
		(await restoreFolders(ctx, row)) +
		(await restoreFlags(ctx, row, 'seen')) +
		(await restoreFlags(ctx, row, 'flagged')) +
		(await restoreLabels(ctx, row)) +
		(await restoreSnoozes(ctx, row)) +
		(await restoreThreads(ctx, row));
	await ctx.db.patch(row._id, { undoneAt: Date.now(), restoredCount });
	return restoredCount;
}

/** Can the member still open the mailbox an undo writes to? */
async function mayWrite(
	ctx: QueryCtx,
	client: Pick<Doc<'mcpClients'>, 'userId' | 'organizationId'>,
	mailboxId: Id<'mailboxes'>
): Promise<boolean> {
	const eligible = await loadMcpEligibleMailboxes(ctx, client.userId, client.organizationId);
	return eligible.some((mailbox) => mailbox._id === mailboxId);
}

// authz: self-scope — only the client's owner undoes its changes, in a mailbox they can still open.
export const undo = mcpMutation({
	args: { operationId: v.id('mcpOperations') },
	handler: async (ctx, args, session): Promise<{ restored: number; total: number }> => {
		const row = await ctx.db.get(args.operationId);
		if (!row || row.userId !== session.userId) throwNotFound('Change');
		const client = await loadOwnClient(ctx, row.clientId, session);
		if (!(await mayWrite(ctx, client, row.mailboxId))) throwNotFound('Mailbox');
		const total = row.changes.length;
		if (row.undoneAt !== undefined) return { restored: row.restoredCount ?? 0, total };
		return { restored: await undoOperation(ctx, row), total };
	},
});

/**
 * Stop a client and take back everything it changed since a time, newest
 * first. It is paused in the same transaction, or it could go on changing mail
 * while its last hour is being put back.
 */
// authz: self-scope — only the client's owner (client.userId === session.userId).
export const undoSince = mcpMutation({
	args: { clientId: v.id('mcpClients'), since: v.number() },
	handler: async (ctx, args, session): Promise<void> => {
		const client = await loadOwnClient(ctx, args.clientId, session);
		const now = Date.now();
		if (client.revokedAt === undefined && client.pausedAt === undefined) {
			await ctx.db.patch(client._id, { pausedAt: now });
		}
		await ctx.scheduler.runAfter(0, internal.mcp.undo.undoNext, {
			clientId: client._id,
			since: Math.max(args.since, now - UNDO_SINCE_MAX_MS),
		});
	},
});

/** One change per transaction, newest first; scheduled only by `undoSince`. */
export const undoNext = internalMutation({
	args: {
		clientId: v.id('mcpClients'),
		since: v.number(),
		// The last change that was looked at; absent on the first pass.
		before: v.optional(v.number()),
	},
	handler: async (ctx, args): Promise<void> => {
		const client = await ctx.db.get(args.clientId);
		if (!client) return;
		const row = await ctx.db
			.query('mcpOperations')
			.withIndex('by_client', (q) => {
				const since = q.eq('clientId', client._id).gte('_creationTime', args.since);
				return args.before === undefined ? since : since.lt('_creationTime', args.before);
			})
			.order('desc')
			.first();
		if (!row) return;
		if (row.undoneAt === undefined && (await mayWrite(ctx, client, row.mailboxId))) {
			await undoOperation(ctx, row);
		}
		await ctx.scheduler.runAfter(0, internal.mcp.undo.undoNext, {
			...args,
			before: row._creationTime,
		});
	},
});
