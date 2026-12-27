/**
 * A mailbox's aliases, erased with it: by the member erasure and by the purge
 * of a connected mailbox. Not one of the plain ranges in
 * `mail/mailboxRecordRows.ts`, because an alias is also held outside the
 * database, in the MTA's routing cache.
 */

import type { Id } from '../../_generated/dataModel';
import { drainEach } from '../../contacts/erasure/phaseKit';
import { deleteAliasRow } from '../../mail/aliases';
import type { MailboxPhaseContext } from './phaseKit';

/** Delete the mailbox's aliases. Returns whether none are left. */
export function eraseAliases(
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
