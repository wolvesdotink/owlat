'use node';

/** Renders the notice of `forwardFailure.ts` and hands it to its mailbox. */

import type { ActionCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import { logError } from '../lib/runtimeLog';
import { storeSealedBlob } from '../lib/sealedBlob';
import { forwardFailureNotice, type ForwardFailure } from './forwardFailure';
import { buildMessageId, buildRfc822 } from './rfc822';

/** Never throws: the caller still has other forwards to settle. */
export async function fileForwardFailure(
	ctx: ActionCtx,
	failure: ForwardFailure & {
		mailboxId: Id<'mailboxes'>;
		messageId: Id<'mailMessages'>;
		mailboxAddress: string;
	}
): Promise<void> {
	const { mailboxId, mailboxAddress, target } = failure;
	try {
		const locale = await ctx.runQuery(internal.mail.forwardFailure.ownerLocale, { mailboxId });
		const notice = forwardFailureNotice(failure, locale);
		const rfc822MessageId = buildMessageId(mailboxAddress.split('@')[1] ?? 'localhost');
		const { raw, size } = buildRfc822(
			{
				_id: 'forward-failure' as Id<'mailDrafts'>,
				mailboxId,
				toAddresses: [mailboxAddress],
				ccAddresses: [],
				bccAddresses: [],
				fromAddress: mailboxAddress,
				...notice,
				attachments: [],
				state: 'pending_send',
			},
			[],
			rfc822MessageId,
			undefined,
			undefined
		);
		const rawStorageId = await storeSealedBlob(ctx.storage, raw, 'message/rfc822');
		// checkpoint: one failed forward's notice stands on its own; the forwards
		// that still wait are scheduled whether or not it could be filed.
		const isFiled = await ctx.runMutation(internal.mail.forwardFailure.file, {
			mailboxId,
			target,
			rawStorageId,
			rawSize: size,
			rfc822MessageId,
			...notice,
		});
		if (!isFiled) await ctx.storage.delete(rawStorageId);
	} catch (err) {
		logError('[Forward] could not file the notice about a failed forward', err);
	}
}
