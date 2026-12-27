/**
 * What a mailbox purge deletes besides messages, threads and drafts. The tables
 * come from the lists the member erasure uses (`mail/mailboxRecordRows.ts`,
 * `auth/erasure/`), so a mailbox deleted for good and a member erased for good
 * lose the same records.
 *
 * A saved reply with a `scope` names the mailbox and stays: it belongs to a
 * member or the organization. An attachment captured into Files goes, whatever
 * a person wrote on it, because nobody can open it without the mailbox
 * (`lib/semanticFileAccess.ts`).
 *
 * Isolate-safe helpers, no Convex functions; `accountTeardown._purgeChunk`
 * runs them.
 */

import type { Id } from '../../_generated/dataModel';
import type { MutationCtx } from '../../_generated/server';
import { eraseAddressBook } from '../../auth/erasure/addressBookPhases';
import { eraseAliases } from '../../auth/erasure/aliasPhases';
import { eraseCapturedFiles } from '../../auth/erasure/capturedFilePhases';
import {
	deleteRanges,
	eraseArchiveImports,
	type MailboxPhaseContext,
} from '../../auth/erasure/phaseKit';
import { ErasureBudget } from '../../contacts/erasure/budget';
import { drainEach } from '../../contacts/erasure/phaseKit';
import { mailboxJobRanges, mailboxRecordRanges } from '../mailboxRecordRows';
import { deleteSavedReplyWithFiles } from '../savedReplyAttachments';

/** The saved replies that belong to nobody but the mailbox: those without a `scope`. */
function purgeOwnSavedReplies(
	{ ctx, budget }: MailboxPhaseContext,
	mailboxId: Id<'mailboxes'>
): Promise<boolean> {
	return drainEach(
		budget,
		(n) =>
			ctx.db
				.query('mailSnippets')
				.withIndex('by_mailbox_and_scope', (q) =>
					q.eq('mailboxId', mailboxId).eq('scope', undefined)
				)
				.take(n),
		async (reply) => budget.chargeRows(await deleteSavedReplyWithFiles(ctx, reply))
	);
}

/**
 * Delete one transaction's worth of the mailbox's records, the jobs that write
 * into it first. Returns true only when it found none, so the caller never adds
 * them to a page of messages.
 */
export async function purgeMailboxRecords(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>
): Promise<boolean> {
	const phase = { ctx, budget: ErasureBudget.perTransaction() };
	const isEmpty =
		(await eraseArchiveImports(phase, mailboxId)) &&
		(await deleteRanges(phase, mailboxJobRanges(ctx, mailboxId))) &&
		(await eraseAliases(phase, mailboxId)) &&
		(await eraseAddressBook(phase, mailboxId)) &&
		(await eraseCapturedFiles(phase, mailboxId)) &&
		(await purgeOwnSavedReplies(phase, mailboxId)) &&
		(await deleteRanges(phase, mailboxRecordRanges(ctx, mailboxId)));
	return isEmpty && phase.budget.rows === 0;
}
