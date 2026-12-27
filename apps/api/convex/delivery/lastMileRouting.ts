'use node';

import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';
import type { DeliveryDomain, GovernedMessageType } from '@owlat/shared';
import type { MtaIpPool, SendProviderKind } from '../lib/sendProviders';
import { resolveMtaRoutingDecision } from '../lib/sendProviders/mta';
import { OWN_ARM_TRANSPORT_KIND } from '../lib/sendProviders/strategies/adaptive_mix';
import { isRelayTransportKind } from './relayConfiguration';
import type { ResolvedRoute } from '../lib/sendProviders/routing';
import type { resolveLastMileRoutePlanFromDb } from '../lib/sendProviders/route';
import { transportEnvOptional } from '../lib/sendProviders/transportEnv';
import { defaultSendTransportId, resolveSendTransport } from '../lib/sendProviders/transports';
import { selectSendProviderKind } from '../lib/sendProviders/types';
import { LOCAL_DEFER_MS } from '../lib/sendProviders/errors';
import {
	deferralOf,
	fallbackReasonOf,
	POLICY_HOLD_RETRY_MS,
	routeAroundOutage,
	routeToFallback,
} from './fallbackRouting';
import type { DeliveryHold } from './workerOutcome';

interface LastMileInput {
	messageType: GovernedMessageType;
	to: string;
	from: string;
	providerType?: string;
	ipPool?: string;
	organizationId?: string;
	idempotencyKey: string;
	workAttemptId: string;
	routingReentryToken: string;
	startedAt: number;
	deliveryDomain: DeliveryDomain;
	mtaReconciliation?: boolean;
	/**
	 * The durable Send id. Passed to route resolution so an `adaptive_mix` cell
	 * dispatches on the arm the enqueue transaction RECORDED for this recipient,
	 * instead of a second, independently-taken decision.
	 */
	sendId?: string;
	/** Log-only `x-owlat-correlation` id for the MTA decision call. */
	correlationId?: string;
}

interface LastMileRoutingReady {
	kind: 'ready';
	providerKind: SendProviderKind;
	route: ResolvedRoute | null;
	organizationId: string;
	routingLease?: string;
	/**
	 * Whether the mail server was offered to hand this message back when it has no
	 * room. The lease holds the same answer, and `/send` refuses a lease that does
	 * not match the request, so this is carried and never worked out again.
	 */
	allowWarmupOverflow?: boolean;
	/**
	 * The return-path host a relay send may stamp as its VERP envelope sender,
	 * so a bounce the relay generates reaches our own bounce server. Carried on
	 * the routing result because the routing query already resolved it — the
	 * send path must not grow a second round trip per message. `undefined`
	 * unless the transport is PROVEN to honour a custom return path AND the From
	 * domain's return-path host authorises it.
	 */
	relayReturnPathHost?: string | undefined;
	/**
	 * The From domain is owed a DKIM signature by the built-in MTA; see
	 * `delivery/dkimSignatureRequirement.ts`. Answered by the same routing query.
	 */
	requireDkimSignature?: boolean;
	/** Campaigns have used up their part of this relay's 24 hour quota. */
	isRelayQuotaUsed?: boolean;
}

export interface LastMileRoutingDeferred {
	kind: 'defer';
	retryAfterMs: number;
	/**
	 * A hold rather than routing churn: a deliberate safety pause (an open
	 * org-wide circuit, an unverified relay identity) or an MTA we cannot reach.
	 * The routing attempt cap exists to bound churn, so a hold must not consume
	 * one — eight 60-second attempts would terminalize the send about seven
	 * minutes in, well inside a single signal's own freshness window or a
	 * container restart, which is the destruction the hold exists to prevent.
	 * Held sends are bounded by the four-day delivery deadline.
	 */
	hold?: DeliveryHold;
	/**
	 * WHOSE FACT THIS DEFERRAL IS — gate 2's numerator, and the
	 * reason this field is REQUIRED rather than defaulted: a new defer site that
	 * forgot to answer would quietly pick a side.
	 *
	 * `governed` — the MTA's routing governance declined to carry this message on
	 * what it knows about the SENDING IDENTITY: an open safety circuit, no warmed
	 * IP, an open breaker with no relay to catch the overflow. That is a statement
	 * about whether this identity can get mail out, which is what gate 2 measures
	 * and what may halt a cell.
	 *
	 * `local` — this deployment's own machinery: a deliberate policy hold, the
	 * idempotency reconciliation wait, an unconfigured or unreachable decision
	 * endpoint, a warm-up cap we set ourselves, and the MTA reporting any Redis
	 * failure while taking the lease. Our own infrastructure is `local` wherever it
	 * runs, and an ANSWER from the MTA is not automatically `governed` — only an
	 * answer about the identity is. Counting these would let a forty-minute outage
	 * on our own side push a cell past the 25% halt line — share to the floor,
	 * cooldown, and the graduation pin revoked — for a fault no receiver ever saw.
	 */
	origin: 'governed' | 'local';
}

