/**
 * Run one filter over EXISTING mail — the backlog a new rule was written for.
 *
 * A filter only ever sees mail that arrives after it: the pile that motivated
 * writing it stays exactly as it was. This walks `mailMessages` by cursor,
 * re-evaluates the filter's conditions per page with the SAME predicate the
 * delivery pipeline uses (`filtersEval.filterVerdict`), and applies its
 * actions — one bounded page per transaction, rescheduling itself, with a job
 * row for progress and cancel. Same shape as `mail/attachmentBackfill.ts`.
 *
 * SAFE ACTIONS ONLY. `forward`, `delete` and `discard` are skipped: they are
 * irreversible and were authored for the inbound moment, not for a retroactive
 * sweep over years of mail. Mailing a decade of archive to a forwarding address
 * because a rule mentioned it is not a feature. `moveToFolder`, `addLabel`,
 * `markRead`, `markFlagged` and `pinToSection` all run, and each is undoable by
 * hand.
 *
 * Mail in Spam is left alone, as at delivery: a matching rule is no reason to
 * put it among trusted mail. "Not spam" is the way out. The exception is a
 * filter that says the sender never goes to Spam: its run brings that sender's
 * mail back, for the messages the same rule would have let through on arrival.
 *
 * The headers, and a body too long for its row, are in blobs, which only an
 * action can open. When one of them decides, the page is put off:
 * `filterRunBodies.readLongBodies` evaluates those messages and hands the page
 * back with its answers.
 */

