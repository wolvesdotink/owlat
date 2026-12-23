/**
 * Per-mailbox reads behind the Workbench and the Conversations sidebar.
 *
 * Both are soft-auth `publicQuery` reads that return `null` for a mailbox the
 * caller cannot open, exactly like the Postbox list reads they sit next to
 * (`mail/mailbox/queries.ts`). Each Workbench shows one mailbox, so the web
 * subscribes to one digest at a time; the sidebar reads one per inbox.
 *
 *   - `digest`: what happened in one mailbox since the viewer's watermark for
 *     that Workbench (read here from `todayStates`, never passed in) —
 *     a new-mail count, threads the viewer already knew that moved ("What
 *     changed"), new conversations sorted into important and routine
 *     (`triage.ts`), and the mail filed away (newsletters, notifications…)
 *     as counts plus the first few senders. Threads that need a reply are
 *     left to the Answer queue.
 *   - `sidebarThreads`: the latest inbox conversations with one status each,
 *     plus the most urgent status among the ones that did not fit.
 */

import { v } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { publicQuery } from '../lib/authedFunctions';
import { isMessageSnoozed } from '../lib/mailSnooze';
import { isThreadMuted } from '../lib/mailMute';
import { requireMailboxAccess } from '../mail/permissions';
import { loadThreadVisit, visitDelta } from '../mail/threadVisits';
import { classifyMailCategory } from '../mail/category';
import { isFromMailboxOwner } from '../mail/needsReplyHeuristic';
import { loadSenderContact, senderEvidenceOf } from '../mail/senderEvidence';
import { loadState, resolveWatermark } from './state';
import { countFolderArrivalsSince } from '../mail/messageCounters';
import { modeOfMailbox, openBriefTop } from '../mail/interpret/briefTop';
import { appLocaleOf } from '@owlat/shared/appLocales';
import { type ImportantReason, isFiledBucket, triageThread } from './triage';
import {
	FILED_CATEGORIES,
	type FiledCategory,
	type ThreadStatus,
	deriveThreadStatus,
	mostUrgentStatus,
} from '@owlat/shared/threadStatus';

/** Newest threads scanned for the digest (bounded; a Workbench is about recent mail). */
const DIGEST_THREAD_SCAN = 150;
/** New-mail counts stop here and render as "150+". */
const NEW_MAIL_COUNT_CAP = 150;
const CHANGED_LIMIT = 10;
const ARRIVED_LIMIT = 20;
/** Source messages linked per changed thread. */
const SOURCE_LIMIT = 5;
const SIDEBAR_MAX = 10;
/** Senders named per filed category ("The Verge, Stratechery and 4 more"). */
const FILED_SENDER_LIMIT = 3;
/** Needs-reply threads scanned to find urgency hidden behind "Show more". */
const HIDDEN_NEEDS_SCAN = 25;

interface SourceMessage {
	messageId: Id<'mailMessages'>;
	fromName: string | null;
	fromAddress: string;
	subject: string;
	snippet: string;
	receivedAt: number;
}

function toSource(message: Doc<'mailMessages'>): SourceMessage {
	return {
		messageId: message._id,
		fromName: message.fromName ?? null,
		fromAddress: message.fromAddress,
		subject: message.subject,
		snippet: message.snippet,
		receivedAt: message.receivedAt,
	};
}

/** "The Verge", else the sender's domain ("substack.com"), else the address. */
/**
 * The thread brief's "Latest update" line in the reader's language, or null.
 * Personal mailboxes only: a shared one never shows a latest line.
 */
async function latestLineOf(
	thread: Doc<'mailThreads'>,
	mailbox: Doc<'mailboxes'>,
	locale: string
): Promise<string | null> {
	const top = await openBriefTop(thread, modeOfMailbox(mailbox));
	return top?.latest?.[appLocaleOf(locale)] ?? null;
}

function senderLabel(message: Doc<'mailMessages'>): string {
	const name = message.fromName?.trim();
	if (name) return name;
	return message.fromAddress.split('@')[1] || message.fromAddress;
}