type LastMileRoutingResult = LastMileRoutingReady | LastMileRoutingDeferred;

/**
 * A reconciliation attempt exists because an earlier `POST /send` may already
 * have committed MTA work whose response was lost. Only the owned-MTA path can
 * resolve that ambiguity — the MTA deduplicates on the reused `workAttemptId`.
 * Any other transport would transmit a second copy of a message the MTA may
 * already be delivering, and a relay carries no idempotency key at all. Every
 * non-owned outcome must therefore defer until the owned path can answer.
 */
function withReconciliationSafety(
	result: LastMileRoutingResult,
	mtaReconciliation: boolean | undefined
): LastMileRoutingResult {
	if (!mtaReconciliation) return result;
	if (result.kind === 'ready' && result.providerKind !== OWN_ARM_TRANSPORT_KIND) {
		// OUR OWN IDEMPOTENCY WAIT, not the receiver's answer: nothing about this
		// identity's standing has been observed, so it is not gate 2's evidence.
		return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
	}
	return result;
}

/** Resolve current recipient routing and the MTA's authoritative safety lease. */
export async function resolveLastMileRouting(
	ctx: ActionCtx,
	input: LastMileInput
): Promise<LastMileRoutingResult> {
	const plan = await ctx.runQuery(internal.lib.sendProviders.route.resolveLastMileRoutePlan, {
		messageType: input.messageType,
		to: input.to,
		from: input.from,
		...(input.sendId !== undefined ? { sendId: input.sendId } : {}),
	});
	const result = await routeFromPlan(ctx, input, plan);
	if (result.kind !== 'ready') return result;
	return {
		...result,
		...(plan.requireDkimSignature ? { requireDkimSignature: true } : {}),
		...(plan.usedUpRelays?.includes(result.providerKind) ? { isRelayQuotaUsed: true } : {}),
	};
}

type LastMileRoutePlan = Awaited<ReturnType<typeof resolveLastMileRoutePlanFromDb>>;

