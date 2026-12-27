/**
 * What a mailbox purge deletes besides messages, threads and drafts. The tables
 * come from the lists the member erasure uses (`mail/mailboxRecordRows.ts`,
 * `auth/erasure/`), so a mailbox deleted for good and a member erased for good
 * lose the same records.
 *
 * Two kinds of row that name the mailbox stay, because they can be more than
 * the mailbox's own:
 *  - a saved reply with a `scope` belongs to a member or the organization;
 *  - an attachment captured into Files (`semanticFiles`) may carry a person's
 *    own title, and the row does not tell it from a generated one. Without the
 *    mailbox nobody can open it (`lib/semanticFileAccess.ts`).
 *
 * Isolate-safe helpers, no Convex functions; `accountTeardown._purgeChunk`
 * runs them.
 */

import type { Id } from '../../_generated/dataModel';
import type { MutationCtx } from '../../_generated/server';
import { eraseAddressBook } from '../../auth/erasure/addressBookPhases';
import {
	deleteRanges,
	eraseArchiveImports,
	type MailboxPhaseContext,
} from '../../auth/erasure/phaseKit';
import { ErasureBudget } from '../../contacts/erasure/budget';
import { drainEach } from '../../contacts/erasure/phaseKit';
import { deleteAliasRow } from '../aliases';
import { mailboxJobRanges, mailboxRecordRanges } from '../mailboxRecordRows';
import { deleteSavedReplyWithFiles } from '../savedReplyAttachments';

/**
 * Forget the mailbox's CardDAV account with its sealed password. No sync
 * starts without it, and a running one finds it gone and writes nothing.
 */
export async function forgetCardDavAccount(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>
): Promise<void> {
	const accounts = await ctx.db
		.query('mailCardDavAccounts')
		.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
		.collect(); // bounded: a mailbox connects one book
	for (const account of accounts) await ctx.db.delete(account._id);
}

/** Aliases, each also taken out of the MTA's routing cache. */
function purgeAliases(
	{ ctx, budget }: MailboxPhaseContext,
	mailboxId: Id<'mailboxes'>
): Promise<boolean> {
	return drainEach(
		budget,
		(n) =>
			ctx.db
				.query('mailAliases')
				.withIndex('by_target', (q) => q.eq('targetMailboxId', mailboxId))
				.take(n),
		(alias) => deleteAliasRow(ctx, alias)
	);
}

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
		(await purgeAliases(phase, mailboxId)) &&
		(await eraseAddressBook(phase, mailboxId)) &&
		(await purgeOwnSavedReplies(phase, mailboxId)) &&
		(await deleteRanges(phase, mailboxRecordRanges(ctx, mailboxId)));
	return isEmpty && phase.budget.rows === 0;
}
