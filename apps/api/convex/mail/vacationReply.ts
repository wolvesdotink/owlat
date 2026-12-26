'use node';

/**
 * Sends the vacation reply to a delivered message, once
 * `deliveryHooks.runPostDelivery` has decided that the message may draw one.
 * `vacation.ts` lists the guards.
 */

import type { ActionCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import { correlationHeader, mintCorrelationId } from '@owlat/shared/correlation';
import { redactEmailAddress } from '@owlat/shared/logRedaction';
import { logEvent, logInfo } from '../lib/runtimeLog';
import { postPostboxMessage, type MtaConfig, type MtaPostRefusal } from './mtaClient';
import { decideAfterPostRefusal } from './outbound/decision';

type Responder = Doc<'mailVacationResponders'>;

interface VacationReply {
	mailboxId: Id<'mailboxes'>;
	mailboxAddress: string;
	messageId: Id<'mailMessages'>;
	/** The envelope return-path, not the spoofable `From:` (RFC 3834 §4). */
	replyTo: string;
	/** The `From:` address, lower case. */
	fromAddress: string;
	threadingHeaders: Record<string, string>;
	/** How often the MTA did not take this reply; absent on the first run. */
	attempt?: number;
}

function isResponderOn(responder: Responder | null, now: number): responder is Responder {
	if (!responder?.isEnabled) return false;
	if (responder.startAt && now < responder.startAt) return false;
	return !(responder.endAt && now > responder.endAt);
}

function postReply(
	mta: MtaConfig,
	reply: VacationReply,
	responder: Responder,
	isDkimSignatureRequired: boolean,
	correlationId: string
): Promise<MtaPostRefusal | null> {
	const selfLower = reply.mailboxAddress.toLowerCase();
	return postPostboxMessage(
		mta,
		{
			// Names the message it answers, so every repeat has the same id and the
			// MTA drops a copy it already took.
			messageId: `pb-vac-${reply.messageId}-r`,
			from: reply.mailboxAddress,
			to: reply.replyTo,
			subject: responder.subject,
			html: responder.bodyHtml ?? `<p>${responder.bodyText.replace(/\n/g, '<br>')}</p>`,
			text: responder.bodyText,
			headers: {
				// RFC 3834 §5: marks this as an automatic reply so other
				// responders won't reply back to it (loop prevention). This,
				// not the non-standard `Precedence: auto_reply`, is the
				// recognized signal — `Precedence` is dropped.
				'Auto-Submitted': 'auto-replied',
				'X-Auto-Response-Suppress': 'All',
				// RFC 3834 §3.1.5 / §3.1.6: thread onto the triggering message.
				...reply.threadingHeaders,
			},
			ipPool: 'transactional',
			organizationId: 'postbox',
			dkimDomain: selfLower.split('@')[1] ?? 'localhost',
			...(isDkimSignatureRequired ? { requireDkimSignature: true } : {}),
			allowedFromAddresses: [selfLower],
		},
		correlationHeader(correlationId, 'vac')
	);
}

/**
 * Send the reply, or return how long it waits for the MTA. It waits as long as
 * a personal message, about an hour in all: that covers a restart, an update
 * and a short campaign peak, and later the sender no longer expects it.
 *
 * The reply is claimed before it is first posted and the claim is kept while it
 * waits, so the sender's other messages draw none meanwhile. A reply that never
 * goes out gives the claim back.
 */
export async function sendVacationReply(
	ctx: ActionCtx,
	mta: MtaConfig | null,
	reply: VacationReply,
	isDkimSignatureRequired: () => Promise<boolean>
): Promise<{ delayMs: number; attempt: number } | null> {
	const { mailboxId, messageId, replyTo, attempt = 0 } = reply;
	const isRepeat = reply.attempt !== undefined;
	// Both addresses: the one replied to, so changing the `From:` cannot draw more
	// replies to it, and the `From:`, because a sender's return path can differ on
	// every message (VERP, SRS, BATV).
	const senderEmails = [...new Set([replyTo, reply.fromAddress])];
	const correlationId = mintCorrelationId('vac');
	const detail = {
		mailbox: redactEmailAddress(reply.mailboxAddress),
		target: redactEmailAddress(replyTo),
	};
	const skipped = (reason: string) =>
		logEvent(
			'postbox.vacation_reply.skipped',
			{ correlationId, outcome: 'skipped', detail: { ...detail, reason } },
			'warn'
		);
	const failed = (error: string, status: number | null = null) =>
		logEvent(
			'postbox.vacation_reply.failed',
			{ correlationId, outcome: 'failed', detail: { ...detail, status, error, attempt } },
			'error'
		);
	const release = () =>
		ctx.runMutation(internal.mail.vacation.releaseReply, { mailboxId, senderEmails });

	const responder = await ctx.runQuery(internal.mail.vacation.internalLoad, { mailboxId });
	const isOn = isResponderOn(responder, Date.now());
	if (isRepeat) {
		const state = await ctx.runQuery(internal.mail.forwarding.internalLoadHeld, {
			mailboxId,
			messageId,
		});
		// The mail a delivery never replies to, when the owner moved it there since.
		const isUnwanted = !state || state.folderRole === 'spam' || state.folderRole === 'trash';
		if (!isOn || !mta || isUnwanted) {
			skipped('no_longer_applies');
			await release();
			return null;
		}
	} else {
		if (!isOn) return null;
		if (!mta) {
			logInfo('[Vacation] MTA not configured; skipping auto-reply');
			return null;
		}
		// checkpoint: claimed and counted before the post, which is what keeps it
		// the only reply to this sender.
		const claim = await ctx
			.runMutation(internal.mail.vacation.claimReply, {
				mailboxId,
				senderEmails,
				intervalMs: responder.replyIntervalDays * 24 * 60 * 60 * 1000,
			})
			.catch((err: unknown) => {
				failed(err instanceof Error ? err.message : String(err));
				return null;
			});
		if (claim === 'mailbox_limit') skipped(claim);
		if (claim !== 'claimed') return null;
	}

	const refusal = await isDkimSignatureRequired()
		.then((isRequired) => postReply(mta, reply, responder, isRequired, correlationId))
		.catch((err: unknown) => ({
			status: null,
			detail: err instanceof Error ? err.message : String(err),
		}));
	if (!refusal) {
		logEvent('postbox.vacation_reply.sent', { correlationId, outcome: 'sent', detail });
		return null;
	}
	const plan = decideAfterPostRefusal({ ...refusal, attempt });
	if (plan.kind === 'retry') {
		logEvent(
			'postbox.vacation_reply.waiting',
			{
				correlationId,
				outcome: 'waiting',
				detail: { ...detail, status: refusal.status, error: refusal.detail, attempt },
			},
			'warn'
		);
		return { delayMs: plan.delayMs, attempt: attempt + 1 };
	}
	failed(refusal.detail, refusal.status);
	await release();
	return null;
}
