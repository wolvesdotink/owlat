/**
 * What becomes of a mailbox's CardDAV account when the mailbox ends without
 * its member disconnecting the book (`contactsCardDav.disconnect`): the mailbox
 * was disconnected, removed by an admin, given up with a cancelled move, or
 * deleted for good.
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { eraseAddressBook } from '../auth/erasure/addressBookPhases';
import { ErasureBudget } from '../contacts/erasure/budget';
import { internalMutation } from '../lib/writeFence';

/** Rows one batch unlinks. */
const UNLINK_BATCH_SIZE = 200;

/**
 * Whether the mailbox is gone or hidden for good, so nothing may sync into it.
 * Only `deleted` counts: `suspended` is a state a mailbox comes back from, and
 * a paused or failing mail account leaves its mailbox `active`.
 */
export function isMailboxEnded(mailbox: Doc<'mailboxes'> | null): boolean {
	return mailbox === null || mailbox.status === 'deleted';
}

/**
 * Forget the mailbox's CardDAV account with its sealed password and keep the
 * address book. A sync that runs already finds the account gone and writes
 * nothing. The rows lose their link in batches: a link to an account that is
 * gone would keep the next account from ever following that row's card.
 */
export async function endCardDavAccount(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>
): Promise<void> {
	const accounts = await ctx.db
		.query('mailCardDavAccounts')
		.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
		.collect(); // bounded: a mailbox connects one book
	for (const account of accounts) {
		await ctx.db.delete(account._id);
		await ctx.scheduler.runAfter(0, internal.mail.contactsCardDavTeardown._unlinkAccountRows, {
			accountId: account._id,
		});
	}
}

/** Take the link to an ended account off one batch of rows, then the next. */
export const _unlinkAccountRows = internalMutation({
	args: { accountId: v.id('mailCardDavAccounts') },
	handler: async (ctx, args) => {
		// Each unlinked row leaves the index, so the next batch starts at the front.
		const rows = await ctx.db
			.query('mailContacts')
			.withIndex('by_carddav_account_and_href', (q) =>
				q.eq('cardDavSource.accountId', args.accountId)
			)
			.take(UNLINK_BATCH_SIZE);
		for (const row of rows) await ctx.db.patch(row._id, { cardDavSource: undefined });
		if (rows.length === UNLINK_BATCH_SIZE) {
			await ctx.scheduler.runAfter(
				0,
				internal.mail.contactsCardDavTeardown._unlinkAccountRows,
				args
			);
		}
	},
});

/**
 * Delete the address book of a mailbox that no longer exists, a transaction's
 * worth at a time. The account goes last: until then the pick-up finds the
 * book again, so a chain that dies halfway is taken up an interval later.
 */
export const _eraseOrphanedBook = internalMutation({
	args: { mailboxId: v.id('mailboxes') },
	handler: async (ctx, args) => {
		if (await ctx.db.get(args.mailboxId)) return;
		const budget = ErasureBudget.perTransaction();
		if (await eraseAddressBook({ ctx, budget }, args.mailboxId)) return;
		await ctx.scheduler.runAfter(0, internal.mail.contactsCardDavTeardown._eraseOrphanedBook, args);
	},
});
