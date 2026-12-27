import { defineLifecycle, type LifecycleEdgeSpec, type LifecycleGraph } from '../../lib/lifecycle';
import { automatedOpenReason } from '../automatedOpens';
import { automatedClickReason } from '../automatedClicks';
import { abVariantOf } from './abVariantStats';
import { transportOutcomeEffect, type Effect } from './effects';
import { readerEngagementActivity } from './engagementActivity';
import { reduceAutomatedClick, reduceAutomatedOpen } from './automatedEngagement';
import {
	contactEmailOf,
	mailStreamOf,
	nonCampaignActivityProvenance,
	sendIdentityOf,
} from './lookups';
import { SKIPPED_RECIPIENT_ERROR_CODES } from '../sendCompletionDecision';
import { sendTimeEngagementEffects, sendTimeGroupOf } from './sendTimeEffects';
import type {
	EmailSendDoc,
	ReducerResult,
	SendRef,
	SendStatus,
	TransactionalSendDoc,
	TransitionInput,
} from './types';

// ============================================================================
// Send lifecycle — pure reducers + the legal-edges graph.
//
// Each reducer takes the loaded Send + the typed transition args and returns a
// ReducerResult ({ patch, effects, applied, from, to }). Reducers do NOT touch
// the DB or the scheduler — the runner (`applyEffects` in ./effects) applies
// the patch and dispatches effects. This is the internal seam: pure reducers,
// observable patch+effects output. Because nothing here imports `ctx`, the
// reducers are directly unit-testable.
//
// This file holds the legal-edges DAG + the lifecycle reducers
// (sent/failed/delivered/opened/clicked). The two deliverability-feedback
// reducers (bounced/complained) live in ./feedbackReducers to keep both files
// under the ~500 LOC cap; they are re-exported below so the whole reducer
// family is importable from this one path. Shared types live in ./types.
//
// See CONTEXT.md "Send lifecycle" for the domain vocabulary (Send, SendRef,
// Send status). The state graph here mirrors the CONTEXT.md "Send status"
// section exactly — do not change one without the other.
// ============================================================================

// Re-export the shared types + the feedback reducers so callers and unit tests
// import the entire reducer family (+ its vocabulary) from `./reducers`.
export type {
	SendKind,
	SendRef,
	SendStatus,
	TransitionInput,
	TransitionOutcome,
	EmailSendDoc,
	TransactionalSendDoc,
	ReducerResult,
} from './types';
export { reduceBounced, reduceComplained } from './feedbackReducers';

// ─── Legal-edges graph ──────────────────────────────────────────────────────
//
// Source-of-truth for the lifecycle DAG. Mirrors CONTEXT.md "Send status"
// exactly. Declares, per current status, the legal next statuses
// (status-changing edges). `opened` and `clicked` self-loops (re-firing the
// same event) are handled by the reducer as `recorded` outcomes, not status
// changes.
//
// `bounced` is terminal ONLY for a HARD bounce. A SOFT bounce also lands in
// `bounced` (with `bounceType: 'soft'`) but is NON-terminal: the same Send may
// later receive a hard bounce or a complaint on the same address, which must be
// recorded — not rejected as `terminal` and lost. Terminality is therefore
// computed by `lifecycleFor(send)` (which reads `bounceType`), not by the
// static spec alone.
//
// The graph and the dispatcher preamble that reads it live in the generic
// lifecycle core (`lib/lifecycle.ts`); the reducers below stay here.

const SEND_EDGE_SPEC: LifecycleEdgeSpec<SendStatus> = {
	queued: ['sent', 'failed', 'cancelled'],
	sent: ['failed', 'delivered', 'opened', 'clicked', 'bounced', 'complained'],
	failed: [],
	delivered: ['opened', 'clicked', 'bounced', 'complained'],
	opened: ['clicked', 'bounced', 'complained'],
	clicked: ['bounced', 'complained'],
	bounced: [],
	complained: [],
	cancelled: [],
};

export const SEND_LIFECYCLE = defineLifecycle<SendStatus>(SEND_EDGE_SPEC, {
	reportsTerminalRefusals: true,
});

// Outgoing edges from a soft-bounced row: it may harden (a later hard bounce)
// or draw a complaint. A soft → soft re-report is handled as a `recorded`
// self-loop by `reduceBounced` (counter bump, no status change). Only the
// `bounced` from-state differs from the static spec — the overlay is selected
// solely for rows already sitting in `bounced`.
const SOFT_BOUNCED_SEND_LIFECYCLE = defineLifecycle<SendStatus>(
	{ ...SEND_EDGE_SPEC, bounced: ['bounced', 'complained'] },
	{ reportsTerminalRefusals: true }
);

