/**
 * The records a mailbox holds next to its mail, by table: one bounded reader
 * each, for the walks that delete a mailbox for good:
 *
 *  - member erasure (`auth/erasure/mailboxPhases.ts`, within its own budget);
 *  - the purge of a connected mailbox (`mail/external/purgeRecords.ts`).
 *
 * Only rows a plain delete is enough for belong here. A walk that has more to
 * do for a table (its files, a cache) does that before it runs the ranges.
 *
 * Isolate-safe helpers, no Convex functions.
 */

import type { Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { arrivalMailboxRanges, type ArrivalRangeReader } from './arrival/mailboxRows';

/** The background jobs that write into the mailbox; deleting the row stops the job. */
export function mailboxJobRanges(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>
): ArrivalRangeReader[] {
	return [
		(n) =>
			ctx.db
				.query('mailAttachmentBackfillJobs')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailBodySearchBackfillJobs')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('interpretBackfillJobs')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailFilterRunJobs')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
	];
}

/** The mailbox's own records. */
export function mailboxRecordRanges(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>
): ArrivalRangeReader[] {
	return [
		...arrivalMailboxRanges(ctx, mailboxId),
		(n) =>
			ctx.db
				.query('mailFilters')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailSignatures')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailVoiceProfiles')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailContactStyleOverrides')
				.withIndex('by_mailbox_and_address', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailCommitments')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailDailyBriefs')
				.withIndex('by_mailbox_and_generated', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailBriefCards')
				.withIndex('by_mailbox_and_user', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailSavedSearches')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailDraftRequestNonces')
				.withIndex('by_mailbox_and_created', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailForwarding')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailVacationResponders')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailVacationLog')
				.withIndex('by_mailbox_and_sender', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailSenderCategoryOverrides')
				.withIndex('by_mailbox_and_sender', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailSenderImageAllowlist')
				.withIndex('by_mailbox_and_sender', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailTriageTallies')
				.withIndex('by_mailbox_and_sender', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		// AI routing records read from the mailbox's mail.
		(n) =>
			ctx.db
				.query('senderMemory')
				.withIndex('by_lookup', (q) => q.eq('scope', 'mailbox').eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('decisionArtifacts')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailAppPasswords')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailAliases')
				.withIndex('by_target', (q) => q.eq('targetMailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('pendingMailboxMembers')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailboxMembers')
				.withIndex('by_mailbox_user', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		(n) =>
			ctx.db
				.query('mailAttachments')
				.withIndex('by_mailbox_and_received', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
	];
}
