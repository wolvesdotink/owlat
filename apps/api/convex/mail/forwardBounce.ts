'use node';

/** Tells a mailbox that a forward or mail from a mail app did not arrive. */

import { v } from 'convex/values';
import { forwardedMessageIdOf } from '@owlat/shared/forwardMessageId';
import { redactEmailAddress } from '@owlat/shared/logRedaction';
import { submittingMailboxOf } from '@owlat/shared/submittedMessageId';
import { internalAction, type ActionCtx } from '../_generated/server';
import { internal } from '../_generated/api';
import { logEvent } from '../lib/runtimeLog';
import { forwardMessageId } from './forwardDelivery';
import { fileForwardFailure } from './forwardFailureFiling';

/** Longest remote answer a notice quotes. */
const MAX_DETAIL_CHARS = 300;

/** What the mail system said, on one line. */
function oneLine(detail: string): string {
	const line = detail.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
	const chars = [...line];
	return chars.length > MAX_DETAIL_CHARS ? `${chars.slice(0, MAX_DETAIL_CHARS).join('')}…` : line;
}

/** A forward that failed, or null when nobody waits for it any more. */
async function failedForward(ctx: ActionCtx, providerMessageId: string, messageId: string) {
	const forwarded = await ctx.runQuery(internal.mail.forwardFailure.loadForwarded, { messageId });
	// The id holds only a hash of the target, so it is compared with the
	// addresses the mailbox forwards to.
	const target = forwarded?.targets.find(
		(address) => forwardMessageId(messageId, address) === providerMessageId
	);
	if (!forwarded || !target) return null;
	const { targets: _targets, ...failure } = forwarded;
	return { ...failure, target };
}

/** A message from a mail app that failed, or null when nobody can be told. */
async function failedSubmission(ctx: ActionCtx, mailboxId: string, target: string | undefined) {
	// An older MTA does not name the recipient, and the API has no record of it.
	if (!target) return null;
	const mailbox = await ctx.runQuery(internal.mail.forwardFailure.loadSubmitter, { mailboxId });
	return mailbox && { ...mailbox, target };
}

/**
 * File the notice about a forward, or about mail from a mail app, that failed
 * after the MTA took it. A forwarding address the owner has removed since gets
 * no notice, and neither does a forwarded message they have deleted.
 */
export const report = internalAction({
	args: {
		providerMessageId: v.string(),
		reason: v.union(v.literal('bounced'), v.literal('uncertain'), v.literal('suppressed')),
		detail: v.optional(v.string()),
		/** Who did not get mail from a mail app; the id of a forward tells it. */
		recipient: v.optional(v.string()),
	},
	handler: async (ctx, args): Promise<void> => {
		const { providerMessageId, reason, detail, recipient } = args;
		const forwardedId = forwardedMessageIdOf(providerMessageId);
		const mailboxId = submittingMailboxOf(providerMessageId);
		if (!forwardedId && !mailboxId) return;
		const failure = forwardedId
			? await failedForward(ctx, providerMessageId, forwardedId)
			: await failedSubmission(ctx, mailboxId!, recipient);
		logEvent(
			forwardedId ? 'postbox.forward.bounced' : 'postbox.submission.bounced',
			{
				messageId: providerMessageId,
				outcome: failure ? reason : 'no_longer_applies',
				detail: failure ? { target: redactEmailAddress(failure.target) } : {},
			},
			'warn'
		);
		if (!failure) return;
		await fileForwardFailure(ctx, {
			...failure,
			reason,
			...(detail ? { detail: oneLine(detail) } : {}),
		});
	},
});
