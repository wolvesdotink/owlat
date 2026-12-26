'use node';

import {
	admitGovernedRetry,
	nextGovernedAttempt,
	type DeliveryDomain,
	type GovernedMessageType,
	type GovernedRetryBudgetOptions,
} from '@owlat/shared';
import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';
import {
	acceptanceSemanticsFor,
	hasProviderFeedbackFor,
	messageIdSourceFor,
	preassignsProviderMessageId,
	takesCustodyOnAcceptance,
} from '../lib/sendProviders/catalog';
import { sendProviderDispatch } from '../lib/sendProviders/dispatch';
import {
	clampRetryAfterMs,
	EmailErrorCode,
	isRetryableErrorCode,
	LOCAL_DEFER_MS,
	namesUsedUpQuota,
	QUOTA_RETRY_AFTER_MS,
	RETRY_AFTER_MIN_MS,
} from '../lib/sendProviders/errors';
import { defaultSendTransportId } from '../lib/sendProviders/transports';
import { buildDispatchExtrasFor, type EmailSendParams } from '../lib/sendProviders';
import { resolveLastMileRouting } from './lastMileRouting';
import {
	normalizeEngagementScore,
	type WorkerEnvelopeInput,
	type WorkerRetryState,
} from './workerEnvelope';
import { heldRetryMs } from './sendRetryPlan';
import type { DeliveryHold, SendWorkerOutcome } from './workerOutcome';
import type { RelaySlot } from './relayPacing';
import type { Id } from '../_generated/dataModel';
import { recordSendResponseRefusal } from '../webhooks/providerSuppression';
import { mintCorrelationId } from '@owlat/shared/correlation';
import { logEvent, logWarn } from '../lib/runtimeLog';

/**
 * The durable reference this dispatch is bound to.
 *
 * `campaign` / `transactional` are countable Sends with a full lifecycle.
 * `seedProbe` is a deliverability shadow copy: durable (its probe-ledger
 * row), org-scoped and unique, but deliberately NOT a Send — no `emailSends`
 * row, no completion handler, no stat shard, no reputation event. It is
 * accepted here so the probe travels the IDENTICAL transport as the mail it
 * measures instead of a parallel one.
 */
export type DispatchRef =
	| { kind: 'campaign'; id: Id<'emailSends'> }
	| { kind: 'transactional'; id: Id<'transactionalSends'> }
	| { kind: 'seedProbe'; id: Id<'seedPlacementProbes'> };

interface GovernedDispatchRequest {
	envelopeInput: WorkerEnvelopeInput;
	deliveryDomain: DeliveryDomain;
	messageType: GovernedMessageType;
	to: string;
	from: string;
	replyTo?: string;
	providerType?: string;
	ipPool?: string;
	organizationId?: string;
	/**
	 * Recipient engagement score (0-100) carried on the send envelope. Stamped
	 * onto `MtaExtras` for the MTA's enqueue-time priority bands. `undefined`
	 * (unscored contact, or no contact at all) is OMITTED from the extras — it
	 * is not `0`, which would claim the recipient is cold.
	 */
	engagementScore?: number;
	/** See `DispatchExtrasInput.listUnsubscribeMailto`. */
	listUnsubscribeMailto?: boolean;
	sendRef?: DispatchRef;
	retryState?: WorkerRetryState;
	message: Omit<EmailSendParams, 'to' | 'from' | 'replyTo'>;
}

/**
 * What this boundary can answer, as the seam's own type.
 *
 * Four of the five arms in `delivery/workerOutcome.ts` are built here; the
 * fifth (`suppressed`) never reaches dispatch. Naming the shared union rather
 * than a private twin is what makes the worker's `returns` gate, this
 * function's return, and the completion callback's switch the same five cases.
 */
type GovernedDispatchResult = Exclude<SendWorkerOutcome, { kind: 'suppressed' }>;

function currentRetryState(
	retryState: WorkerRetryState | undefined,
	idempotencyKey: string
): WorkerRetryState {
	return {
		...retryState,
		attempt: retryState?.attempt ?? 1,
		startedAt: retryState?.startedAt ?? Date.now(),
		idempotencyKey,
	};
}

/**
 * The retry state the next governed attempt inherits.
 *
 * The attempt number comes from the shared budget module, so the ONE case that
 * spends no attempt — a deliberate policy hold — is stated in the same vocabulary
 * the cap checks read (`GovernedRetryBudgetOptions.isPolicyHold`), instead of being
 * an invisible skipped increment here.
 */
function nextRetryState(
	current: WorkerRetryState,
	options: GovernedRetryBudgetOptions = {}
): WorkerRetryState {
	return { ...current, attempt: nextGovernedAttempt(current.attempt, options) };
}

