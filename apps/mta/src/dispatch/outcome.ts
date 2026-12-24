/**
 * Dispatch outcome — pure reducer for the post-send branch.
 *
 * Mirrors the **Send lifecycle (module)** shape: typed outcome
 * + typed effect list + runner. The reducer has no side effects, no Redis
 * dependency, and no HTTP dependency — it consumes the SMTP send result and
 * AttemptCtx and returns a list of `DispatchEffect`s plus an optional
 * defer instruction.
 *
 * See CONTEXT.md's MTA dispatch section.
 */

import { parseCampaignFromFeedbackId } from '../intelligence/campaignComplaintRate.js';
import type { AttemptCtx } from './types.js';
import type { DispatchEffect } from './effects.js';
import { outcomeEventBase } from './outcomeEvent.js';
import type { DispatchOutcome } from './outcomeClassification.js';
import { primarySendingDomain } from '../intelligence/gmailBulkSender.js';
import {
	isVolumePressureCategory,
	pressureAdjustedDelayMs,
} from '../intelligence/warmingProviderPolicy.js';
import { isMailboxRefusal } from '../intelligence/mailboxRefusal.js';
import { applyDeliveryDomainPolicy } from './outcomeDeliveryDomain.js';
import { escalatedRetryDelayMs } from './retryEscalation.js';
import { classifiedResponseEffect } from './outcomeClassifiedResponse.js';
import {
	circuitBreakerEffect,
	metricsEffect,
	terminalBounceEffects,
} from './outcomeTerminalBounce.js';

export { classifyResult } from './outcomeClassification.js';
export type { DispatchOutcome } from './outcomeClassification.js';

/**
 * The reducer's return type. `effects` runs through `applyEffects`;
 * `defer` (when present) tells the GroupMQ adapter how to re-enqueue.
 */
export interface OutcomeReduction {
	effects: DispatchEffect[];
	defer: { delayMs: number; reason: string } | undefined;
}

/**
 * Pure reducer — given an outcome and the attempt's ctx, returns the
 * effects to apply and the optional defer instruction.
 *
 * Tests assert against the returned data structure — no mocking of Redis,
 * metrics, logger, or fetch is required to verify the reducer's correctness.
 */
export function reduce(outcome: DispatchOutcome, ctx: AttemptCtx): OutcomeReduction {
	let reduction: OutcomeReduction;
	switch (outcome.kind) {
		case 'delivered':
			reduction = reduceDelivered(outcome, ctx);
			break;
		case 'hard_bounce':
			reduction = reduceHardBounce(outcome, ctx);
			break;
		case 'deferred':
			reduction = reduceDeferred(outcome, ctx);
			break;
		case 'soft_bounce':
			reduction = reduceSoftBounce(outcome, ctx);
			break;
		case 'ambiguous':
			reduction = reduceAmbiguous(outcome, ctx);
			break;
	}
	if (refusedEveryConnection(outcome)) {
		reduction = {
			...reduction,
			effects: [...reduction.effects, { kind: 'domain_failure_record', domain: ctx.domain }],
		};
	}
	return applyDeliveryDomainPolicy(reduction, ctx);
}

/**
 * Whether the domain refused our connections as a whole. The MX loop moves on
 * to the next host after a greeting or EHLO reply, so a result that still
 * carries one of those phases means every host answered that way. It feeds the
 * same per-domain connection backoff a refused TCP connect feeds, or the next
 * message for the domain would dial straight back in.
 */
function refusedEveryConnection(outcome: DispatchOutcome): boolean {
	return (
		(outcome.kind === 'hard_bounce' || outcome.kind === 'deferred') &&
		(outcome.smtpPhase === 'greeting' || outcome.smtpPhase === 'ehlo')
	);
}

function reduceDelivered(
	outcome: Extract<DispatchOutcome, { kind: 'delivered' }>,
	ctx: AttemptCtx
): OutcomeReduction {
	const { job, ip, domain } = ctx;
	const { throttleKey, providerKey } = ctx.destination;
	const sendingPrimaryDomain = primarySendingDomain(job.dkimDomain);
	// Per-campaign complaint rate needs a denominator: bump the campaign's
	// delivered counter when the job carries a campaign-stream `Feedback-ID`.
	const campaignId = parseCampaignFromFeedbackId(feedbackIdHeader(job.headers));
	return {
		effects: [
			{ kind: 'domain_throttle_success', ip, throttleKey, providerKey },
			circuitBreakerEffect(ctx, 'delivered'),
			...(campaignId
				? [{ kind: 'campaign_delivery_record', campaignId } as const satisfies DispatchEffect]
				: []),
			{
				kind: 'smtp_response',
				domain,
				smtpCode: outcome.smtpCode,
				enhancedCode: outcome.enhancedCode,
			},
			{
				kind: 'warming_record',
				ip,
				result: 'send',
				reservation: job.routingLease?.warmingReservation,
				providerKey,
				pool: ctx.pool,
				utcDate: ctx.utcDate,
			},
			metricsEffect(ctx, 'delivered'),
			{ kind: 'domain_failure_clear', domain },
			{
				kind: 'log_delivery_event',
				event: {
					...outcomeEventBase(ctx),
					status: 'delivered',
					smtpCode: outcome.smtpCode,
					smtpResponse: outcome.smtpResponse,
				},
			},
			{
				kind: 'notify_convex',
				event: {
					event: 'sent',
					messageId: job.messageId,
					organizationId: job.organizationId,
					recipient: job.to,
					destinationProvider: providerKey,
					...(sendingPrimaryDomain ? { primarySendingDomain: sendingPrimaryDomain } : {}),
					remoteMessageId: outcome.remoteMessageId,
					timestamp: Date.now(),
				},
			},
		],
		defer: undefined,
	};
}