// Effective lifecycle graph for a loaded Send, accounting for the soft-bounce
// exception above. All non-`bounced` states use the static spec.
export function lifecycleFor(
	send: EmailSendDoc | TransactionalSendDoc
): LifecycleGraph<SendStatus> {
	const from = send.status as SendStatus;
	if (from === 'bounced' && send.bounceType === 'soft') {
		return SOFT_BOUNCED_SEND_LIFECYCLE;
	}
	return SEND_LIFECYCLE;
}

// Effective legal-edge set for a loaded Send — the from-state's targets in the
// graph `lifecycleFor` selects.
export function legalEdgesFor(send: EmailSendDoc | TransactionalSendDoc): ReadonlySet<SendStatus> {
	return lifecycleFor(send).legalTargets(send.status as SendStatus);
}

// Transactional sends pre-create in `queued` and walk
// `queued → sent` / `queued → failed` through this lifecycle the same way
// campaign sends do — the historical CAMPAIGN_ONLY_TARGETS guard is gone.

// ─── Reducers ───────────────────────────────────────────────────────────────

export function reduceSent(
	send: EmailSendDoc | TransactionalSendDoc,
	args: Extract<TransitionInput, { to: 'sent' }>,
	ref: SendRef,
	senderDomain: string | undefined
): ReducerResult {
	const from = send.status as SendStatus;
	if (from === 'sent') {
		return {
			patch: {},
			effects: [],
			applied: 'duplicate',
			from,
			to: 'sent',
		};
	}
	const effects: Effect[] = [];

	// Campaign-only counter bump. Transactional has no per-template `sent`
	// counter — the global `instanceSettings.transactionalSendCount` was the
	// old proxy and is no longer wired (queue-time creation will own that
	// counter).
	if (ref.kind === 'campaign') {
		effects.push({
			kind: 'campaign_stats_sent',
			campaignId: (send as EmailSendDoc).campaignId,
			isFallback: args.fallbackReason !== undefined,
			...abVariantOf(send, ref),
		});
	}

	// Daily roll-up — both kinds. The Dashboard summary card reads the
	// last 30 of these rows; the pre-roll-up shape did `.collect()` and
	// `.take(5000)` on every subscriber.
	effects.push({ kind: 'daily_stats_bump', field: 'sent', at: args.at });

	// Sending-reputation `send` event (deployment + sending-domain scope). Both
	// kinds count toward reputation: bounce/complaint rates divide by this
	// `totalSent`, and the auto-enforce escalation needs the real denominator,
	// so every outbound — campaign or transactional — must be recorded here.
	effects.push({
		kind: 'reputation_update',
		eventType: 'send',
		domain: senderDomain,
		stream: mailStreamOf(send, ref),
	});

	// Customer webhook fires for both kinds; the identity names the send.
	effects.push({
		kind: 'customer_webhook',
		spec: {
			literal: 'email.sent',
			input: { email: contactEmailOf(send), identity: sendIdentityOf(send, ref), at: args.at },
		},
	});

	// Per-contact activity row (when we know which contact this dispatch
	// is for). Mirrors the existing email_bounced / email_complained
	// effects on the bounced / complained reducers.
	if (send.contactId) {
		effects.push({
			kind: 'contact_activity',
			literal: 'email_sent',
			contactId: send.contactId,
			metadata:
				ref.kind === 'campaign'
					? {
							campaignId: String((send as EmailSendDoc).campaignId),
							emailType: 'campaign',
							...((send as EmailSendDoc).personalizedSubject
								? {
										emailSubject: (send as EmailSendDoc).personalizedSubject,
									}
								: {}),
						}
					: {
							...nonCampaignActivityProvenance(send as TransactionalSendDoc),
							...((send as TransactionalSendDoc).subject
								? {
										emailSubject: (send as TransactionalSendDoc).subject,
									}
								: {}),
						},
			occurredAt: args.at,
		});
	}

	// Terminal worker outcome: drop attachment storage blobs that were
	// captured on the Send row at queue time. Only transactional Sends
	// carry attachmentStorageIds — campaign rows have no such field, so
	// the check is field-presence safe.
	const attachmentIds = (send as TransactionalSendDoc).attachmentStorageIds;
	if (attachmentIds && attachmentIds.length > 0) {
		effects.push({ kind: 'attachment_cleanup', storageIds: attachmentIds });
	}

	return {
		patch: {
			status: 'sent',
			sentAt: args.at,
			providerMessageId: args.providerMessageId,
			...(args.providerType ? { providerType: args.providerType } : {}),
			...(args.fallbackReason ? { fallbackReason: args.fallbackReason } : {}),
		},
		effects,
		applied: 'transitioned',
		from,
		to: 'sent',
	};
}

