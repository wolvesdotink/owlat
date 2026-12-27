/**
 * The attachments captured into Files (`semanticFiles`) from a mailbox's mail,
 * erased with the mailbox: by the member erasure (`eraseMailboxRecords`) and by
 * the purge of a connected mailbox (`mail/external/purgeRecords.ts`).
 *
 * Each goes with its contact links, its bytes (unless the inbound retention
 * sweep released them, or something else holds them) and its extraction marker.
 * What a person put into Files themselves is a row of its own without
 * `sourceMailboxId`, and stays. The knowledge learned from
 * it stays: knowledge from a file that is gone is restricted to owners and
 * admins (inbox/access.ts `isInboxDerivedKnowledge`).
 */

import type { Doc, Id } from '../../_generated/dataModel';
import { drainEach } from '../../contacts/erasure/phaseKit';
import { deleteBlobQuietly } from '../../lib/storageBlobs';
import { dropExtractionProgress } from '../../knowledge/extractionProgress';
import type { MailboxPhaseContext } from './phaseKit';

/**
 * Whether something holds these bytes once the capture's own row is deleted:
 * another Files row, or the owner of an upload. A capture has no upload
 * receipt, so a receipt always names somebody else.
 */
async function isBlobStillHeld(
	{ ctx, budget }: MailboxPhaseContext,
	storageId: Id<'_storage'>
): Promise<boolean> {
	const holder =
		(await ctx.db
			.query('semanticFiles')
			.withIndex('by_storage', (q) => q.eq('storageId', storageId))
			.first()) ??
		(await ctx.db
			.query('storageUploads')
			.withIndex('by_storage', (q) => q.eq('storageId', storageId))
			.first());
	if (holder) budget.chargeRead(holder);
	return holder !== null;
}

async function deleteCapturedFile(
	phase: MailboxPhaseContext,
	file: Doc<'semanticFiles'>
): Promise<void> {
	const { ctx, budget } = phase;
	const links = await ctx.db
		.query('semanticFileContacts')
		.withIndex('by_file', (q) => q.eq('fileId', file._id))
		.collect(); // bounded: junction rows for one file (contacts per file)
	for (const link of links) {
		budget.charge(link);
		await ctx.db.delete(link._id);
	}
	await dropExtractionProgress(ctx, 'file', file._id);
	await ctx.db.delete(file._id);
	if (file.storageId && !(await isBlobStillHeld(phase, file.storageId))) {
		await deleteBlobQuietly(ctx.storage, file.storageId, '[mailbox erasure]', { fileId: file._id });
	}
}

/** Delete the mailbox's captured files. Returns whether none are left. */
export function eraseCapturedFiles(
	phase: MailboxPhaseContext,
	mailboxId: Id<'mailboxes'>
): Promise<boolean> {
	return drainEach(
		phase.budget,
		(n) =>
			phase.ctx.db
				.query('semanticFiles')
				.withIndex('by_source_mailbox', (q) => q.eq('sourceMailboxId', mailboxId))
				.take(n),
		(file) => deleteCapturedFile(phase, file)
	);
}