/**
 * A 5xx the receiver answered with, or a synthetic permanent refusal (no MX, a
 * Null MX, no SMTPUTF8). Terminal: no defer, and the recipient is suppressed
 * unless the refusal was about our sending identity (`terminalBounceEffects`).
 * The `bounced` event carries the receiver's text verbatim, and the classified
 * category goes out beside it on `smtp.classified`, so a `550 5.7.1` block
 * counts toward the ramp's block clause.
 */
function reduceHardBounce(
	outcome: Extract<DispatchOutcome, { kind: 'hard_bounce' }>,
	ctx: AttemptCtx
): OutcomeReduction {
	return { effects: terminalBounceEffects(ctx, outcome, outcome.error), defer: undefined };
}

function reduceDeferred(
	outcome: Extract<DispatchOutcome, { kind: 'deferred' }>,
	ctx: AttemptCtx
): OutcomeReduction {
	// The SMTP classifier (smtpClassifier.ts) distinguishes transient 4xx
	// deferrals (greylisting, rate limiting, mailbox full) from 4xx responses
	// that are permanent for this message (policy/content rejection — RFC 6647,
	// RFC 5321 §4.2.1). Re-deferring a non-retryable response just loops the
	// job back into the queue until it exhausts attempts and lands in the
	// dead-letter — never delivered, never suppressed. When the classifier says
	// `retryable: false`, drop the message terminally (no defer) and treat it
	// as a hard bounce so the domain state is updated correctly.
	if (!outcome.classification.retryable) {
		return reduceNonRetryableDeferral(outcome, ctx);
	}
	const { ip, domain } = ctx;
	const { throttleKey, providerKey } = ctx.destination;
	// Deferral-aware retry: while this destination provider is signalling volume
	// pressure on this IP, the classifier's suggested backoff is lengthened and
	// the verdict is fed to the per-provider warming cap gate.
	const volumePressure = isVolumePressureCategory(outcome.classification.category);
	const deferDelayMs = escalatedRetryDelayMs(
		pressureAdjustedDelayMs(outcome.classification.suggestedDelayMs, ctx.providerVolumePressure),
		ctx.job.remoteDeferrals ?? 0
	);
	// Everything a deferral teaches about the provider, the domain or our IP. A
	// refusal about one mailbox teaches none of it, and because the message is
	// retried for days it would teach it again on every attempt. The warm-up
	// deferral rate is included: it judges how receivers take mail from our IP.
	const mailboxRefusal = isMailboxRefusal(outcome);
	const senderSignals: DispatchEffect[] = mailboxRefusal
		? []
		: [
				{ kind: 'domain_throttle_defer', ip, throttleKey, providerKey },
				{
					kind: 'smtp_response',
					domain,
					smtpCode: outcome.smtpCode,
					enhancedCode: outcome.enhancedCode,
				},
				{ kind: 'warming_record', ip, result: 'deferral', providerKey, utcDate: ctx.utcDate },
				...(volumePressure
					? [
							{
								kind: 'warming_provider_pressure',
								ip,
								providerKey,
								utcDate: ctx.utcDate,
							} as const satisfies DispatchEffect,
						]
					: []),
			];
	return {
		effects: [
			...senderSignals,
			// The provider's `deferred` count feeds the `persistent_defers` signal,
			// which can move all its mail onto the relay (`routes/ipReputation.ts`).
			metricsEffect(ctx, mailboxRefusal ? 'error' : 'deferred'),
			{
				kind: 'log_delivery_event',
				event: {
					...outcomeEventBase(ctx),
					status: 'deferred',
					smtpCode: outcome.smtpCode,
					smtpResponse: outcome.error,
					category: outcome.classification.category,
					annotation: outcome.classification.annotation,
				},
			},
			// THE DENOMINATOR of the ramp's block clause: an observation about what the
			// receiver said, and no send-state change. See `outcomeClassifiedResponse.ts`.
			classifiedResponseEffect(outcome, ctx),
		],
		defer: {
			delayMs: deferDelayMs,
			reason: `SMTP deferral (${outcome.classification.category}): ${outcome.error}`,
		},
	};
}

