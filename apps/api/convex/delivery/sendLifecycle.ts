import { v } from 'convex/values';
import type { MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { internal } from '../_generated/api';
import {
	lifecycleFor,
	reduceBounced,
	reduceClicked,
	reduceComplained,
	reduceDelivered,
	reduceFailed,
	reduceCancelled,
	reduceOpened,
	reduceSent,
	type EmailSendDoc,
	type ReducerResult,
	type SendRef,
	type SendStatus,
	type TransactionalSendDoc,
	type TransitionInput,
	type TransitionOutcome,
} from './sendLifecycle/reducers';
import { applyEffects, type Effect } from './sendLifecycle/effects';
import {
	hasOutboundAttemptEvidence,
	queuedTerminalSendAccountingEffects,
	transitionOutcomeEffects,
} from './sendLifecycle/outcomeAccounting';
import {
	canAttributeRemoteAcceptance,
	reduceDeliveryObservation,
	type DeliveryObservationResult,
} from './sendLifecycle/deliveryObservation';
import {
	contactEmailOf,
	loadSend,
	resolveProviderMessageId,
	resolveRecipientContact,
	senderDomainFor,
} from './sendLifecycle/lookups';
import { withoutTestSendEffects } from './sendLifecycle/types';
import { recordsEngagementAfterFeedback } from './sendLifecycle/engagementActivity';
import { refuse } from '../lib/lifecycle';
import { finalizeSendSource } from './sendLifecycle/sourceFinalization';
import { applyProviderFeedback } from './sendCompletionFailures';
import { OWN_ARM_TRANSPORT_KIND } from '../lib/sendProviders/strategies/adaptive_mix';
import { bounceCauseValidator, bounceTypeValidator } from '../lib/literalValidators';
import { openAgentValidator } from './automatedOpens';
import { clickAgentValidator } from './automatedClicks';

// ============================================================================
// Send lifecycle — the single writer of `emailSends.status` and
// `transactionalSends.status`. See CONTEXT.md "Send lifecycle" for the domain
// vocabulary (Send, SendRef, Send status).
//
// This file is the DISPATCHER + the public mutation surface. The state graph,
// the 7 pure reducers and the legal-edges DAG live in `./sendLifecycle/reducers`
// (no `ctx`, directly unit-testable); the effect runner lives in
// `./sendLifecycle/effects`; the DB lookups (load/resolve/provenance) live in
// `./sendLifecycle/lookups`; the volume-denominator and deliverability-outcome
// effects of a transition live in `./sendLifecycle/outcomeAccounting`.
// Splitting per CONVENTIONS.md "Split only above ~500 LOC" — the
// reducer/runner boundary that already existed conceptually is now a file
// boundary.
//
// Public surface:
//   - transition({ send, transition })                — worker / direct path
//   - transitionByProviderMessageId({ providerMessageId, transition })
//                                                    — webhook path; resolves
//                                                       SendRef internally
//
// Both go through the same dispatcher. Reducers are pure-ish and return
// { patch, effects, applied } — the runner is the only place that touches the
// DB and the scheduler.
// ============================================================================

// Re-exported for external type consumers (`webhooks/dispatcher.ts` imports
// `TransitionOutcome` from this module path; the generated function paths stay
// `internal.delivery.sendLifecycle.*`).
export type {
	SendKind,
	SendRef,
	SendStatus,
	TransitionInput,
	TransitionOutcome,
} from './sendLifecycle/reducers';

// ─── Validators ─────────────────────────────────────────────────────────────

const sendRefValidator = v.union(
	v.object({ kind: v.literal('campaign'), id: v.id('emailSends') }),
	v.object({
		kind: v.literal('transactional'),
		id: v.id('transactionalSends'),
	})
);

const transitionInputValidator = v.union(
	v.object({
		to: v.literal('sent'),
		at: v.number(),
		providerMessageId: v.string(),
		providerType: v.optional(v.string()),
	}),
	v.object({
		to: v.literal('failed'),
		at: v.number(),
		errorMessage: v.string(),
		errorCode: v.string(),
	}),
	v.object({ to: v.literal('cancelled'), at: v.number() }),
	v.object({ to: v.literal('delivered'), at: v.number() }),
	v.object({ to: v.literal('opened'), at: v.number(), agent: v.optional(openAgentValidator) }),
	v.object({
		to: v.literal('clicked'),
		at: v.number(),
		url: v.string(),
		agent: v.optional(clickAgentValidator),
	}),
	v.object({
		to: v.literal('bounced'),
		at: v.number(),
		bounceType: bounceTypeValidator,
		bounceCause: v.optional(bounceCauseValidator),
		bounceMessage: v.optional(v.string()),
	}),
	v.object({ to: v.literal('complained'), at: v.number() })
);

// ─── Dispatcher — the one place that fans transition kinds to reducers ─────

async function dispatch(
	ctx: MutationCtx,
	ref: SendRef,
	input: TransitionInput,
	options: { allowQueuedMtaTerminal?: boolean; isCompletionCheckedByCaller?: boolean } = {}
): Promise<TransitionOutcome> {
	const send = await loadSend(ctx, ref);
	if (!send) return { ok: false, reason: 'send_not_found' };

	if (input.to === 'cancelled' && ref.kind !== 'campaign') {
		return { ok: false, reason: 'invalid_for_kind' };
	}

	const from = send.status as SendStatus;
	// `lifecycleFor` applies the soft-bounce exception: a soft-bounced row is
	// non-terminal (it may harden or draw a complaint), so its legal set is
	// `{bounced, complained}` rather than the empty static `bounced` set.
	const lifecycle = lifecycleFor(send);
	const isBoundQueuedMtaTerminal =
		options.allowQueuedMtaTerminal === true &&
		from === 'queued' &&
		send.providerType === OWN_ARM_TRANSPORT_KIND &&
		(input.to === 'bounced' || input.to === 'complained' || input.to === 'failed');
	const isDeliveryEvidence =
		input.to === 'delivered' ||
		input.to === 'opened' ||
		input.to === 'clicked' ||
		input.to === 'complained';
	// A late accepted-delivery event remains attributable when its authenticated
	// event time precedes a terminal transition. Arrival order never controls the
	// denominator; persisted terminal timestamps do.
	const isAttributableRemoteAcceptance =
		input.to === 'delivered' && canAttributeRemoteAcceptance(send, input.at);
	// A reader open or click on a soft-bounced or complained row is recorded as
	// engagement without moving the status (the reducers keep the status
	// and gate the first-open effects). A hard-bounced row stays refused. See
	// `./sendLifecycle/engagementActivity` for why.
	const isEngagementAfterFeedback =
		(input.to === 'opened' || input.to === 'clicked') && recordsEngagementAfterFeedback(send);

	// Self-loops: `opened` / `clicked` re-fire as counter-only `recorded`
	// events, and `bounced → bounced` re-fire is routed to the reducer (which
	// decides duplicate vs. a soft-bounce counter bump vs. a soft → hard
	// hardening). All other self-loops report `duplicate` via the reducer; the
	// reducer also detects from === to and returns the duplicate outcome — so
	// the core's self-loop allowance is exactly what this machine wants.
	//
	// The three sanctioned edges below are legal on grounds the graph cannot
	// express: an MTA-bound `queued` row going terminal, a late but
	// attributable remote acceptance, and reader engagement after feedback.
	// Terminal states still get a distinct reason for observability.
	const verdict = lifecycle.classify(from, input.to, {
		isSanctionedEdge:
			isBoundQueuedMtaTerminal || isAttributableRemoteAcceptance || isEngagementAfterFeedback,
	});
	if (verdict.kind === 'refused') {
		return refuse(verdict);
	}

	let deliveryObservation: DeliveryObservationResult = {
		patch: {},
		effects: [],
		isNewObservation: false,
	};
	let deliverySenderDomain: string | undefined;
	if (isDeliveryEvidence && send.deliveredAt === undefined) {
		deliverySenderDomain = await senderDomainFor(ctx, send, ref);
		const recipientContact = await resolveRecipientContact(ctx, send);
		const observationSend =
			isBoundQueuedMtaTerminal && input.to === 'complained'
				? ({ ...send, status: 'sent' } as typeof send)
				: send;
		deliveryObservation = reduceDeliveryObservation(
			observationSend,
			input.at,
			ref,
			deliverySenderDomain,
			recipientContact,
			{ keepsSoftBounceCount: isEngagementAfterFeedback }
		);
	}

	let result: ReducerResult;
	switch (input.to) {
		case 'sent': {
			const senderDomain = await senderDomainFor(ctx, send, ref);
			result = reduceSent(send, input, ref, senderDomain);
			break;
		}
		case 'failed':
			result = reduceFailed(send, input, ref);
			break;
		case 'cancelled':
			result = reduceCancelled(send as EmailSendDoc, input);
			break;
		case 'delivered': {
			result = reduceDelivered(send, input);
			break;
		}
		case 'opened':
			result = reduceOpened(send, input, ref);
			break;
		case 'clicked':
			result = reduceClicked(send, input, ref);
			break;
		case 'bounced': {
			const senderDomain = await senderDomainFor(ctx, send, ref);
			const recipientContact = await resolveRecipientContact(ctx, send);
			result = reduceBounced(
				send,
				input,
				ref,
				contactEmailOf(send),
				senderDomain,
				recipientContact
			);
			break;
		}
		case 'complained': {
			const senderDomain = deliverySenderDomain ?? (await senderDomainFor(ctx, send, ref));
			result = reduceComplained(send, input, ref, contactEmailOf(send), senderDomain);
			break;
		}
	}

	// Volume denominator and deliverability outcome — see
	// `./sendLifecycle/outcomeAccounting`. Appended to the SAME effect list the
	// reducers produced, so both inherit the duplicate suppression and the
	// test-send stripping below.
	const queuedTerminalSendAccounting: Effect[] =
		isBoundQueuedMtaTerminal && result.applied !== 'duplicate' && hasOutboundAttemptEvidence(input)
			? await queuedTerminalSendAccountingEffects(ctx, {
					send,
					ref,
					input,
					senderDomain: deliverySenderDomain,
				})
			: [];
	const outcomeEffects = transitionOutcomeEffects(ref, input);

	result = withoutTestSendEffects(send, ref, {
		...result,
		patch: { ...deliveryObservation.patch, ...result.patch },
		effects: [
			...queuedTerminalSendAccounting,
			...deliveryObservation.effects,
			...result.effects,
			...outcomeEffects,
		],
		applied:
			deliveryObservation.isNewObservation && result.applied === 'duplicate'
				? 'recorded'
				: result.applied,
	});

	if (Object.keys(result.patch).length > 0) {
		// Per-kind narrowing for the patch call — Convex's patch signature is
		// table-specific.
		if (ref.kind === 'campaign') {
			await ctx.db.patch(ref.id, result.patch as Partial<EmailSendDoc>);
		} else {
			await ctx.db.patch(ref.id, result.patch as Partial<TransactionalSendDoc>);
		}
	}

	if (result.applied !== 'duplicate') {
		await applyEffects(ctx, result.effects);

		// Close the record the Send was carrying: the inbound message an agent
		// reply answers, or a team follow-up (./sendLifecycle/sourceFinalization).
		await finalizeSendSource(ctx, ref, send, input);

		// ── Post-send OUTCOME signal (graduated-autonomy learning) ──
		// A bounce or complaint on any agent reply (auto-sent OR human-approved)
		// is unambiguous negative feedback for the category/sender it was sent
		// under — a bad recipient address or spam complaint is a real negative
		// regardless of who pressed send — so record it for every agent_reply so
		// real-world delivery outcomes tune autonomy, not just the shrinking
		// human-reviewed subset (see agent/outcomeFeedback.ts). Fail-soft:
		// scheduled out-of-band so a learning-loop failure can never roll back
		// the delivery state transition. Only for genuinely new transitions.
		if ((input.to === 'bounced' || input.to === 'complained') && ref.kind === 'transactional') {
			const tSend = send as TransactionalSendDoc;
			if (tSend.kind === 'agent_reply' && tSend.inboundMessageId) {
				await ctx.scheduler.runAfter(0, internal.autonomy.outcome.recordOutcomeFeedback, {
					inboundMessageId: tSend.inboundMessageId,
					signal: input.to === 'bounced' ? 'bounce' : 'complaint',
				});
			}
		}

		// Reconcile at the authoritative lifecycle edge, including terminal MTA
		// webhooks that arrive after the workpool's intake callback returned.
		if (ref.kind === 'campaign' && from === 'queued' && !options.isCompletionCheckedByCaller) {
			await ctx.runMutation(internal.campaigns.lifecycle.reconcileCampaignCompletion, {
				campaignId: (send as EmailSendDoc).campaignId,
			});
		}
	}

	return {
		ok: true,
		applied: result.applied,
		from: result.from,
		to: result.to,
		contactEmail: contactEmailOf(send),
	};
}

/**
 * `transition` for a commit that is already inside a mutation (the tracking
 * endpoints spend their rate-limit token and record the event in one). A batch
 * over one campaign's sends passes `isCompletionCheckedByCaller` and checks once
 * at its end: the check reads the whole campaign row, archived HTML included.
 */
export async function applySendTransition(
	ctx: MutationCtx,
	ref: SendRef,
	input: TransitionInput,
	options: { isCompletionCheckedByCaller?: boolean } = {}
): Promise<TransitionOutcome> {
	return await dispatch(ctx, ref, input, options);
}

// ─── Public mutations ───────────────────────────────────────────────────────

/**
 * Apply a state transition to a Send identified by SendRef. The only writer
 * of `emailSends.status` and `transactionalSends.status`.
 *
 * Atomic with: row patch, kind-specific side effects (blocklist, campaign
 * stats, contact activity, content-scan feedback) and customer-webhook
 * fanout scheduling. The scheduled fanout commits or rolls back with this
 * mutation.
 *
 * Duplicate / illegal / terminal / kind-mismatched transitions are reported
 * via TransitionOutcome — never thrown. Webhook adapters must not 5xx.
 */
export const transition = internalMutation({
	args: { send: sendRefValidator, transition: transitionInputValidator },
	handler: async (ctx, args): Promise<TransitionOutcome> => {
		return await applySendTransition(ctx, args.send, args.transition);
	},
});

/**
 * Same as `transition`, but the caller has a `providerMessageId` (from a
 * provider webhook) rather than a SendRef. Resolves the SendRef internally
 * (scanning emailSends first, then transactionalSends).
 *
 * Returns `{ ok: false, reason: 'send_not_found' }` for unknown ids — webhook
 * retries for sends that no longer exist should ack quietly.
 */
export const transitionByProviderMessageId = internalMutation({
	args: {
		providerMessageId: v.string(),
		transition: transitionInputValidator,
	},
	handler: async (ctx, args): Promise<TransitionOutcome> => {
		const ref = await resolveProviderMessageId(ctx, args.providerMessageId);
		if (!ref) return { ok: false, reason: 'send_not_found' };
		// A Send whose completion threw is still `queued` with this id stamped on
		// it: replay the completion first, and park the event if it still cannot
		// land.
		return await applyProviderFeedback(ctx, ref, args.transition, () =>
			dispatch(ctx, ref, args.transition)
		);
	},
});

/** Bind the deterministic MTA identity before crossing the network boundary. */
export const bindMtaProviderIdentity = internalMutation({
	args: { send: sendRefValidator, providerMessageId: v.string() },
	handler: async (ctx, args) => {
		const send = await loadSend(ctx, args.send);
		if (!send) return { ok: false as const, reason: 'send_not_found' as const };
		if (
			send.providerType === OWN_ARM_TRANSPORT_KIND &&
			send.providerMessageId &&
			send.providerMessageId !== args.providerMessageId
		) {
			return { ok: false as const, reason: 'identity_conflict' as const };
		}
		if (send.status !== 'queued') {
			return { ok: false as const, reason: 'terminal' as const };
		}
		if (!send.providerMessageId || send.providerType !== OWN_ARM_TRANSPORT_KIND) {
			await ctx.db.patch(args.send.id, {
				providerMessageId: args.providerMessageId,
				providerType: OWN_ARM_TRANSPORT_KIND,
			});
		}
		return { ok: true as const };
	},
});

/**
 * Apply a terminal result our OWN MTA authenticated to the Send it names.
 *
 * Attribution is the EXACT `providerMessageId` match below: the id an MTA
 * report carries is the one it was bound to (direct MX) or the one a signed
 * VERP token decoded to (a bounce our own bounce server accepted). A send that
 * has since been re-dispatched carries a different id and is not matched.
 *
 * Deliberately NOT restricted to the own arm. A relay send stamped with our
 * VERP envelope sender produces DSNs that land on OUR bounce server, so the MTA
 * reports them exactly like a direct-MX bounce — while the Send row still
 * records the transport it actually left through (`smtp`). Requiring the row to
 * say `mta` dropped every one of those bounces as `send_not_found`, which is
 * precisely the measurement bias the relay VERP stamp exists to remove.
 *
 * The queued-terminal relaxation stays MTA-only: only the direct-MX path binds
 * a provisional identity while the row is still `queued`, so only it can
 * legitimately go `queued → bounced` without an intervening `sent`.
 */
export const transitionMtaByProviderMessageId = internalMutation({
	args: {
		providerMessageId: v.string(),
		transition: transitionInputValidator,
		// Set by the send completion's own terminal call, which must not replay
		// the record it is itself being replayed from.
		isCompletionCall: v.optional(v.boolean()),
	},
	handler: async (ctx, args): Promise<TransitionOutcome> => {
		const ref = await resolveProviderMessageId(ctx, args.providerMessageId);
		if (!ref) return { ok: false, reason: 'send_not_found' };
		const send = await loadSend(ctx, ref);
		if (!send || send.providerMessageId !== args.providerMessageId) {
			return { ok: false, reason: 'send_not_found' };
		}
		const apply = async () =>
			await dispatch(ctx, ref, args.transition, {
				// Read after any replay: the completion may have moved the row.
				allowQueuedMtaTerminal: (await loadSend(ctx, ref))?.providerType === OWN_ARM_TRANSPORT_KIND,
			});
		if (args.isCompletionCall === true) return await apply();
		// An SMTP relay's DSN reaches our own bounce server and lands here, so a
		// relay Send whose completion threw needs the same replay and parking as
		// the provider webhooks.
		return await applyProviderFeedback(ctx, ref, args.transition, apply);
	},
});

/** Atomically record an MTA's remote SMTP acceptance as sent then delivered. */
export const recordMtaRemoteAcceptance = internalMutation({
	args: { providerMessageId: v.string(), at: v.number() },
	handler: async (ctx, args): Promise<TransitionOutcome> => {
		const ref = await resolveProviderMessageId(ctx, args.providerMessageId);
		if (!ref) return { ok: false, reason: 'send_not_found' };
		const send = await loadSend(ctx, ref);
		if (
			!send ||
			send.providerType !== OWN_ARM_TRANSPORT_KIND ||
			send.providerMessageId !== args.providerMessageId
		) {
			return { ok: false, reason: 'send_not_found' };
		}
		await dispatch(ctx, ref, {
			to: 'sent',
			at: args.at,
			providerMessageId: args.providerMessageId,
			providerType: 'mta',
		});
		// Delivery evidence can arrive after a later bounce/failure. The delivered
		// reducer owns timestamp attribution in that case; never let the synthetic
		// sent edge suppress an otherwise attributable observation.
		return await dispatch(ctx, ref, { to: 'delivered', at: args.at });
	},
});