/**
 * The retry state a routing re-entry successor inherits.
 *
 * A successor is a NEW work attempt and must mint its own `workAttemptId`.
 * Inheriting the current one would make the successor's `POST /send` dedupe
 * against the intake receipt of the very job that surrendered ownership: the
 * MTA answers `deduplicated: true`, Convex records the Send as accepted for
 * delivery, and no MTA work exists — the Send waits `queued` for a terminal
 * webhook that can never arrive, and the message is never delivered.
 *
 * `acceptanceReconciliation` is dropped for the same reason it was set: it
 * marks acceptance as *unknown*, and a re-entry handoff always happens before
 * SMTP, which proves that attempt did not deliver. The successor is an
 * ordinary governed attempt again.
 *
 * Both the issued snapshot and the MTA-facing copy must use this, or the
 * callback digest stops matching.
 */
function reentryRetryState(current: WorkerRetryState): WorkerRetryState {
	const next = nextRetryState(current);
	return {
		attempt: next.attempt,
		startedAt: next.startedAt,
		idempotencyKey: next.idempotencyKey,
	};
}

/**
 * The idempotency key the first governed attempt for `sendRef` carries. A hold
 * before dispatch (the worker's suspension gate) hands the same key forward,
 * so the attempt that finally dispatches is the one this send always had.
 */
export function governedIdempotencyKey(sendRef: DispatchRef | undefined): string {
	return sendRef
		? `${sendRef.kind === 'seedProbe' ? 'probe' : 'send'}_${sendRef.id}`
		: `legacy_${crypto.randomUUID()}`;
}

/**
 * The relay's answer to a message it would have to refuse, asked beforehand
 * (`relayPacing.ts`). Pacing only saves refusals, so a failure to take a slot
 * (a write conflict under load) sends the message as if the account had no limits.
 */
async function takeRelaySlot(
	ctx: ActionCtx,
	providerType: string,
	messageType: GovernedMessageType
): Promise<RelaySlot> {
	try {
		return await ctx.runMutation(internal.delivery.relayPacing.takeSlot, {
			providerType,
			stream: messageType === 'campaign' ? 'campaign' : 'transactional',
		});
	} catch (error) {
		logWarn('relay slot could not be taken; sending unpaced', {
			providerType,
			error: error instanceof Error ? error.message : 'unknown',
		});
		return { kind: 'go', waitMs: 0 };
	}
}

/**
 * Resolve the authoritative last-mile route and dispatch one composed message.
 *
 * This boundary owns the stable idempotency key, governed routing lease, MTA
 * route extras, and both pre-dispatch and provider-side deferral shapes. The
 * worker remains responsible for suppression, composition, and attachments.
 */