import { v } from 'convex/values';
import { internalQuery, type MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { publicQuery } from '../lib/authedFunctions';
import { postboxMutation } from './_helpers';
import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import { requireMailboxAccess } from './permissions';
import { getOrThrow, throwForbidden, throwInvalidInput } from '../_utils/errors';
import { evalMessageFromRow, filterVerdict } from './filtersEval';
import { moveMessagesToFolder, rebuildThreadAggregates } from './messageActions';
import { isMessageSnoozed } from '../lib/mailSnooze';
import { cancelJob, readJob, startJob } from './_jobLifecycle';
import { recordMessageCounters } from './messageCounters';
import { recordLabelMembership } from './labelMessageIndex';
import { changedRemoteFlags, recordRemoteChanges, type RemoteChange } from './external/remoteOps';
import { FolderFlagWrites } from './flagWrites';
import { spamOverrideOf } from './senderRules';
import { isFiledAwayByFilters, isTrustRule, storedTrustHold } from './senderTrust';

/**
 * Messages read per transaction. Smaller than the attachment backfill's page:
 * a matching row here can move folders and rewrite two folders' counters, so
 * the write budget binds well before the read budget does.
 */
const FILTER_RUN_BATCH = 64;

/** Action types a retroactive sweep is allowed to perform. */
const SAFE_ACTION_TYPES = new Set([
	'moveToFolder',
	'addLabel',
	'markRead',
	'markFlagged',
	// Split inbox (idea 24). Safe by the same test as the others: it only
	// rearranges where a message READS in the inbox, moves nothing out of sight,
	// and is undone by deleting the rule — the stamp then names no rendered
	// section, so `mail/sections.ts` reads the mail back under "Everything else".
	'pinToSection',
	// Brings mail back from Spam, under delivery's own conditions (`isRescued`).
	'neverSpam',
	// sendToDigest / placeInUpdates / placeInNeedsMe / archiveAfter / notify are
	// not retroactive: explicit no-ops here, handled by lane rules.
]);

/**
 * Does this filter do anything a retroactive run can perform? A rule that only
 * forwards or deletes has nothing safe to apply, and the UI uses this to say so
 * instead of offering a run that would silently do nothing.
 */
export function hasRetroactiveActions(
	filter: Pick<Doc<'mailFilters'>, 'actions'> & Partial<Pick<Doc<'mailFilters'>, 'aiCondition'>>
): boolean {
	// An AI condition is answered once, at arrival (§6.2): never over the backlog.
	if (filter.aiCondition) return false;
	return filter.actions.some((action) => SAFE_ACTION_TYPES.has(action.type));
}

/** The current run for a filter, or null. Drives the progress strip. */
// public: soft-auth — returns null for anonymous; mailbox access is still enforced in-handler
export const status = publicQuery({
	args: { filterId: v.id('mailFilters') },
	handler: async (ctx, args) => {
		const filter = await ctx.db.get(args.filterId);
		if (!filter) return null;
		const owned = await requireMailboxAccess(ctx, filter.mailboxId);
		if (!owned.ok) return null;
		return readJob(ctx, { table: 'mailFilterRunJobs', key: args.filterId });
	},
});

/**
 * Start (or restart) a retroactive run. Owner-grade, matching filter CRUD: the
 * sweep rewrites mail for everyone who uses the mailbox.
 *
 * A run already in flight is left alone rather than forked, so a double click
 * cannot produce two walks racing over one cursor.
 */
export const start = postboxMutation({
	args: { filterId: v.id('mailFilters') },
	handler: async (ctx, args): Promise<{ started: boolean }> => {
		const filter = await getOrThrow(ctx, args.filterId, 'Filter');
		const owned = await requireMailboxAccess(ctx, filter.mailboxId, 'owner');
		if (!owned.ok) throwForbidden('Filter not accessible');
		if (filter.aiCondition) throwInvalidInput('A rule with an AI condition runs on new mail only');

		return startJob(ctx, {
			table: 'mailFilterRunJobs',
			key: args.filterId,
			insertFields: { mailboxId: filter.mailboxId, filterId: args.filterId, matchedCount: 0 },
			resetFields: { matchedCount: 0 },
			schedule: () =>
				ctx.scheduler.runAfter(0, internal.mail.filterRun.runBatch, {
					filterId: args.filterId,
				}),
		});
	},
});

/**
 * Stop a running sweep. Everything already applied stays applied — a cancelled
 * run is a partial sweep, and re-running simply walks the mailbox again (the
 * actions are idempotent: a label already on a message, a flag already set, a
 * message already in the target folder are all no-ops).
 */
export const cancel = postboxMutation({
	args: { filterId: v.id('mailFilters') },
	handler: async (ctx, args): Promise<void> => {
		const filter = await getOrThrow(ctx, args.filterId, 'Filter');
		const owned = await requireMailboxAccess(ctx, filter.mailboxId, 'owner');
		if (!owned.ok) throwForbidden('Filter not accessible');
		await cancelJob(ctx, { table: 'mailFilterRunJobs', key: args.filterId });
	},
});

/** The filter's labels that exist in this mailbox: a stale reference is never applied. */
async function usableLabels(
	ctx: MutationCtx,
	filter: Doc<'mailFilters'>,
	mailboxId: Id<'mailboxes'>
): Promise<Id<'mailLabels'>[]> {
	const usable: Id<'mailLabels'>[] = [];
	for (const action of filter.actions) {
		if (action.type !== 'addLabel' || !action.labelId) continue;
		const label = await ctx.db.get(action.labelId);
		if (label?.mailboxId === mailboxId) usable.push(action.labelId);
	}
	return usable;
}

/** The flag and section writes the filter still has to make on this message. */
function flagWritesFor(filter: Doc<'mailFilters'>, message: Doc<'mailMessages'>) {
	const patch: { flagSeen?: boolean; flagFlagged?: boolean; pinnedSection?: string } = {};
	for (const action of filter.actions) {
		if (action.type === 'markRead' && !message.flagSeen) patch.flagSeen = true;
		else if (action.type === 'markFlagged' && !message.flagFlagged) patch.flagFlagged = true;
		else if (
			// FIRST pin wins, mirroring the delivery-time precedence in
			// deliveryPipeline/routing.ts — a message belongs to one section.
			action.type === 'pinToSection' &&
			action.sectionName &&
			patch.pinnedSection === undefined &&
			message.pinnedSection !== action.sectionName
		) {
			patch.pinnedSection = action.sectionName;
		}
	}
	return patch;
}

/**
 * Apply one filter's safe actions to a page's matches. Every write is skipped
 * when the message is already in the requested state, which is what makes a
 * re-run (after a cancel, or a second click) harmless.
 *
 * The matches are often one long conversation, so folder counters are written
 * once per folder and a thread is rebuilt once per page. Per message, each of
 * them would re-read the whole conversation.
 */
async function applyActions(
	ctx: MutationCtx,
	filter: Doc<'mailFilters'>,
	mailboxId: Id<'mailboxes'>,
	messages: Doc<'mailMessages'>[]
): Promise<void> {
	if (messages.length === 0) return;
	const now = Date.now();
	const addedLabels = await usableLabels(ctx, filter, mailboxId);
	const folders = new FolderFlagWrites(ctx);
	const staleThreads = new Set<Id<'mailThreads'>>();
	const remote: RemoteChange[] = [];

	for (const message of messages) {
		const flagPatch = flagWritesFor(filter, message);
		const labelIds = [...new Set([...message.labelIds, ...addedLabels])];
		const isLabelled = addedLabels.some((id) => !message.labelIds.includes(id));
		if (Object.keys(flagPatch).length === 0 && !isLabelled) continue;

		// Bump the folder's modseq so IMAP CONDSTORE clients see the change.
		// Folder deletion normally relocates every message first. Still advance
		// an orphaned row so a changed message can never retain an
		// already-observed modseq.
		const modseq =
			(await folders.nextModseq(message.folderId, message.modseq)) ?? message.modseq + 1;
		// `unseenCount` counts unread AND not-snoozed (`snooze.ts` adjusts it when
		// a snooze starts or ends), so marking a snoozed message read must leave it
		// alone or the folder badge undercounts.
		if (flagPatch.flagSeen && !isMessageSnoozed(message, now)) {
			folders.adjustUnseen(message.folderId, -1);
		}
		const after = { ...message, ...flagPatch, ...(isLabelled ? { labelIds } : {}) };
		await ctx.db.patch(message._id, {
			...flagPatch,
			labelIds: after.labelIds,
			modseq,
			updatedAt: now,
		});
		await recordMessageCounters(ctx, message, after);
		await recordLabelMembership(ctx, message, after);
		staleThreads.add(message.threadId);
		const flags = changedRemoteFlags(message, {
			seen: flagPatch.flagSeen,
			flagged: flagPatch.flagFlagged,
		});
		remote.push({ kind: 'flags', message, flags });
	}
	await folders.flush();
	await recordRemoteChanges(ctx, remote);

	// The move goes last so the flag/label writes above act on the rows while
	// they are still in their original folder, keeping that folder's counters right.
	const move = filter.actions.find((a) => a.type === 'moveToFolder' && a.folderId);
	const target = move?.folderId ? await ctx.db.get(move.folderId) : null;
	if (target?.mailboxId === mailboxId) {
		const moving = messages.filter((message) => message.folderId !== target._id);
		if (moving.length > 0) {
			await moveMessagesToFolder(ctx, {
				messageIds: moving.map((message) => message._id),
				targetFolderId: target._id,
			});
			// The move rebuilds the threads it touches.
			for (const message of moving) staleThreads.delete(message.threadId);
		}
	}
	for (const threadId of staleThreads) await rebuildThreadAggregates(ctx, threadId);
}

/**
 * Whether the run may take a matching message out of Spam: the filter keeps its
 * sender out of Spam, nothing holds the message there, and no block of the same
 * sender would file the next one right back.
 */
async function isRescued(
	ctx: MutationCtx,
	filter: Doc<'mailFilters'>,
	allFilters: Doc<'mailFilters'>[],
	message: Doc<'mailMessages'>
): Promise<boolean> {
	if (!isTrustRule(filter) || (await storedTrustHold(ctx.db, message)) !== null) return false;
	if ((await spamOverrideOf(ctx.db, message.mailboxId, message.fromAddress)) !== null) return false;
	const evalMessage = await evalMessageFromRow(ctx.db, message);
	return !isFiledAwayByFilters(allFilters, evalMessage, message.folderId);
}

/** Take messages out of Spam: the verdict falls and those still there go to the Inbox. */
async function moveOutOfSpam(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>,
	messages: Doc<'mailMessages'>[]
): Promise<void> {
	if (messages.length === 0) return;
	const inbox = await ctx.db
		.query('mailFolders')
		.withIndex('by_mailbox_and_role', (q) => q.eq('mailboxId', mailboxId).eq('role', 'inbox'))
		.first();
	const left: Id<'mailMessages'>[] = [];
	for (const { _id, folderId } of messages) {
		await ctx.db.patch(_id, { spamVerdict: 'ham', updatedAt: Date.now() });
		// The filter's own move may have taken it elsewhere already.
		if ((await ctx.db.get(_id))?.folderId === folderId) left.push(_id);
	}
	if (inbox && left.length > 0) {
		await moveMessagesToFolder(ctx, { messageIds: left, targetFolderId: inbox._id });
	}
}

/**
 * When a page goes on without the answers it asked for. An action that dies
 * reports nothing, and Convex ends one after ten minutes.
 */
const LONG_BODY_WAIT_MS = 11 * 60_000;

/** What the action says about the messages of ONE page whose headers or long body decide. */
const longBodyAnswersValidator = v.object({
	/** The run and the page they belong to: the job's `startedAt` and cursor. */
	startedAt: v.number(),
	cursor: v.union(v.string(), v.null()),
	/** The version of the filter they were evaluated against. */
	filterUpdatedAt: v.number(),
	/** The messages they cover. The page can take in another one meanwhile. */
	read: v.array(v.id('mailMessages')),
	matched: v.array(v.id('mailMessages')),
});

/** The filter and the messages {@link runBatch} could not decide on. `authz: internal-only`. */
export const loadUndecided = internalQuery({
	args: { filterId: v.id('mailFilters'), messageIds: v.array(v.id('mailMessages')) },
	handler: async (ctx, args) => {
		const filter = await ctx.db.get(args.filterId);
		if (!filter) return null;
		const messages = [];
		for (const messageId of args.messageIds) {
			const message = await ctx.db.get(messageId);
			if (!message || message.mailboxId !== filter.mailboxId) continue;
			messages.push({
				messageId,
				evalMessage: await evalMessageFromRow(ctx.db, message, filter),
				rawBlobId: message.rawStorageId,
				textBlobId: message.textBodyStorageId,
				htmlBlobId: message.htmlBodyStorageId,
			});
		}
		return {
			conditions: filter.conditions,
			matchType: filter.matchType,
			filterUpdatedAt: filter.updatedAt,
			messages,
		};
	},
});

/**
 * One page of the sweep, then reschedule. The job row is re-read every batch so
 * a `cancel` between pages actually stops it; the filter is re-read too, so
 * deleting or editing the rule mid-walk ends (or updates) the sweep rather than
 * letting a stale copy finish applying a rule that no longer exists.
 */
export const runBatch = internalMutation({
	args: {
		filterId: v.id('mailFilters'),
		longBodies: v.optional(longBodyAnswersValidator),
	},
	handler: async (ctx, args): Promise<void> => {
		const job = await readJob(ctx, { table: 'mailFilterRunJobs', key: args.filterId });
		if (!job || job.status !== 'running') return;
		const pageKey = { startedAt: job.startedAt, cursor: job.cursor ?? null };
		// Answers for a page the run is already past, or for an earlier run.
		if (
			args.longBodies &&
			(args.longBodies.startedAt !== pageKey.startedAt || args.longBodies.cursor !== pageKey.cursor)
		)
			return;

		const now = Date.now();
		const filter = await ctx.db.get(args.filterId);
		// Gone, or (since the run started) given an AI condition, which is
		// answered at arrival only and never over the backlog (§6.2).
		if (!filter || filter.aiCondition) {
			await ctx.db.patch(job._id, { status: 'cancelled', updatedAt: now, finishedAt: now });
			return;
		}

		const { page, isDone, continueCursor } = await ctx.db
			.query('mailMessages')
			.withIndex('by_mailbox_and_received', (q) => q.eq('mailboxId', job.mailboxId))
			.paginate({ cursor: job.cursor ?? null, numItems: FILTER_RUN_BATCH });

		const spam = await ctx.db
			.query('mailFolders')
			.withIndex('by_mailbox_and_role', (q) => q.eq('mailboxId', job.mailboxId).eq('role', 'spam'))
			.first();
		const allFilters = isTrustRule(filter)
			? await ctx.db
					.query('mailFilters')
					.withIndex('by_mailbox', (q) => q.eq('mailboxId', job.mailboxId))
					.collect() // bounded: one mailbox's filters
			: [];
		const matches: Doc<'mailMessages'>[] = [];
		const rescued: Doc<'mailMessages'>[] = [];
		const undecided: Id<'mailMessages'>[] = [];
		// Answers about an earlier version of the filter say nothing about this one.
		const answers =
			args.longBodies?.filterUpdatedAt === filter.updatedAt ? args.longBodies : undefined;
		const read = new Set(answers?.read);
		const matched = new Set(answers?.matched);
		for (const message of page) {
			const isInSpam = message.folderId === spam?._id;
			if (isInSpam && allFilters.length === 0) continue;
			const verdict = filterVerdict(filter, await evalMessageFromRow(ctx.db, message, filter));
			if (verdict === undefined) undecided.push(message._id);
			if (!(verdict ?? matched.has(message._id))) continue;
			if (isInSpam) {
				if (!(await isRescued(ctx, filter, allFilters, message))) continue;
				rescued.push(message);
			}
			matches.push(message);
		}
		if (undecided.some((messageId) => !read.has(messageId))) {
			await ctx.scheduler.runAfter(0, internal.mail.filterRunBodies.readLongBodies, {
				filterId: args.filterId,
				page: pageKey,
				messageIds: undecided,
			});
			await ctx.scheduler.runAfter(LONG_BODY_WAIT_MS, internal.mail.filterRun.runBatch, {
				filterId: args.filterId,
				longBodies: {
					...pageKey,
					filterUpdatedAt: filter.updatedAt,
					read: undecided,
					matched: [],
				},
			});
			return;
		}
		await applyActions(ctx, filter, job.mailboxId, matches);
		await moveOutOfSpam(ctx, job.mailboxId, rescued);

		await ctx.db.patch(job._id, {
			cursor: isDone ? undefined : continueCursor,
			scannedCount: job.scannedCount + page.length,
			matchedCount: job.matchedCount + matches.length,
			status: isDone ? 'completed' : 'running',
			updatedAt: Date.now(),
			...(isDone ? { finishedAt: Date.now() } : {}),
		});
		if (!isDone) {
			await ctx.scheduler.runAfter(0, internal.mail.filterRun.runBatch, {
				filterId: args.filterId,
			});
		}
	},
});

/** Drop a filter's run job — called when the filter itself is deleted. */
export async function removeFilterRunJob(
	ctx: MutationCtx,
	filterId: Id<'mailFilters'>
): Promise<void> {
	const job = await readJob(ctx, { table: 'mailFilterRunJobs', key: filterId });
	if (job) await ctx.db.delete(job._id);
}
