/**
 * Snooze a message — hide it from the inbox until a future timestamp.
 *
 * Implementation: store `snoozedUntil` and `snoozedFromFolderId` on the
 * message row, then move it to a holding "Snoozed" virtual concept. We
 * don't have a dedicated Snoozed system folder in P1's schema; instead
 * the wakeup cron returns the message to its origin folder and bumps
 * the thread `lastMessageAt` so the inbox sort floats it back to the
 * top. UI hides snoozed messages from the inbox view by filtering out
 * rows whose `snoozedUntil > Date.now()`.
 */

import { v } from 'convex/values';
import type { MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { postboxMutation } from './_helpers';
import type { Doc, Id } from '../_generated/dataModel';
import { getOrThrow, throwForbidden, throwInvalidInput } from '../_utils/errors';
import { isMessageSnoozed } from '../lib/mailSnooze';
import { createMailboxAccessGate, requireMailboxAccess, requireMessageAccess } from './permissions';
import { adjustFolderUnseen } from './folders';
import { batchGet } from '../_utils/batchLoader';
import { readLatestSnoozedUntil, syncThreadLatestSnooze } from './threadLatestSnooze';
import { inboxLastMessageAt } from './threadInboxRecency';
import { recordMessageCounters } from './messageCounters';
import { recordMailSnoozed } from './interpret/threadEvents';

export const snooze = postboxMutation({
	args: {
		messageId: v.id('mailMessages'),
		until: v.number(),
	},
	handler: async (ctx, args) => {
		const owned = await requireMessageAccess(ctx, args.messageId);
		if (!owned.ok) throwForbidden('Message not accessible');
		if (args.until <= Date.now()) {
			throwInvalidInput('Snooze time must be in the future');
		}
		const message = owned.message;
		const alreadySnoozed = isMessageSnoozed(message, Date.now());
		await ctx.db.patch(args.messageId, {
			snoozedUntil: args.until,
			snoozedFromFolderId: message.snoozedFromFolderId ?? message.folderId,
			updatedAt: Date.now(),
		});
		await recordMessageCounters(ctx, message, { ...message, snoozedUntil: args.until });
		// A snoozed message leaves the unread count (it's hidden from its folder).
		if (!message.flagSeen && !alreadySnoozed) {
			await adjustFolderUnseen(ctx, message.folderId, -1);
		}
		await syncThreadLatestSnooze(ctx, message.threadId);
		await recordMailSnoozed(ctx, [message.threadId], { userId: owned.userId, until: args.until });
	},
});

/**
 * Snooze a message until the other party replies (Boomerang "snooze until they
 * reply" parity). The message is hidden exactly like a normal snooze, but
 * `isSnoozeUntilReply` is set and `until` is the FALLBACK cap: any inbound reply
 * into the thread clears the snooze early (mail/delivery.ts → the awaited reply
 * arrived), otherwise the standard snooze sweep resurfaces it once at the cap.
 *
 * Reuses the resurface-on-no-reply idea from mail/followUps.ts, applied to
 * inbound deferral rather than sent-mail follow-ups.
 */
// authz: message → mailbox ownership via requireMessageAccess; org membership via
// authedMutation.
export const snoozeUntilReply = postboxMutation({
	args: {
		messageId: v.id('mailMessages'),
		// Fallback cap — resurface by this time even if no reply arrives.
		capUntil: v.number(),
	},
	handler: async (ctx, args) => {
		const owned = await requireMessageAccess(ctx, args.messageId);
		if (!owned.ok) throwForbidden('Message not accessible');
		if (args.capUntil <= Date.now()) {
			throwInvalidInput('Snooze cap must be in the future');
		}
		const message = owned.message;
		const alreadySnoozed = isMessageSnoozed(message, Date.now());
		await ctx.db.patch(args.messageId, {
			snoozedUntil: args.capUntil,
			snoozedFromFolderId: message.snoozedFromFolderId ?? message.folderId,
			isSnoozeUntilReply: true,
			updatedAt: Date.now(),
		});
		await recordMessageCounters(ctx, message, { ...message, snoozedUntil: args.capUntil });
		if (!message.flagSeen && !alreadySnoozed) {
			await adjustFolderUnseen(ctx, message.folderId, -1);
		}
		await syncThreadLatestSnooze(ctx, message.threadId);
		await recordMailSnoozed(ctx, [message.threadId], {
			userId: owned.userId,
			until: args.capUntil,
			isUntilReply: true,
		});
	},
});

/**
 * Clear any "snooze until they reply" watch on a thread — the awaited reply
 * landed, so resurface the deferred message(s) immediately. Mirrors
 * followUps.clearThreadFollowUp and is called beside it from the shared
 * inbound hook (deliveryPipeline/afterInsert.ts::runPostInsertInboundEffects),
 * under the same rules. Fail-soft: a thread with no such watch is a no-op.
 */
export async function clearSnoozeUntilReplyForThread(
	ctx: MutationCtx,
	threadId: Id<'mailThreads'>,
	now: number
): Promise<void> {
	// Only the thread's live watches: the same test as `isSnoozeUntilReply` plus
	// `isMessageSnoozed`, answered by the index instead of reading the thread.
	const watched = await ctx.db
		.query('mailMessages')
		.withIndex('by_thread_and_until_reply', (q) =>
			q.eq('threadId', threadId).eq('isSnoozeUntilReply', true).gt('snoozedUntil', now)
		)
		.collect(); // bounded: the owner sets these one message at a time
	let woke = false;
	for (const m of watched) {
		woke = true;
		await ctx.db.patch(m._id, {
			snoozedUntil: undefined,
			snoozedFromFolderId: undefined,
			isSnoozeUntilReply: undefined,
			updatedAt: now,
		});
		await recordMessageCounters(ctx, m, { ...m, snoozedUntil: undefined });
		// Returning to its folder re-enters the unread count (see unsnooze).
		if (!m.flagSeen) {
			await adjustFolderUnseen(ctx, m.folderId, 1);
		}
	}
	if (woke) await syncThreadLatestSnooze(ctx, threadId);
}

/**
 * The message's own half of waking it: the row and its label counters. The
 * caller settles the folder's unread count and the thread, once per batch.
 */
async function wakeMessage(
	ctx: MutationCtx,
	message: Doc<'mailMessages'>,
	now: number
): Promise<void> {
	await ctx.db.patch(message._id, {
		snoozedUntil: undefined,
		snoozedFromFolderId: undefined,
		isSnoozeUntilReply: undefined,
		updatedAt: now,
	});
	await recordMessageCounters(ctx, message, { ...message, snoozedUntil: undefined });
}

/**
 * Hide messages until `until`: rows, label counters, folders' unread counts and
 * their threads. Ctx-only: the caller has checked that it may change them.
 */
export async function snoozeMessages(
	ctx: MutationCtx,
	messages: Doc<'mailMessages'>[],
	until: number,
	now: number
): Promise<void> {
	const unseen = new Map<Id<'mailFolders'>, number>();
	for (const m of messages) {
		await ctx.db.patch(m._id, {
			snoozedUntil: until,
			snoozedFromFolderId: m.snoozedFromFolderId ?? m.folderId,
			updatedAt: now,
		});
		await recordMessageCounters(ctx, m, { ...m, snoozedUntil: until });
		if (!m.flagSeen && !isMessageSnoozed(m, now)) {
			unseen.set(m.folderId, (unseen.get(m.folderId) ?? 0) - 1);
		}
	}
	await settleSnooze(ctx, messages, unseen);
}

/** The inverse of {@link snoozeMessages}, for rows that are snoozed. */
export async function wakeMessages(
	ctx: MutationCtx,
	messages: Doc<'mailMessages'>[],
	now: number
): Promise<void> {
	const unseen = new Map<Id<'mailFolders'>, number>();
	for (const m of messages) {
		await wakeMessage(ctx, m, now);
		if (!m.flagSeen) unseen.set(m.folderId, (unseen.get(m.folderId) ?? 0) + 1);
	}
	await settleSnooze(ctx, messages, unseen);
}

/** One write per folder and thread for a batch of snoozes or wake-ups. */
async function settleSnooze(
	ctx: MutationCtx,
	messages: Doc<'mailMessages'>[],
	unseen: Map<Id<'mailFolders'>, number>
): Promise<void> {
	for (const [folderId, delta] of unseen) await adjustFolderUnseen(ctx, folderId, delta);
	for (const threadId of new Set(messages.map((m) => m.threadId))) {
		await syncThreadLatestSnooze(ctx, threadId);
	}
}

/**
 * Snooze a whole CONVERSATION (idea 18) — the scope the `h` shortcut and the
 * snooze dialog now default to.
 *
 * Message-level snooze is still the primitive: this patches every INBOX-folder
 * message of the thread with the same wake timestamp, so the thread leaves the
 * inbox as one unit and the existing hide-from-folder filter, unread accounting
 * and Snoozed view all work unchanged. Only inbox mail is touched — a sent copy
 * or an already-archived sibling was never in the inbox and has nothing to
 * defer.
 *
 * Because every message shares one `until`, the sweep finds them all in the
 * same pass; `internalSweep` additionally finishes any thread it starts, so a
 * page boundary can never resurface half a conversation.
 */
// authz: thread → mailbox access via requireMailboxAccess; org membership via
// authedMutation.
export const snoozeThread = postboxMutation({
	args: { threadId: v.id('mailThreads'), until: v.number() },
	handler: async (ctx, args): Promise<{ ok: true; snoozed: number }> => {
		const thread = await getOrThrow(ctx, args.threadId, 'Thread');
		const owned = await requireMailboxAccess(ctx, thread.mailboxId);
		if (!owned.ok) throwForbidden('Thread not accessible');
		if (args.until <= Date.now()) {
			throwInvalidInput('Snooze time must be in the future');
		}
		const now = Date.now();
		const messages = await ctx.db
			.query('mailMessages')
			.withIndex('by_thread', (q) => q.eq('threadId', args.threadId))
			.collect(); // bounded: one thread's messages
		const folders = await batchGet(
			ctx,
			messages.map((m) => m.folderId)
		);
		const deferred = messages.filter(
			(m) => isMessageSnoozed(m, now) || folders.get(m.folderId)?.role === 'inbox'
		);
		await snoozeMessages(ctx, deferred, args.until, now);
		const snoozed = deferred.length;
		// Deferring the conversation supersedes any "you came back from snooze"
		// marker still on it from a previous round trip.
		if (thread.snoozeReturnedAt !== undefined) {
			await ctx.db.patch(args.threadId, { snoozeReturnedAt: undefined, updatedAt: now });
		}
		if (snoozed > 0) {
			await recordMailSnoozed(ctx, [args.threadId], { userId: owned.userId, until: args.until });
		}
		return { ok: true, snoozed };
	},
});

/**
 * Dismiss the transient "back from snooze" marker (idea 19). Called the first
 * time the resurfaced thread is opened, so the chip is a one-shot recognition
 * cue rather than sticky state. Fail-soft: a thread without the marker is a
 * no-op, and the mutation is safe to fire on every open.
 */
// authz: thread → mailbox access via requireMailboxAccess; org membership via
// authedMutation.
export const clearSnoozeReturned = postboxMutation({
	args: { threadId: v.id('mailThreads') },
	handler: async (ctx, args) => {
		const thread = await getOrThrow(ctx, args.threadId, 'Thread');
		const owned = await requireMailboxAccess(ctx, thread.mailboxId);
		if (!owned.ok) throwForbidden('Thread not accessible');
		if (thread.snoozeReturnedAt === undefined) return;
		await ctx.db.patch(args.threadId, { snoozeReturnedAt: undefined, updatedAt: Date.now() });
	},
});

/**
 * Per-call ceiling on a batch snooze write, matching
 * `mailbox/selection.BULK_SELECTION_CAP` so a "select all matching" answer is
 * always one this mutation can apply in a single transaction.
 */
const SNOOZE_BATCH_CAP = 500;

/**
 * Defer MANY messages to the same wake time in one transaction — the write
 * behind the thread list's bulk Snooze, which previously called `snooze` once
 * per selected row (N round trips, and a failure halfway through left half the
 * selection deferred with no way to name what happened).
 *
 * Per-message access check, unreachable ids skipped: a client-supplied
 * selection may carry a stale or foreign id, and one of those must not sink the
 * batch. `snoozed` counts the rows that actually moved.
 */
// authz: each message → its mailbox, via createMailboxAccessGate; org
// membership via authedMutation.
export const snoozeMany = postboxMutation({
	args: {
		messageIds: v.array(v.id('mailMessages')),
		until: v.number(),
	},
	handler: async (ctx, args, session): Promise<{ snoozed: number }> => {
		if (args.messageIds.length > SNOOZE_BATCH_CAP) {
			throwInvalidInput(`At most ${SNOOZE_BATCH_CAP} messages per batch`);
		}
		const now = Date.now();
		// One shared clock for the whole batch: the guard and every write must
		// agree, or a long transaction could reject its own tail.
		if (args.until <= now) throwInvalidInput('Snooze time must be in the future');

		const messages: Doc<'mailMessages'>[] = [];
		const access = createMailboxAccessGate(ctx, session);
		let userId: string | undefined;
		for (const messageId of new Set(args.messageIds)) {
			const message = await ctx.db.get(messageId);
			if (!message) continue;
			const owned = await access(message.mailboxId);
			if (!owned.ok) continue;
			messages.push(message);
			userId = owned.userId;
		}
		await snoozeMessages(ctx, messages, args.until, now);
		if (userId) {
			const threadIds = messages.map((message) => message.threadId);
			await recordMailSnoozed(ctx, threadIds, { userId, until: args.until });
		}
		return { snoozed: messages.length };
	},
});

/**
 * Wake MANY snoozed messages at once — the inverse of {@link snoozeMany}, and
 * the only manual un-snooze verb: the single-message `unsnooze` it replaced
 * had exactly one caller, the bulk bar's per-row loop.
 */
// authz: each message → its mailbox, via createMailboxAccessGate; org
// membership via authedMutation.
export const unsnoozeMany = postboxMutation({
	args: { messageIds: v.array(v.id('mailMessages')) },
	handler: async (ctx, args, session): Promise<{ woken: number }> => {
		if (args.messageIds.length > SNOOZE_BATCH_CAP) {
			throwInvalidInput(`At most ${SNOOZE_BATCH_CAP} messages per batch`);
		}
		const now = Date.now();
		const messages: Doc<'mailMessages'>[] = [];
		const access = createMailboxAccessGate(ctx, session);
		for (const messageId of new Set(args.messageIds)) {
			const message = await ctx.db.get(messageId);
			if (!message || !(await access(message.mailboxId)).ok) continue;
			if (message.snoozedUntil != null) messages.push(message);
		}
		await wakeMessages(ctx, messages, now);
		return { woken: messages.length };
	},
});

// ── Internal cron sweep ────────────────────────────────────────────

/**
 * Cron entry: pulls due-snoozed message ids and wakes them.
 *
 * Thread-atomic (idea 18): every thread the page touches is FINISHED before the
 * sweep returns — any sibling message of that thread which is also due but fell
 * past the `take()` boundary is woken in the same transaction. A conversation
 * therefore resurfaces as one row, never as a trickle across sweep ticks.
 *
 * Each woken thread is stamped `snoozeReturnedAt` (idea 19, ported from the
 * Team Inbox's `inboxThreads.snoozeReturnedAt`) so the list row and the reader
 * header can say "back from snooze" until the thread is next opened.
 */
export const internalSweep = internalMutation({
	args: {},
	handler: async (ctx) => {
		const now = Date.now();
		// `snoozedUntil` is optional, and on a single-field index Convex sorts
		// rows whose value is `undefined` BEFORE every number — so a bare
		// `lte('snoozedUntil', now)` would fill the page with never-snoozed rows
		// and wake nothing. Lower-bound the range with `gt(0)` to exclude them
		// (snooze() rejects any `until <= now`, so a real value is never <= 0).
		const dueRows = await ctx.db
			.query('mailMessages')
			.withIndex('by_snoozed_until', (q) => q.gt('snoozedUntil', 0).lte('snoozedUntil', now))
			.take(100);
		const due = dueRows.filter((m) => m.snoozedUntil != null);
		const touchedThreads = new Set<Id<'mailThreads'>>();
		const wokenIds = new Set<Id<'mailMessages'>>();
		const unseen = new Map<Id<'mailFolders'>, number>();
		const wake = async (m: Doc<'mailMessages'>) => {
			await wakeMessage(ctx, m, now);
			// Returning to its folder re-enters the unread count. The decrement
			// happened when `snoozedUntil` was SET, and nothing re-adds it when the
			// wake time merely passes, so every row with the column set is out of it.
			if (!m.flagSeen) unseen.set(m.folderId, (unseen.get(m.folderId) ?? 0) + 1);
			wokenIds.add(m._id);
			touchedThreads.add(m.threadId);
		};
		for (const m of due) await wake(m);
		// Finish every thread the page started: a thread-level snooze writes one
		// `until` across all its inbox messages, and a take() boundary in the
		// middle of that set would otherwise resurface the conversation in pieces.
		for (const tid of touchedThreads) {
			const siblings = await ctx.db
				.query('mailMessages')
				.withIndex('by_thread', (q) => q.eq('threadId', tid))
				.collect(); // bounded: one thread's messages
			for (const m of siblings) {
				if (wokenIds.has(m._id)) continue;
				if (m.snoozedUntil == null || m.snoozedUntil > now) continue;
				await wake(m);
			}
		}
		for (const [folderId, delta] of unseen) await adjustFolderUnseen(ctx, folderId, delta);
		for (const tid of touchedThreads) {
			const t = await ctx.db.get(tid);
			if (!t) continue;
			await ctx.db.patch(tid, {
				latestSnoozedUntil: await readLatestSnoozedUntil(ctx, t),
				lastMessageAt: now,
				inboxLastMessageAt: inboxLastMessageAt({ folderRoles: t.folderRoles, lastMessageAt: now }),
				// Transient recognition cue; the reader clears it on open.
				snoozeReturnedAt: now,
				updatedAt: now,
			});
		}
		return { woken: wokenIds.size };
	},
});