export async function dispatchGovernedEmail(
	ctx: ActionCtx,
	request: GovernedDispatchRequest
): Promise<GovernedDispatchResult> {
	const idempotencyKey =
		request.retryState?.idempotencyKey ?? governedIdempotencyKey(request.sendRef);
	const retryState = currentRetryState(request.retryState, idempotencyKey);
	// BOTH BOUNDS, ONE PREDICATE, CAP FIRST. `attempt` is the ALREADY-INCREMENTED
	// successor number a re-entry handed us, so the cap refuses the ninth attempt
	// rather than the eighth. A message that is out of attempts AND out of time is
	// refused for the cap — the error an operator reads names the bound that was
	// hit first, which is why the two arms are still spelled separately here.
	const budget = admitGovernedRetry(retryState, Date.now());
	if (budget.attempts === 'attempt_capped') {
		throw new Error('Governed delivery retry limit exhausted.');
	}
	if (budget.deadline !== 'ok') {
		throw new Error('Governed delivery deadline expired.');
	}
	const organizationId =
		request.organizationId ??
		(await ctx.runQuery(internal.campaigns.sendQueries.getSingletonOrganizationId, {}));
	if (!organizationId)
		throw new Error('Delivery safety decision requires an organization identity.');
	if (!request.sendRef) throw new Error('Governed MTA delivery requires a durable Send reference.');
	const workAttemptId = retryState.workAttemptId ?? crypto.randomUUID();
	const snapshot = await ctx.runMutation(internal.delivery.routingReentry.issueSnapshot, {
		sendRef: request.sendRef,
		organizationId,
		messageId: idempotencyKey,
		workAttemptId,
		envelopeInput: request.envelopeInput,
		retryState: reentryRetryState(retryState),
	});
	// The Send row's own correlation id when the producer stored one (the
	// transactional API), else a fresh one for this attempt, so the MTA's lines
	// for it still join this action's. Log-only: it rides beside the envelope,
	// never inside it, so the re-entry digest and every key below ignore it.
	const correlationId = snapshot.correlationId ?? mintCorrelationId('dsp');
	const routing = await resolveLastMileRouting(ctx, {
		messageType: request.messageType,
		to: request.to,
		from: request.from,
		providerType: request.providerType,
		ipPool: request.ipPool,
		organizationId,
		idempotencyKey,
		workAttemptId,
		routingReentryToken: snapshot.token,
		startedAt: retryState.startedAt,
		deliveryDomain: request.deliveryDomain,
		mtaReconciliation: retryState.acceptanceReconciliation === true,
		// The recorded experiment row is keyed by this id: dispatching on the
		// arm it names is what keeps the measured denominators honest.
		sendId: request.sendRef.id,
		correlationId,
	});
	if (routing.kind === 'defer') {
		if (retryState.acceptanceReconciliation) {
			return {
				kind: 'acceptanceUnknown',
				providerMessageId: idempotencyKey,
				workAttemptId,
				startedAt: retryState.startedAt,
				envelopeInput: request.envelopeInput,
				retryState,
				retryAfterMs: routing.retryAfterMs,
			};
		}
		return {
			kind: 'deferred',
			retryAfterMs: routing.retryAfterMs,
			deferralOrigin: routing.origin,
			envelopeInput: request.envelopeInput,
			// The attempt cap bounds routing churn. A hold (a safety pause, an
			// unreachable MTA) is not churn: consuming attempts would terminalize
			// the send minutes into a wait that is meant to outlast them, so a held
			// message is bounded by the delivery deadline instead. The exemption is
			// NAMED (`isPolicyHold`) rather than expressed as a skipped increment, so
			// the cap checks downstream read it in the same vocabulary.
			retryState: nextRetryState(retryState, { isPolicyHold: routing.hold !== undefined }),
			// The cause rides along so a hold that outlives the deadline fails under
			// a code that names it.
			...(routing.hold !== undefined ? { hold: routing.hold } : {}),
		};
	}

	const { providerKind, route, routingLease, relayReturnPathHost, requireDkimSignature } = routing;
	// A CAPABILITY, NOT A KIND. Both facts below are declared by the
	// transport's catalog entry, so a new provider kind never edits this file:
	//   · does its provider message id exist before the send (ours, not theirs)?
	//   · does a successful dispatch mean CUSTODY rather than delivery?
	// Both halves are read the same way — the catalog's own predicate applied to
	// the catalog's own declaration — so neither question is ever spelled as a
	// bare comparison here, and a second consumer joins by calling the same pair.
	const providerMessageIdIsPreassigned = preassignsProviderMessageId(
		messageIdSourceFor(providerKind)
	);
	const transportTakesCustody = takesCustodyOnAcceptance(acceptanceSemanticsFor(providerKind));
	// Only a transport whose message id we minted ourselves can have an identity
	// bound BEFORE the network crossing — for anyone else the id does not exist
	// until the response carries it. Binding early is what lets a webhook that
	// races the send response still be attributed to this Send.
	//
	// A seed probe has no Send row to bind a provider identity to — binding is
	// the Send lifecycle's job, and a probe deliberately has no lifecycle.
	if (providerMessageIdIsPreassigned && request.sendRef.kind !== 'seedProbe') {
		const binding = await ctx.runMutation(internal.delivery.sendLifecycle.bindMtaProviderIdentity, {
			send: request.sendRef,
			providerMessageId: idempotencyKey,
		});
		// THE LAST MTA-NAMED STRING HERE, AND IT IS NAMED FOR THE MUTATION ABOVE,
		// NOT FOR THE KIND: an operator who greps `bindMtaProviderIdentity` finds
		// this throw and vice versa. It moves WITH that rename — item 2 of the
		// PREREQUISITES note on `AcceptanceSemantics` in
		// `packages/shared/src/sendProviderCatalogTypes.ts`, which is what a second kind declaring
		// `messageIdSource: 'idempotency-key'` must do before it can reach this
		// line at all. Renaming the string on its own would break that grep and
		// still leave the mutation stamping the own arm's kind onto the Send.
		if (!binding.ok) throw new Error(`Unable to bind MTA provider identity: ${binding.reason}`);
	}
	const engagementScore = normalizeEngagementScore(request.engagementScore);
	// The facts, not the shape: this boundary states what it knows about the send
	// and the provider module turns that into its own typed extras. No branch on
	// which provider — a new kind adds an adapter, never a case here.
	const extras = buildDispatchExtrasFor(providerKind, {
		idempotencyKey,
		workAttemptId,
		organizationId,
		messageType: request.messageType,
		deliveryDomain: request.deliveryDomain,
		routingReentryToken: snapshot.token,
		routingReentry: {
			envelopeInput: request.envelopeInput,
			// Must equal the snapshot's retryState above — the callback digest
			// covers it.
			retryState: reentryRetryState(retryState),
		},
		routingLease,
		ipPool: route?.ipPool ?? request.ipPool,
		warmupOverflowEnabled: route?.warmupOverflowEnabled,
		engagementScore,
		relayReturnPathHost,
		requireDkimSignature,
		...(request.listUnsubscribeMailto === true ? { listUnsubscribeMailto: true } : {}),
		correlationId,
	});
	// Not a routing attempt: the delivery deadline alone bounds the wait.
	const transportHold = (wait: {
		readonly hold: DeliveryHold;
		readonly retryAfterMs: number | undefined;
		readonly providerType?: string;
	}): GovernedDispatchResult => ({
		...wait,
		kind: 'deferred',
		retryAfterMs: Math.max(
			heldRetryMs(retryState.startedAt, Date.now()),
			clampRetryAfterMs(wait.retryAfterMs, RETRY_AFTER_MIN_MS)
		),
		deferralOrigin: 'local',
		envelopeInput: request.envelopeInput,
		retryState: nextRetryState(retryState, { isPolicyHold: true }),
	});
	if (!transportTakesCustody) {
		const slot = await takeRelaySlot(ctx, providerKind, request.messageType);
		if (slot.kind === 'hold') {
			return transportHold({
				hold: slot.reason === 'quota' ? 'relay_quota_used' : 'relay_throttled',
				retryAfterMs: slot.reason === 'quota' ? QUOTA_RETRY_AFTER_MS : slot.retryAfterMs,
				providerType: providerKind,
			});
		}
		if (slot.waitMs > 0) await new Promise((resolve) => setTimeout(resolve, slot.waitMs));
	}
	const dispatched = await sendProviderDispatch(
		ctx,
		// The SAME instance the routing pass graded for return-path capability.
		defaultSendTransportId(providerKind),
		{
			to: request.to,
			from: request.from,
			replyTo: request.replyTo,
			...request.message,
		},
		extras
	);
	logEvent(
		'delivery.dispatch.completed',
		{
			orgId: organizationId,
			sendId: request.sendRef.id,
			workAttemptId,
			messageId: idempotencyKey,
			correlationId,
			durationMs: dispatched.latencyMs,
			outcome: dispatched.result.success ? 'accepted' : 'refused',
			detail: {
				providerType: dispatched.providerType,
				errorCode: dispatched.result.success ? undefined : dispatched.result.errorCode,
			},
		},
		dispatched.result.success ? 'info' : 'warn'
	);

	if (dispatched.result.success) {
		return {
			kind: 'accepted',
			// A pre-assigned id is authoritative over whatever the response
			// carried: a deduplicated MTA intake answers a sentinel id, and
			// recording that would orphan the Send from every later report.
			providerMessageId: providerMessageIdIsPreassigned ? idempotencyKey : dispatched.result.id,
			providerType: dispatched.providerType,
			sendLatencyMs: dispatched.latencyMs,
			// STATED, NOT IMPLIED BY ABSENCE. A required boolean, not whether
			// this key is PRESENT, says which of the two meanings of "accepted"
			// this was, and cannot be forgotten.
			isCustodyHandoff: transportTakesCustody,
		};
	}
	// A refusal of a REPLAY says nothing about the attempt it replays: the MTA
	// refuses while it cannot reach its Redis, which holds the receipt, and while
	// its queue is full and the first post is still being queued.
	const isAcceptanceOpen =
		dispatched.result.acceptanceUnknown === true ||
		(retryState.acceptanceReconciliation === true && dispatched.result.notAccepted === true);
	if (transportTakesCustody && isAcceptanceOpen) {
		// RE-ASKABLE, BY DECLARATION. A transport that takes custody under an
		// idempotency key we minted answers the same question twice without
		// mailing anyone twice, so the ambiguity is resolved by replaying the
		// attempt rather than by guessing. Decided ahead of every deferral below:
		// those re-enter as new work, which the MTA would not deduplicate.
		return {
			kind: 'acceptanceUnknown',
			providerMessageId: idempotencyKey,
			workAttemptId,
			startedAt: retryState.startedAt,
			envelopeInput: request.envelopeInput,
			retryState: {
				...retryState,
				workAttemptId,
				acceptanceReconciliation: true,
			},
			retryAfterMs: dispatched.result.retryAfterMs ?? heldRetryMs(retryState.startedAt, Date.now()),
		};
	}
	if (
		dispatched.result.errorCode === 'ROUTING_DEFERRED' ||
		dispatched.result.errorCode === 'ROUTING_LEASE_UNREADABLE' ||
		dispatched.result.errorCode === 'FILES_NOT_ACCEPTED_YET'
	) {
		return {
			kind: 'deferred',
			retryAfterMs: dispatched.result.retryAfterMs ?? LOCAL_DEFER_MS,
			// TWO 409s, ONE WAIT, TWO DIFFERENT CLAIMS. `ROUTING_DEFERRED` is the MTA
			// revalidating its own lease at enqueue and withdrawing it — an aged-out
			// or no-longer-binding decision, an open breaker, an IP whose eligibility
			// moved — which is governance ABOUT THIS IDENTITY and gate 2's to count.
			// `ROUTING_LEASE_UNREADABLE` is the MTA failing to read back a record it
			// wrote: our own storage, no receiver involved, `local` by the same rule
			// `MTA_DEFER_REASON_ORIGIN` applies to `lease_persistence` on the decision
			// endpoint. The message waits the same either way; only the counting
			// differs, so a lease-store outage cannot walk a cell towards gate
			// 2's 25% halt.
			deferralOrigin: dispatched.result.errorCode === 'ROUTING_DEFERRED' ? 'governed' : 'local',
			envelopeInput: request.envelopeInput,
			// Files wait for an MTA update or for room in its store, which other mail
			// can fill for days. Counting attempts would fail the message within
			// hours, so the delivery deadline alone bounds this wait.
			retryState: nextRetryState(retryState, {
				isPolicyHold: dispatched.result.errorCode === 'FILES_NOT_ACCEPTED_YET',
			}),
		};
	}
	if (dispatched.result.notAccepted && isRetryableErrorCode(dispatched.result.errorCode)) {
		// THE TRANSPORT SAID "NOT NOW", and provably holds no copy. A hold rather than
		// churn: a daily quota or a full MTA queue frees up over hours, which eight
		// attempts would not outlast, so the delivery deadline is the bound. The
		// next attempt resolves its route afresh, so a failover route can move it to
		// a healthy relay.
		//
		// `local`, never `governed`: the operator's relay account or mail server ran
		// into its own limit. No receiver judged this identity, so gate 2 must not
		// count it.
		const [throttled, unavailable] = transportTakesCustody
			? (['mta_busy', 'mta_unreachable'] as const)
			: ([
					namesUsedUpQuota(dispatched.result.errorMessage) ? 'relay_quota_used' : 'relay_throttled',
					'relay_unavailable',
				] as const);
		return transportHold({
			hold: dispatched.result.errorCode === EmailErrorCode.RATE_LIMIT ? throttled : unavailable,
			retryAfterMs: dispatched.result.retryAfterMs,
			...(transportTakesCustody ? {} : { providerType: dispatched.providerType }),
		});
	}
	if (dispatched.result.acceptanceUnknown) {
		// A CAPABILITY, NOT A KIND LIST. The question a park is waiting on is
		// "could this transport still tell us what happened?", and the catalog
		// already answers it (`hasProviderFeedback`). A transport with no feedback
		// channel — a bring-your-own SMTP relay — has nothing to wait for, so its
		// ambiguity falls through to the throw below exactly as it does today.
		//
		// NOT A DEFERRAL, and deliberately not routed through one. An ambiguous
		// timeout is our own request outcome going missing, not a receiver holding
		// the message: borrowing the deferral shape would re-enqueue the send — a
		// blind retry on an ambiguous timeout is exactly what we never do — and
		// would put a non-observation into
		// `transportOutcomes.deferred`, whose two writers already measure from
		// different points on the delivery path (see the ruler-asymmetry note in
		// `delivery/deferralOutcome.ts`). Gate 2's numerator stays untouched here.
		if (hasProviderFeedbackFor(providerKind)) {
			return {
				kind: 'awaitingFeedback',
				providerType: dispatched.providerType,
				startedAt: retryState.startedAt,
				retryState,
			};
		}
	}

	// A provider that refused the address off its own suppression list said so
	// in this response; mirrored before the send fails. A seed probe's
	// address is one of our seed mailboxes and is never suppressed.
	if (request.sendRef.kind !== 'seedProbe') {
		await recordSendResponseRefusal(ctx, {
			result: dispatched.result,
			providerType: dispatched.providerType,
			recipient: request.to,
		});
	}
	throw new Error(dispatched.result.errorMessage || 'Unknown email sending error');
}