/**
 * The stored category, or — for a thread the classifier has not reached yet —
 * the same deterministic heuristic ingest runs on the latest message.
 */
async function categoryOf(
	ctx: QueryCtx,
	thread: Doc<'mailThreads'>,
	latest: Doc<'mailMessages'>
): Promise<{ stored: { label: string; source: string } | null; heuristic: string | null }> {
	if (thread.category) return { stored: thread.category, heuristic: null };
	// A reply from the mailbox itself says nothing about what kind of mail this is.
	if (latest.outbound !== undefined) return { stored: null, heuristic: null };
	const contact = await loadSenderContact(ctx, thread.mailboxId, latest.fromAddress.toLowerCase());
	return {
		stored: null,
		heuristic: classifyMailCategory({
			fromAddress: latest.fromAddress,
			subject: latest.subject,
			hasListUnsubscribe: latest.unsubscribe !== undefined,
			isKnownCorrespondent: senderEvidenceOf(contact).isInAddressBook,
		}),
	};
}

/**
 * The mailbox has had the last word: the newest message went out from it, or
 * a teammate answered from their personal address (which only stamps
 * `latestReply` on the team thread). Either way nothing is waiting here.
 */
function isAnswered(
	thread: Doc<'mailThreads'>,
	latest: Doc<'mailMessages'>,
	mailboxAddress: string
): boolean {
	if (thread.latestReply && thread.latestReply.at >= latest.receivedAt) return true;
	return isFromMailboxOwner(latest, mailboxAddress);
}

/** Inbound messages of a thread newer than `after`, newest first. */
async function messagesAfter(
	ctx: QueryCtx,
	threadId: Id<'mailThreads'>,
	after: number
): Promise<Doc<'mailMessages'>[]> {
	const rows = await ctx.db
		.query('mailMessages')
		.withIndex('by_thread', (q) => q.eq('threadId', threadId))
		.order('desc')
		.take(20); // bounded: the tail of one thread
	return rows.filter((m) => m.receivedAt > after && !m.flagDraft).slice(0, SOURCE_LIMIT);
}

const ZERO_NEW_MAIL = { count: 0, isCapped: false };

/**
 * Inbox messages received after `since`, up to {@link NEW_MAIL_COUNT_CAP}. The
 * inbox's hourly arrivals counter (plan 3.1, `mail/messageCounters.ts`) answers
 * from bucket rows plus one partial hour; until it is backfilled, the old
 * bounded scan of the messages themselves.
 */
async function countNewMail(
	ctx: QueryCtx,
	inboxId: Id<'mailFolders'>,
	since: number
): Promise<{ count: number; isCapped: boolean }> {
	const counted = await countFolderArrivalsSince(ctx.db, inboxId, since, NEW_MAIL_COUNT_CAP);
	if (counted) return counted;
	const rows = await ctx.db
		.query('mailMessages')
		.withIndex('by_folder_and_received', (q) => q.eq('folderId', inboxId).gt('receivedAt', since))
		.take(NEW_MAIL_COUNT_CAP + 1);
	return {
		count: Math.min(rows.length, NEW_MAIL_COUNT_CAP),
		isCapped: rows.length > NEW_MAIL_COUNT_CAP,
	};
}

/**
 * The digest counts from the caller's own watermark for this mailbox's
 * Workbench, read from `todayStates` like `state.get` does, so it can load in
 * parallel with the watermark instead of after it and re-runs by itself when
 * the watermark moves. `since` is still accepted from clients of the previous
 * release and ignored; drop it after one release.
 */
