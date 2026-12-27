/**
 * Shared shapes and helpers for the member-erasure phases (`identityPhases.ts`,
 * `mailboxPhases.ts`, `memberPhases.ts`).
 *
 * The loops and the per-transaction budget are the contact erasure's
 * (`contacts/erasure/phaseKit.ts`, `budget.ts`): same platform limits, same
 * resume-by-re-reading rule. Only the subject differs — here a BetterAuth user
 * id instead of a contact id.
 */

import type { MutationCtx } from '../../_generated/server';
import type { Doc, Id, TableNames } from '../../_generated/dataModel';
import type { ErasureBudget } from '../../contacts/erasure/budget';
import { drainEach } from '../../contacts/erasure/phaseKit';
import { deleteBlobQuietly } from '../../lib/storageBlobs';
import { isPersonalMailbox } from '../../mail/permissions';

export interface MemberPhaseContext {
	ctx: MutationCtx;
	/** The BetterAuth user id being erased. */
	authUserId: string;
	/** The login email the identity had when the erasure began. */
	email: string;
	budget: ErasureBudget;
	/** The phase's saved pagination cursor, when it uses one. */
	cursor: string | undefined;
}

/** What deleting one mailbox's rows needs, for a member's erasure and for a mailbox purge. */
export type MailboxPhaseContext = Pick<MemberPhaseContext, 'ctx' | 'budget'>;

export interface MemberPhaseOutcome {
	isDone: boolean;
	/** Where to resume a paginated phase that is not done. */
	cursor?: string;
}

export type MemberPhaseRunner = (phase: MemberPhaseContext) => Promise<MemberPhaseOutcome>;

/** Replaces the member's id on rows the organization keeps. */
export const DELETED_ACCOUNT_ID = '[deleted account]';

/**
 * The member's personal mailboxes. A `shared` team inbox or a `seed` they
 * connected is organization infrastructure and is never returned: an admin
 * reassigns a team inbox (`transferOwnership`), and a seed stays org-owned
 * until `disconnectSeed` retires it.
 */
export async function personalMailboxes(
	phase: MemberPhaseContext
): Promise<Array<Doc<'mailboxes'>>> {
	const owned = await phase.ctx.db
		.query('mailboxes')
		.withIndex('by_user', (q) => q.eq('userId', phase.authUserId))
		.collect(); // bounded: a user's own mailboxes (personal + any team inboxes or seeds they connected)
	for (const mailbox of owned) phase.budget.chargeRead(mailbox);
	return owned.filter(isPersonalMailbox);
}

/**
 * Run `each` over the personal mailboxes until one of them runs out of budget.
 * Returns whether every mailbox is done.
 */
export async function forEachPersonalMailbox(
	phase: MemberPhaseContext,
	each: (mailbox: Doc<'mailboxes'>) => Promise<boolean>
): Promise<MemberPhaseOutcome> {
	for (const mailbox of await personalMailboxes(phase)) {
		if (!(await each(mailbox))) return { isDone: false };
	}
	return { isDone: true };
}

type RangeReader = (limit: number) => Promise<Array<{ _id: Id<TableNames> }>>;

/** Delete every row of each range in turn. Returns whether all are empty. */
export async function deleteRanges(
	phase: MailboxPhaseContext,
	readers: readonly RangeReader[]
): Promise<boolean> {
	for (const read of readers) {
		const isEmpty = await drainEach(phase.budget, read, (row) => phase.ctx.db.delete(row._id));
		if (!isEmpty) return false;
	}
	return true;
}

/**
 * Delete a blob this erasure removes, with its upload receipt. The receipt is
 * deletion authority for the bytes and names the uploader; once the bytes are
 * gone it only points at nothing.
 */
export async function deleteBlobAndReceipt(
	phase: MailboxPhaseContext,
	storageId: Id<'_storage'>,
	context: Record<string, unknown>
): Promise<void> {
	const receipt = await phase.ctx.db
		.query('storageUploads')
		.withIndex('by_storage', (q) => q.eq('storageId', storageId))
		.first();
	if (receipt) {
		phase.budget.chargeRead(receipt);
		await phase.ctx.db.delete(receipt._id);
	}
	await deleteBlobQuietly(phase.ctx.storage, storageId, '[erasure]', context);
}

/**
 * Delete the mailbox's archive imports with their uploaded files. A running
 * importer finds its job row gone at its next batch and stops without writing.
 * Returns whether none is left.
 */
export function eraseArchiveImports(
	phase: MailboxPhaseContext,
	mailboxId: Id<'mailboxes'>
): Promise<boolean> {
	return drainEach(
		phase.budget,
		(n) =>
			phase.ctx.db
				.query('mailArchiveImports')
				.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
				.take(n),
		async (job) => {
			if (job.storageId) {
				await deleteBlobAndReceipt(phase, job.storageId, { archiveImportId: job._id });
			}
			await phase.ctx.db.delete(job._id);
		}
	);
}

/**
 * Delete an Answer mode ask session with the draft stream it opened, the way
 * `mail/ai/composeDraftStore.ts` drops one: the stream goes only when the
 * session's owner also owns it.
 */
export async function deleteAskSession(
	phase: MemberPhaseContext,
	session: Doc<'answerAskSessions'>
): Promise<void> {
	if (session.streamId) {
		const stream = await phase.ctx.db.get(session.streamId);
		if (stream) {
			phase.budget.chargeRead(stream);
			if (stream.ownerId === session.ownerId) await phase.ctx.db.delete(stream._id);
		}
	}
	await phase.ctx.db.delete(session._id);
}