export function reduceFailed(
	send: EmailSendDoc | TransactionalSendDoc,
	args: Extract<TransitionInput, { to: 'failed' }>,
	ref: SendRef
): ReducerResult {
	const from = send.status as SendStatus;
	if (from === 'failed') {
		return {
			patch: {},
			effects: [],
			applied: 'duplicate',
			from,
			to: 'failed',
		};
	}
	const effects: Effect[] = [];
	if (ref.kind === 'campaign') {
		effects.push({
			kind: 'campaign_stats_failed',
			campaignId: (send as EmailSendDoc).campaignId,
		});
	}
	const attachmentIds = (send as TransactionalSendDoc).attachmentStorageIds;
	if (attachmentIds && attachmentIds.length > 0) {
		effects.push({ kind: 'attachment_cleanup', storageIds: attachmentIds });
	}
	// The one event a caller hears about a send that will never go out. The
	// duplicate arm above keeps it to once per send; a hold or a retry never
	// reaches this reducer, so it fires only on the terminal answer.
	//
	// A recipient skipped at dispatch (suppressed, unsubscribed, deleted), or an
	// automation email withdrawn because its automation was paused, is not
	// a delivery failure, and a campaign skips one per such recipient, so the
	// event would arrive by the thousand. Only a send the API accepted keeps it:
	// its caller was answered 202 and has no other signal that nothing went out.
	// Every skip stays on the send row and in the campaign report.
	const identity = sendIdentityOf(send, ref);
	if (identity.sendId !== null || !SKIPPED_RECIPIENT_ERROR_CODES.has(args.errorCode)) {
		effects.push({
			kind: 'customer_webhook',
			spec: {
				literal: 'email.failed',
				input: {
					email: contactEmailOf(send),
					identity,
					errorCode: args.errorCode,
					message: args.errorMessage,
					at: args.at,
				},
			},
		});
	}
	return {
		patch: {
			status: 'failed',
			failedAt: args.at,
			errorMessage: args.errorMessage,
			errorCode: args.errorCode,
		},
		effects,
		applied: 'transitioned',
		from,
		to: 'failed',
	};
}

/**
 * Mail withdrawn because a person cancelled the rest of its campaign. Nobody
 * failed: no failure is counted, and no `email.failed` goes out.
 */
export function reduceCancelled(
	send: EmailSendDoc,
	args: Extract<TransitionInput, { to: 'cancelled' }>
): ReducerResult {
	const from = send.status;
	if (from === 'cancelled') {
		return { patch: {}, effects: [], applied: 'duplicate', from, to: 'cancelled' };
	}
	return {
		patch: { status: 'cancelled', cancelledAt: args.at },
		effects: [{ kind: 'campaign_stats_cancelled', campaignId: send.campaignId }],
		applied: 'transitioned',
		from,
		to: 'cancelled',
	};
}

export function reduceDelivered(
	send: EmailSendDoc | TransactionalSendDoc,
	_args: Extract<TransitionInput, { to: 'delivered' }>
): ReducerResult {
	const from = send.status as SendStatus;
	// Delivery observation is independent from display status. Only `sent`
	// advances to `delivered`; late acceptance after open/click/complaint is an
	// attributable duplicate and must never regress the visible lifecycle.
	if (from !== 'sent') {
		return {
			patch: {},
			effects: [],
			applied: 'duplicate',
			from,
			to: 'delivered',
		};
	}
	return {
		patch: { status: 'delivered' },
		effects: [],
		applied: 'transitioned',
		from,
		to: 'delivered',
	};
}