async function routeFromPlan(
	ctx: ActionCtx,
	input: LastMileInput,
	plan: LastMileRoutePlan
): Promise<LastMileRoutingResult> {
	// An open org-wide safety circuit, or a fallback whose relay identity is
	// unverified, is a "not right now" — holding keeps the message alive until
	// the deadline instead of burning every in-flight send the moment a safety
	// signal trips. The code is logged because it is the operator's only clue
	// as to why mail paused.
	if (plan.deferralCode) {
		console.warn(`[lastMileRouting] holding delivery: ${plan.deferralCode}`);
		return {
			kind: 'defer',
			retryAfterMs: POLICY_HOLD_RETRY_MS,
			hold: 'routing_policy',
			// The deployment pausing itself. It already does not consume a routing
			// attempt for that reason; for the same reason it is not a 4xx.
			origin: 'local',
		};
	}
	let route = plan.route;
	let providerKind = selectSendProviderKind(route?.providerType ?? input.providerType);
	if (!providerKind) {
		throw new Error(
			'No delivery provider configured: set EMAIL_PROVIDER (and its credentials) or a provider route before sending.'
		);
	}
	const organizationId =
		input.organizationId ??
		(await ctx.runQuery(internal.campaigns.sendQueries.getSingletonOrganizationId, {}));
	if (!organizationId)
		throw new Error('Delivery safety decision requires an organization identity.');
	if (!plan.isMtaGoverned) {
		return withReconciliationSafety(
			{
				kind: 'ready',
				providerKind,
				route,
				organizationId,
				relayReturnPathHost: plan.relayReturnPathHost,
			},
			input.mtaReconciliation
		);
	}
	// Convex snapshots are authoritative for IP/DNSBL/persistent-defer routing.
	// Only a breaker route is eligible for an MTA half-open recovery probe.
	if (route?.deliverabilityReason && route.deliverabilityReason !== 'breaker_open') {
		return withReconciliationSafety(
			{
				kind: 'ready',
				providerKind,
				route,
				organizationId,
				relayReturnPathHost: plan.relayReturnPathHost,
			},
			input.mtaReconciliation
		);
	}
	// The governed last mile leases from — and sends through — the DEFAULT MTA
	// transport. Reading its configuration through the record keeps the gate and
	// the lease pointed at the same instance.
	const mtaTransport = resolveSendTransport(defaultSendTransportId(OWN_ARM_TRANSPORT_KIND));
	if (
		!transportEnvOptional(mtaTransport, 'MTA_API_URL') ||
		!transportEnvOptional(mtaTransport, 'MTA_API_KEY')
	) {
		// Unconfigured on our side — a fault, not a verdict about this identity.
		return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
	}
	const baseProviderKind = selectSendProviderKind(
		plan.baseRoute?.providerType ?? input.providerType
	);
	if (!baseProviderKind) {
		throw new Error('Owned-MTA routing has no configured base transport.');
	}
	if (input.mtaReconciliation && baseProviderKind !== OWN_ARM_TRANSPORT_KIND) {
		return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
	}

	// A reconciliation asks for our own server and nothing else: it has to post the
	// same attempt again to learn whether the first one arrived.
	const fallback = input.mtaReconciliation ? undefined : plan.fallback;
	const allowWarmupOverflow = fallback?.takesOverflow === true;
	const decision = await resolveMtaRoutingDecision(
		mtaTransport,
		{
			messageId: input.idempotencyKey,
			workAttemptId: input.workAttemptId,
			routingReentryToken: input.routingReentryToken,
			startedAt: input.startedAt,
			deliveryDomain: input.deliveryDomain,
			messageType: input.messageType,
			organizationId,
			recipient: input.to,
			from: input.from,
			candidateProvider: baseProviderKind === OWN_ARM_TRANSPORT_KIND ? 'mta' : 'relay',
			ipPool: (plan.baseRoute?.ipPool ?? input.ipPool) as MtaIpPool | undefined,
			allowWarmupOverflow,
			requireProviderProbe: route?.deliverabilityReason === 'breaker_open',
		},
		input.correlationId,
		[
			...(allowWarmupOverflow ? (['sending_limit'] as const) : []),
			...(fallback?.isUsable ? (['no_owned_ip'] as const) : []),
		]
	);
	if (decision.kind === 'defer') {
		// Nothing was decided and no MTA work exists for this message, so both waiting
		// and the fallback are safe.
		const around =
			decision.isUnreachable && fallback?.isUsable ? await routeAroundOutage(ctx, input) : null;
		return around
			? {
					kind: 'ready',
					...around,
					organizationId,
					relayReturnPathHost: plan.relayReturnPathHost,
				}
			: deferralOf(decision, input.startedAt, Date.now());
	}
	if (decision.kind === 'mta') {
		if (baseProviderKind !== OWN_ARM_TRANSPORT_KIND) {
			throw new Error('MTA returned an owned route for a relay-only candidate.');
		}
		if (route?.deliverabilityReason === 'breaker_open' && !decision.isProviderProbe) {
			return withReconciliationSafety(
				{
					kind: 'ready',
					providerKind,
					route,
					organizationId,
					relayReturnPathHost: plan.relayReturnPathHost,
				},
				input.mtaReconciliation
			);
		}
		return {
			kind: 'ready',
			providerKind: OWN_ARM_TRANSPORT_KIND,
			route: plan.baseRoute,
			organizationId,
			routingLease: decision.leaseToken,
			allowWarmupOverflow,
			relayReturnPathHost: plan.relayReturnPathHost,
		};
	}
	if (input.mtaReconciliation) {
		return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
	}
	// GO FIND A RELAY, unless the route already put us on one. The second half of
	// this gate asks `isRelayTransportKind`, the sanctioned relay definition
	// (`delivery/relayConfiguration.ts`), and never `route?.providerType !== 'ses'`:
	// SES is not the only relay `setRoute` saves, and an identically-configured
	// Mandrill / bring-your-own-SMTP / plugin relay must not fall through to
	// re-resolving a governed relay route it is already on, with
	// `forceRelayReason` — two relays, one configuration, two code paths, told
	// apart by name.
	if (baseProviderKind === OWN_ARM_TRANSPORT_KIND && !isRelayTransportKind(route?.providerType)) {
		const relay = await routeToFallback(ctx, input, fallbackReasonOf(decision.reason));
		if (!('providerKind' in relay)) return relay;
		route = relay.route;
		providerKind = relay.providerKind;
	}
	// The warm-up-overflow / breaker-open relay fallback resolved above carries
	// most relay traffic during a ramp, so it is the LAST route that may drop the
	// VERP envelope sender: without it those bounces land at the relay and the
	// arm reads artificially clean.
	return withReconciliationSafety(
		{
			kind: 'ready',
			providerKind,
			route,
			organizationId,
			relayReturnPathHost: plan.relayReturnPathHost,
		},
		input.mtaReconciliation
	);
}