// public: soft-auth — returns null for anonymous/non-members; mailbox access is enforced in-handler
export const digest = publicQuery({
	args: {
		mailboxId: v.id('mailboxes'),
		since: v.optional(v.number()),
		locale: v.optional(v.string()),
	},
	handler: async (ctx, args) => {
		const locale = args.locale ?? 'en';
		const access = await requireMailboxAccess(ctx, args.mailboxId);
		if (!access.ok) return null;
		const { userId, mailbox } = access;
		const now = Date.now();
		// `requireMailboxAccess` already pinned the mailbox to the active organization.
		const state = await loadState(ctx, userId, mailbox.organizationId);
		const since = resolveWatermark(state, args.mailboxId, now).seenAt;

		const inbox = await ctx.db
			.query('mailFolders')
			.withIndex('by_mailbox_and_role', (q) =>
				q.eq('mailboxId', args.mailboxId).eq('role', 'inbox')
			)
			.first();
		const newMail = inbox ? await countNewMail(ctx, inbox._id, since) : ZERO_NEW_MAIL;

		const threads = await ctx.db
			.query('mailThreads')
			.withIndex('by_mailbox_and_last_message', (q) =>
				q.eq('mailboxId', args.mailboxId).gt('lastMessageAt', since)
			)
			.order('desc')
			.take(DIGEST_THREAD_SCAN);

		const changed = [];
		const arrived = [];
		let arrivedTotal = 0;
		const filed: Record<FiledCategory, number> = Object.fromEntries(
			FILED_CATEGORIES.map((c) => [c, 0])
		) as Record<FiledCategory, number>;
		const filedSenders: Record<FiledCategory, string[]> = Object.fromEntries(
			FILED_CATEGORIES.map((c) => [c, []])
		) as unknown as Record<FiledCategory, string[]>;

		for (const thread of threads) {
			if (thread.isSelfDeliveredBrief || isThreadMuted(thread)) continue;
			// Needs a reply ⇒ it belongs to the Answer queue, not the digest.
			if (thread.needsReply || thread.followUp?.dueAt !== undefined) continue;
			if (!thread.latestMessageId) continue;
			const latest = await ctx.db.get(thread.latestMessageId);
			if (!latest || latest.flagDraft || isMessageSnoozed(latest, now)) continue;
			// The viewer's own send is not news to them.
			if (latest.sentByUserId === userId) continue;
			const answered = isAnswered(thread, latest, mailbox.address);
			if (answered && thread.latestReply?.byUserId === userId) continue;

			const visit = await loadThreadVisit(ctx, userId, thread._id);
			if (visit && visit.visitedAt >= thread.lastMessageAt) continue; // already seen

			const { stored, heuristic } = await categoryOf(ctx, thread, latest);
			const triage = triageThread({
				category: stored,
				heuristic,
				subject: latest.subject,
				fromAddress: latest.fromAddress,
			});
			// Newsletters, notifications and the like are counted, never listed —
			// not even when the viewer once opened an earlier issue of the thread.
			if (isFiledBucket(triage.bucket)) {
				// The spam count includes what the classifier already moved to Spam.
				const roles = thread.folderRoles;
				if (!roles.includes('inbox') && !roles.includes('spam')) continue;
				filed[triage.bucket] += 1;
				const senders = filedSenders[triage.bucket];
				const name = senderLabel(latest);
				if (senders.length < FILED_SENDER_LIMIT && !senders.includes(name)) senders.push(name);
				continue;
			}

			const participated =
				thread.latestReply?.byUserId === userId && thread.latestReply.at <= since;

			if (visit || participated) {
				if (changed.length >= CHANGED_LIMIT) continue;
				const after = Math.max(visit?.visitedAt ?? 0, since);
				const sources = await messagesAfter(ctx, thread._id, after);
				const newMessages = visit ? visitDelta(thread, visit).newSinceVisit : sources.length;
				changed.push({
					threadId: thread._id,
					mailboxId: thread.mailboxId,
					subject: thread.latestSubject,
					newMessages,
					lastMessageAt: thread.lastMessageAt,
					snippet: thread.latestSnippet,
					summary: await latestLineOf(thread, mailbox, locale),
					sources: sources.map(toSource),
				});
				continue;
			}

			// A teammate already answered it: not a new arrival for anyone else.
			if (answered || !thread.folderRoles.includes('inbox')) continue;
			arrivedTotal += 1;
			if (arrived.length >= ARRIVED_LIMIT) continue;
			const important = triage.bucket === 'important';
			arrived.push({
				threadId: thread._id,
				mailboxId: thread.mailboxId,
				subject: thread.latestSubject,
				snippet: thread.latestSnippet,
				summary: await latestLineOf(thread, mailbox, locale),
				category: stored?.label ?? heuristic ?? null,
				bucket: important ? ('important' as const) : ('routine' as const),
				reason: triage.reason as ImportantReason | null,
				lastMessageAt: thread.lastMessageAt,
				hasAttachments: thread.hasAttachments,
				sources: [toSource(latest)],
			});
		}

		return {
			mailboxId: args.mailboxId,
			// The server time this snapshot was read at. A client marking the
			// Workbench seen as of "what was on screen" passes it back as `at`,
			// so nothing newer counts as seen, whatever the browser's clock says.
			generatedAt: now,
			newMail: newMail.count,
			isNewMailCapped: newMail.isCapped,
			changed,
			arrived,
			arrivedTotal,
			filed,
			filedSenders,
		};
	},
});