/**
 * Terminal handling for a 4xx that the classifier marked non-retryable
 * (`policy_rejected` / `content_rejected`, or an unrecognised 5xx that surfaced
 * via the deferred path). It emits the hard bounce's effect list
 * (`terminalBounceEffects`): no defer, and report the failure as a hard bounce
 * so the message stops cycling toward the dead-letter queue (RFC 5321 §4.2.1 —
 * a 4xx is "transient" by code class, but the classifier knows this particular
 * response will never succeed for this message). Only the `bounced` message
 * text differs. A content or policy verdict is about our sending identity, so it
 * keeps the recipient.
 */
function reduceNonRetryableDeferral(
	outcome: Extract<DispatchOutcome, { kind: 'deferred' }>,
	ctx: AttemptCtx
): OutcomeReduction {
	return {
		effects: terminalBounceEffects(
			ctx,
			outcome,
			`Non-retryable SMTP deferral (${outcome.classification.category}): ${outcome.error}`
		),
		defer: undefined,
	};
}

function reduceSoftBounce(
	outcome: Extract<DispatchOutcome, { kind: 'soft_bounce' }>,
	ctx: AttemptCtx
): OutcomeReduction {
	const { ip, domain } = ctx;
	const { providerKey } = ctx.destination;
	return {
		effects: [
			circuitBreakerEffect(ctx, 'bounced'),
			{ kind: 'warming_record', ip, result: 'bounce', providerKey, utcDate: ctx.utcDate },
			{ kind: 'domain_failure_record', domain },
			metricsEffect(ctx, 'error'),
			{
				kind: 'log_delivery_event',
				event: {
					...outcomeEventBase(ctx),
					status: 'failed',
					smtpResponse: outcome.error,
				},
			},
		],
		defer: {
			delayMs: escalatedRetryDelayMs(60_000, ctx.job.remoteDeferrals ?? 0),
			reason: `Soft bounce: ${outcome.error}`,
		},
	};
}

/**
 * Terminal handling for the post-DATA ambiguous drop (AMBIGUOUS_TIMEOUT, W8).
 *
 * The body — and possibly the terminating dot — was already on the wire when the
 * connection dropped with no server reply, so the receiver MAY have accepted the
 * message. We therefore MUST NOT:
 *  - requeue / try the next MX (`defer: undefined`) — a retry risks a double
 *    delivery (this is the W8 property established in round 1);
 *  - suppress the recipient — the address is very likely valid and delivery may
 *    have succeeded (unlike `reduceHardBounce`);
 *  - fabricate a 5xx `smtp_response` — there was no reply, so recording a
 *    synthetic 550 would poison per-domain SMTP-response intelligence (W7/W8);
 *  - penalise reputation — no `circuit_breaker_outcome: 'bounced'`, no
 *    `domain_throttle_reject`, no `warming_record: 'bounce'`, no bounced Convex
 *    notification. A transient TCP reset is not evidence of a bad recipient.
 *
 * We record a neutral, observable terminal event (delivery log + an `error`
 * metric) AND notify Convex with a terminal, non-bounce `failed` status so the
 * message row leaves "sending" and reaches a terminal state (there is no
 * per-message reconciliation cron to sweep it otherwise). The `failed` event is
 * distinct from `bounced`: Convex maps it to the terminal `failed` send status
 * WITHOUT recipient suppression, so a transient TCP reset after the terminating
 * dot never lands a likely-valid address on the blocklist.
 */
function reduceAmbiguous(
	outcome: Extract<DispatchOutcome, { kind: 'ambiguous' }>,
	ctx: AttemptCtx
): OutcomeReduction {
	const { job } = ctx;
	return {
		effects: [
			metricsEffect(ctx, 'error'),
			{
				kind: 'log_delivery_event',
				event: {
					...outcomeEventBase(ctx),
					status: 'failed',
					smtpResponse: outcome.error,
					reason: 'ambiguous_post_data',
				},
			},
			// Terminal, non-bounce notification: moves the message row out of
			// "sending" to the terminal `failed` status. Deliberately NOT `bounced`
			// (no suppress_recipient, no reputation penalty) — the receiver may have
			// accepted the message and the address is very likely valid.
			{
				kind: 'notify_convex',
				event: {
					event: 'failed',
					messageId: job.messageId,
					organizationId: job.organizationId,
					message: `Ambiguous post-DATA drop: ${outcome.error}`,
					severity: 'warning',
					timestamp: Date.now(),
				},
			},
		],
		defer: undefined,
	};
}

/**
 * Case-insensitive lookup of the `Feedback-ID` header value off the job's
 * optional headers. The composer emits it as `Feedback-ID`, but tolerate any
 * case so the campaign-delivery counter isn't silently lost on a casing drift.
 */
function feedbackIdHeader(headers: Record<string, string> | undefined): string | undefined {
	if (!headers) return undefined;
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === 'feedback-id') return value;
	}
	return undefined;
}
