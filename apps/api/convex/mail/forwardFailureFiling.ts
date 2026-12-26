'use node';

/** Renders the notice of `forwardFailure.ts` and hands it to its mailbox. */

import { buildMessageId, composeMessage } from '@owlat/mail-message';
import type { ActionCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import { storeSealedBlob } from '../lib/sealedBlob';
import {
	forwardFailureNotice,
	type ForwardFailure,
	type SubmissionFailure,
} from './forwardFailure';

/** At most once a day for each address. Rejects when the notice could not be filed. */
export async function fileForwardFailure(
	ctx: ActionCtx,
	failure: (ForwardFailure | SubmissionFailure) & {
		mailboxId: Id<'mailboxes'>;
		mailboxAddress: string;
	}
): Promise<void> {
	const { mailboxId, mailboxAddress, target } = failure;
	const locale = await ctx.runQuery(internal.mail.forwardFailure.ownerLocale, { mailboxId });
	const notice = forwardFailureNotice(failure, locale);
	const rfc822MessageId = buildMessageId(mailboxAddress.split('@')[1] ?? 'localhost');
	const { raw } = composeMessage({
		from: mailboxAddress,
		to: [mailboxAddress],
		subject: notice.subject,
		html: notice.bodyHtml,
		text: notice.bodyText,
		messageId: rfc822MessageId,
	});
	const rawStorageId = await storeSealedBlob(ctx.storage, raw, 'message/rfc822');
	// checkpoint: one failed forward's notice stands on its own.
	const isFiled = await ctx.runMutation(internal.mail.forwardFailure.file, {
		mailboxId,
		target: 'subject' in failure ? target : `mail-app:${target}`,
		rawStorageId,
		rawSize: raw.length,
		rfc822MessageId,
		...notice,
	});
	if (!isFiled) await ctx.storage.delete(rawStorageId);
}