// public: soft-auth — returns null for anonymous/non-members; mailbox access is enforced in-handler
export const sidebarThreads = publicQuery({
	args: { mailboxId: v.id('mailboxes'), limit: v.number() },
	handler: async (ctx, args) => {
		const access = await requireMailboxAccess(ctx, args.mailboxId);
		if (!access.ok) return null;
		const { userId } = access;
		const now = Date.now();
		const limit = Math.max(0, Math.min(Math.floor(args.limit), SIDEBAR_MAX));

		const inbox = await ctx.db
			.query('mailFolders')
			.withIndex('by_mailbox_and_role', (q) =>
				q.eq('mailboxId', args.mailboxId).eq('role', 'inbox')
			)
			.first();

		const statusOf = async (thread: Doc<'mailThreads'>): Promise<ThreadStatus | null> => {
			const visit = await loadThreadVisit(ctx, userId, thread._id);
			return deriveThreadStatus({
				needsReply: thread.needsReply,
				followUp: thread.followUp,
				newSinceVisit: visitDelta(thread, visit).newSinceVisit,
			});
		};

		const threads = [];
		if (limit > 0) {
			const candidates = await ctx.db
				.query('mailThreads')
				.withIndex('by_mailbox_and_last_message', (q) => q.eq('mailboxId', args.mailboxId))
				.order('desc')
				.take(limit * 3 + 3);
			for (const thread of candidates) {
				if (threads.length >= limit) break;
				if (!thread.folderRoles.includes('inbox') || isThreadMuted(thread)) continue;
				const latest = thread.latestMessageId ? await ctx.db.get(thread.latestMessageId) : null;
				if (latest && isMessageSnoozed(latest, now)) continue;
				threads.push({
					threadId: thread._id,
					latestMessageId: thread.latestMessageId ?? null,
					subject: thread.latestSubject,
					fromName: latest?.fromName ?? null,
					fromAddress: thread.latestFromAddress,
					lastMessageAt: thread.lastMessageAt,
					isUnread: thread.unreadCount > 0,
					status: await statusOf(thread),
				});
			}
		}

		// Urgency that did not fit: needs-reply threads outside the visible rows.
		const visible = new Set(threads.map((t) => t.threadId));
		const waiting = await ctx.db
			.query('mailThreads')
			.withIndex('by_mailbox_needs_reply', (q) =>
				q.eq('mailboxId', args.mailboxId).gt('needsReply.detectedAt', 0)
			)
			.order('desc')
			.take(HIDDEN_NEEDS_SCAN);
		const hiddenStatuses = waiting
			.filter((t) => !visible.has(t._id) && !isThreadMuted(t))
			.map((t) =>
				deriveThreadStatus({ needsReply: t.needsReply, followUp: t.followUp, newSinceVisit: 0 })
			);

		return {
			mailboxId: args.mailboxId,
			unread: inbox?.unseenCount ?? 0,
			threads,
			hiddenStatus: mostUrgentStatus(hiddenStatuses),
			groupStatus: mostUrgentStatus([...threads.map((t) => t.status), ...hiddenStatuses]),
		};
	},
});