export function reduceOpened(
	send: EmailSendDoc | TransactionalSendDoc,
	args: Extract<TransitionInput, { to: 'opened' }>,
	ref: SendRef
): ReducerResult {
	const from = send.status as SendStatus;

	// An automated fetch (Apple MPP proxy, security scanner, arrival prefetch)
	// is kept apart from reader opens: it bumps its own counter, never moves the
	// status and emits none of the open effects below. It is still delivery
	// evidence, which the dispatcher records before this reducer runs.
	if (automatedOpenReason({ agent: args.agent, at: args.at, sentAt: send.sentAt }) !== null) {
		return reduceAutomatedOpen(send, args, ref, from);
	}

	// `openedAt` marks the first reader open whatever the status (as read by
	// `sendEngagement.ts`). Soft-bounced and complained rows get it but keep their
	// status, so a re-open is not a first open again; a legacy `openCount`
	// without it means the same. Hard-bounced rows never get here, and complained
	// rows emit no contact activity (see ./engagementActivity).
	const isFirstOpen = !send.openedAt && !send.openCount;
	const patch: Record<string, unknown> = { openCount: (send.openCount ?? 0) + 1 };
	if (isFirstOpen) {
		patch['openedAt'] = args.at;
		if (from !== 'bounced' && from !== 'complained') patch['status'] = 'opened';
	}

	const effects: Effect[] = [];
	if (isFirstOpen && ref.kind === 'campaign') {
		effects.push({
			kind: 'campaign_stats_opened',
			campaignId: (send as EmailSendDoc).campaignId,
			at: args.at,
			...sendTimeGroupOf(send, ref, args.at),
			...abVariantOf(send, ref),
		});
		effects.push(...sendTimeEngagementEffects(send, ref, 'open', args.at, args.agent));
	}
	if (isFirstOpen) {
		// Unique opens — drives the dashboard openRate denominator.
		effects.push({ kind: 'daily_stats_bump', field: 'opened', at: args.at });
		// The per-cell, per-arm outcome counter is emitted from INSIDE
		// this uniqueness gate on purpose: it has to mean the same thing as the
		// dashboard counter one line above it. A re-fire (image prefetch reopens a
		// message several times) must not bump it, or the cell's open rate would
		// exceed 1.0 and disagree with the campaign dashboard over the same
		// traffic. Note this cannot be hoisted to the dispatcher and gated on
		// `applied === 'transitioned'`: a genuine FIRST open on an already-bounced
		// row does not move the status and would be silently under-counted.
		effects.push(transportOutcomeEffect(ref, 'opened', args.at));
		// Customer webhook — first open only; re-opens just bump openCount.
		effects.push({
			kind: 'customer_webhook',
			spec: {
				literal: 'email.opened',
				input: { email: contactEmailOf(send), identity: sendIdentityOf(send, ref), at: args.at },
			},
		});
		effects.push(...readerEngagementActivity(send, ref, args));
	}

	return {
		patch,
		effects,
		applied: isFirstOpen && patch['status'] === 'opened' ? 'transitioned' : 'recorded',
		from,
		to: 'opened',
	};
}

export function reduceClicked(
	send: EmailSendDoc | TransactionalSendDoc,
	args: Extract<TransitionInput, { to: 'clicked' }>,
	ref: SendRef
): ReducerResult {
	const from = send.status as SendStatus;

	// A link followed by a security gateway or link scanner is kept apart from
	// reader clicks, as automated opens are: its own counter, no status move,
	// no `clickedLinks` entry (the heatmap and A/B stats read those) and no
	// `email.clicked` webhook. It is still delivery evidence, which the
	// dispatcher records before this reducer runs.
	const previousClick = send.clickedLinks?.[send.clickedLinks.length - 1];
	if (
		automatedClickReason({
			agent: args.agent,
			at: args.at,
			url: args.url,
			sentAt: send.sentAt,
			previousClick,
		}) !== null
	) {
		return reduceAutomatedClick(send, args, ref, from);
	}

	const clickedLinks = [...(send.clickedLinks ?? []), { url: args.url, clickedAt: args.at }];
	// First-click marker, gated like `openedAt` in `reduceOpened`.
	const isFirstClick = !send.clickedAt && !send.clickedLinks?.length;
	const patch: Record<string, unknown> = { clickedLinks };
	if (isFirstClick) {
		patch['clickedAt'] = args.at;
		if (from !== 'bounced' && from !== 'complained') patch['status'] = 'clicked';
	}

	const effects: Effect[] = [];
	if (isFirstClick && ref.kind === 'campaign') {
		effects.push({
			kind: 'campaign_stats_clicked',
			campaignId: (send as EmailSendDoc).campaignId,
			at: args.at,
			...sendTimeGroupOf(send, ref, args.at),
			...abVariantOf(send, ref),
		});
		effects.push(...sendTimeEngagementEffects(send, ref, 'click', args.at));
	}
	if (isFirstClick) {
		// Unique clicks — drives the dashboard clickRate denominator.
		effects.push({ kind: 'daily_stats_bump', field: 'clicked', at: args.at });
		// Unique clicks here too — same reasoning as `reduceOpened`: the per-cell
		// outcome counter must agree with the dashboard counter beside it.
		effects.push(transportOutcomeEffect(ref, 'clicked', args.at));
		effects.push(...readerEngagementActivity(send, ref, args));
	}

	// Customer webhook — every click, not just the first: each carries its own
	// `url`, so subscribers receive one event per tracked-link click.
	effects.push({
		kind: 'customer_webhook',
		spec: {
			literal: 'email.clicked',
			input: {
				email: contactEmailOf(send),
				identity: sendIdentityOf(send, ref),
				url: args.url,
				at: args.at,
			},
		},
	});

	return {
		patch,
		effects,
		applied: isFirstClick && patch['status'] === 'clicked' ? 'transitioned' : 'recorded',
		from,
		to: 'clicked',
	};
}
