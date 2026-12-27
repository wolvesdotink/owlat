/**
 * The records a mailbox purge deletes besides mail, threads and drafts. The
 * rows and the way they go are the member erasure's (`auth/erasure/`), so a
 * mailbox deleted for good and a member erased for good lose the same things.
 *
 * Isolate-safe helpers, no Convex functions; `accountTeardown._purgeChunk`
 * runs them.
 */

import type { Id } from '../../_generated/dataModel';
import type { MutationCtx } from '../../_generated/server';
import { eraseAddressBook } from '../../auth/erasure/addressBookPhases';
import { ErasureBudget } from '../../contacts/erasure/budget';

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

/**
 * Delete one transaction's worth of the mailbox's records. Returns true only
 * when it found none, so the caller never adds them to a page of messages.
 */
export async function purgeMailboxRecords(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>
): Promise<boolean> {
	const phase = { ctx, budget: ErasureBudget.perTransaction() };
	const isEmpty = await eraseAddressBook(phase, mailboxId);
	return isEmpty && phase.budget.rows === 0;
}
