/**
 * Send route resolution (read seam).
 *
 * Single place that reads the provider-route config + provider-health
 * snapshots from the DB and runs the pure `resolveRoute` dispatcher. Both
 * the action send paths (via the `resolveSendRouteOrHold` internal query) and the
 * transactional intake mutation (via the `resolveSendRouteFromDb` helper,
 * reading in-transaction through `ctx.db`) share this so the lookup +
 * health-map + fallback sequence lives in one spot.
 */

import { v } from 'convex/values';
import { internalQuery, type MutationCtx, type QueryCtx } from '../../_generated/server';
import type { Doc } from '../../_generated/dataModel';
import {
	resolveRoute,
	DeliverabilityRouteError,
	GlobalDeliveryCircuitOpenError,
	type ProviderRouteConfig,
	type ProviderHealthStatus,
	type ResolvedRoute,
	type DeliverabilityRouteInput,
} from './routing';
import type { MixContext } from './strategies';
import { isShareSplitRoute } from './shareSplit';
import {
	mixContextFor,
	resolveAddressCell,
	type PrecomputedRouteInputs,
	type SendRouteAddressContext,
} from './routeMixContext';
import { deliverabilityInput } from './routeDeliverabilityInput';
import { relaysWithoutCampaignRoom } from './accountLimits';
import { routableHealthStatus } from './health';
import { relayReturnPathHostFor } from '../../delivery/relayReturnPath';
import { isDkimSignatureRequired } from '../../delivery/dkimSignatureRequirement';
import { isProbeDecidedReturnPathKind, SEND_PROVIDER_CATALOG } from './catalog';
import { routeCarriesOwnArm } from './fallbackEligibility';
import { OWN_ARM_TRANSPORT_KIND } from './strategies/adaptive_mix';
import type { SendProviderKind } from './types';
import { messageTypeValidator } from '../convexValidators';
import {
	candidateSendProviderKinds,
	readySendProviderKinds,
	type MessageType,
} from './routeInputs';

// `MessageType` lives in `routeInputs.ts` — the module that holds what BOTH
// resolvers read — and `messageTypeValidator` in `lib/convexValidators.ts`
// (the schema derives from the same one). Both are re-exported here for
// existing importers, so the health-free cell seam never needs an import edge
// to this module.
export { messageTypeValidator, type MessageType };

// `SendRouteAddressContext` lives next to the identity it extends, in
// `routeMixContext.ts`, so the deliverability-input module can name it without
// an import edge back to this one. Re-exported here for existing importers.
export type { SendRouteAddressContext };

/**
 * The one candidate kind whose envelope-sender control is decided by a PROBE
 * rather than by the catalog (`yes` stamps its own VERP, `no` owns the envelope
 * sender and would never honour ours). `null` when this route has none.
 *
 * Iterates the CATALOG rather than the candidate set so the answer does not
 * depend on the order an operator happened to list providers in, and asks the
 * catalog's own predicate so this gate and the probe sweep can never disagree
 * about what is probe-decided.
 */
function probeableCandidateKind(
	candidateKinds: ReadonlySet<SendProviderKind>
): SendProviderKind | null {
	for (const entry of SEND_PROVIDER_CATALOG) {
		if (isProbeDecidedReturnPathKind(entry.kind) && candidateKinds.has(entry.kind)) {
			return entry.kind;
		}
	}
	return null;
}

/**
 * Everything the READ half of route resolution yields: the route row, the
 * provider-health snapshots mapped to the strategy-facing shape, and the
 * readiness verdict for every candidate provider kind. Callers that need more
 * than the selected route — the campaign warming-cap gate needs the row and
 * the readiness set too — load this once and select from it, instead of
 * re-reading `providerRoutes` and re-running `isSendProviderReady`, which would
 * double the OCC read set they carry inside `schedule`.
 */
export type SendRouteFacts = {
	routeConfig: Doc<'providerRoutes'> | null;
	healthStatuses: ProviderHealthStatus[];
	/** Relays a campaign may not use now: its part of the account's quota is gone. */
	usedUpRelays: string[];
	/**
	 * LOAD-BEARING TOTALITY INVARIANT — do not narrow. This set is
	 * `readySendProviderKinds`, i.e. TOTAL over the ENABLED entries of
	 * `routeConfig.providers` plus the `EMAIL_PROVIDER` env default — which is
	 * exactly the set the warming-cap gate reads. It is POSITIVE-ONLY: "not
	 * ready" and "never evaluated" are indistinguishable to a reader, so a kind
	 * missing from the candidate pass silently reads as not-ready.
	 *
	 * `campaignWarmingCapBinds` (warmingCapGate.ts) walks `routeConfig.providers`
	 * and asks `readyKinds.has(kind)` for each ENABLED entry rather than calling
	 * `isSendProviderReady` again — disabled entries are skipped before the
	 * lookup, so excluding them here is exact, not a narrowing. Restricting the
	 * candidate pass FURTHER, to the subset `resolveRoute` happens to need, would
	 * make those lookups answer `false` for kinds that are in fact ready, and the
	 * gate would quote the operator a multi-day plan for a campaign that fits.
	 * Pinned by the disabled-entry fixtures in
	 * `__tests__/preflightBinding.test.ts`.
	 */
	readyKinds: ReadonlySet<SendProviderKind>;
};

/**
 * Resolve the send route for a message type from the current transaction.
 * Reads the route config (indexed) + all provider health, maps health rows
 * to the strategy-facing shape, and returns the resolved route. Pure
 * `resolveRoute` owns the null/empty/fallback semantics.
 */
export async function resolveSendRouteFromDb(
	ctx: QueryCtx | MutationCtx,
	messageType: MessageType,
	addressContext?: SendRouteAddressContext
): Promise<ResolvedRoute | null> {
	return (await resolveSendRouteWithInputs(ctx, messageType, addressContext, undefined)).route;
}

interface SendRouteResolution {
	readonly route: ResolvedRoute | null;
	/** Reusable by a second resolution of the same message (see `PrecomputedRouteInputs`). */
	readonly mix: MixContext | undefined;
	readonly usedUpRelays: string[];
}

async function resolveSendRouteWithInputs(
	ctx: QueryCtx | MutationCtx,
	messageType: MessageType,
	addressContext: SendRouteAddressContext | undefined,
	precomputed: PrecomputedRouteInputs | undefined
): Promise<SendRouteResolution> {
	const facts = await loadSendRouteFacts(ctx, messageType);
	const { routeConfig } = facts;

	// One resolution of tenant + cell for BOTH consumers below, and only when
	// one of them can actually use it — an unaddressed base-only resolution on a
	// shipped strategy still costs nothing.
	const wantsDeliverability = !addressContext?.baseOnly && Boolean(addressContext?.to);
	const wantsMix =
		precomputed === undefined &&
		isShareSplitRoute(routeConfig) &&
		(addressContext?.sendId !== undefined || addressContext?.to !== undefined);
	const resolvedCell =
		wantsDeliverability || wantsMix
			? await resolveAddressCell(ctx, messageType, addressContext)
			: null;

	// The two consumers then run CONCURRENTLY, each awaiting the still-pending
	// cell read inside its own parallel read set: one resolution of tenant +
	// cell, and the same overlap between the cell, the stream-less route state
	// and the warming state that the deliverability input had before the pair
	// was hoisted out of it.
	const [deliverability, mix] = await Promise.all([
		wantsDeliverability
			? deliverabilityInput(ctx, routeConfig, messageType, addressContext, resolvedCell)
			: undefined,
		precomputed ? precomputed.mix : mixContextFor(ctx, routeConfig, addressContext, resolvedCell),
	]);

	return {
		route: selectRouteFromFacts(facts, messageType, deliverability, mix),
		mix,
		usedUpRelays: facts.usedUpRelays,
	};
}

/**
 * The read half of {@link resolveSendRouteFromDb}: one pass over
 * `providerRoutes` + `providerHealth` + provider readiness. Exposed so a caller
 * that must survive a {@link selectRouteFromFacts} throw — `resolveRoute`
 * signals an unusable relay configuration by throwing — still has the row and
 * the readiness set it read (see {@link SendRouteFacts}).
 */
export async function loadSendRouteFacts(
	ctx: QueryCtx | MutationCtx,
	messageType: MessageType
): Promise<SendRouteFacts> {
	const routeConfig = await ctx.db
		.query('providerRoutes')
		.withIndex('by_message_type', (q) => q.eq('messageType', messageType))
		.first();

	const healthRecords = await ctx.db.query('providerHealth').collect(); // bounded: providerHealth has one row per provider kind (3 today)
	// Only campaigns stop short of the quota, so only their route needs to know.
	const limits = messageType === 'campaign' ? await ctx.db.query('relayLimits').collect() : []; // bounded: at most one row per provider kind
	const now = Date.now();
	const usedUpRelays = relaysWithoutCampaignRoom(limits, healthRecords, now);
	const healthStatuses: ProviderHealthStatus[] = healthRecords
		.filter((h) => !usedUpRelays.includes(h.providerType))
		.map((h) => ({
			providerType: h.providerType,
			status: routableHealthStatus(h, now),
			successRate: h.successRate,
		}));
	// Named even without a health row: another sender can use up the account
	// before this deployment has sent anything through it.
	for (const providerType of usedUpRelays) {
		healthStatuses.push({ providerType, status: 'down', successRate: 1 });
	}
	// TOTAL over the ENABLED entries of `routeConfig.providers` + the env default
	// — see the invariant on `SendRouteFacts.readyKinds` before narrowing this.
	const readyKinds = await readySendProviderKinds(ctx, routeConfig);

	return { routeConfig, healthStatuses, readyKinds, usedUpRelays };
}

/**
 * The select half of {@link resolveSendRouteFromDb}: runs the pure
 * `resolveRoute` dispatcher over already-loaded {@link SendRouteFacts}. Throws
 * exactly what `resolveRoute` throws.
 */
export function selectRouteFromFacts(
	facts: SendRouteFacts,
	messageType: MessageType,
	deliverability?: DeliverabilityRouteInput,
	/**
	 * The per-recipient mix context. `undefined` for every caller that has no
	 * recipient identity to resolve one from (and for every strategy but
	 * `adaptive_mix`, which is the only one that reads it).
	 */
	mix?: MixContext
): ResolvedRoute | null {
	const resolved = resolveRoute(
		facts.routeConfig as ProviderRouteConfig | null,
		facts.healthStatuses,
		(kind) => facts.readyKinds.has(kind),
		deliverability,
		mix
	);
	if (!resolved) return null;
	return {
		...resolved,
		warmupOverflowEnabled: Boolean(
			messageType === 'campaign' &&
			facts.routeConfig?.deliverabilityFallback?.isWarmupOverflowEnabled
		),
	};
}

/**
 * Refusals that mean "not right now", not "never".
 *
 * `resolveRoute` throws for an open org-wide safety circuit and for a
 * fallback whose relay identity is unverified or unavailable. Both are
 * transient states — the error text says "temporarily deferred" — but a throw
 * crossing an action boundary loses its class, surfaces as a workpool failure,
 * and terminalizes the Send as `WORKPOOL_FAILED`. Opening the safety circuit
 * would then burn every in-flight campaign send instead of pausing it. The
 * governed queries below convert them to a typed deferral, which the last-mile
 * boundary turns into a hold: it spends no routing attempt and is bounded by
 * the four-day delivery deadline.
 *
 * Intake asks the same question through {@link resolveSendRouteOrHoldFromDb},
 * so the request the worker would hold is one intake accepts.
 */
export type RoutingDeferralCode =
	| 'GLOBAL_DELIVERY_CIRCUIT_OPEN'
	| 'DELIVERABILITY_RELAY_DOMAIN_UNVERIFIED'
	| 'DELIVERABILITY_RELAY_UNAVAILABLE';

export function routingDeferralCode(error: unknown): RoutingDeferralCode | null {
	if (error instanceof GlobalDeliveryCircuitOpenError) return error.code;
	if (error instanceof DeliverabilityRouteError) return error.code;
	return null;
}

/**
 * {@link resolveSendRouteFromDb}, with a transient refusal reported as its
 * deferral code instead of thrown. `route` is then `null`, which here means
 * "not right now" and says nothing about whether a provider is configured:
 * the open circuit is checked before any provider is looked at.
 */
export async function resolveSendRouteOrHoldFromDb(
	ctx: QueryCtx | MutationCtx,
	messageType: MessageType,
	addressContext?: SendRouteAddressContext
): Promise<{ route: ResolvedRoute | null; deferralCode?: RoutingDeferralCode }> {
	try {
		return { route: await resolveSendRouteFromDb(ctx, messageType, addressContext) };
	} catch (error) {
		const deferralCode = routingDeferralCode(error);
		if (!deferralCode) throw error;
		return { route: null, deferralCode };
	}
}

/**
 * Internal query wrapper for action callers (which can only reach the DB via
 * `ctx.runQuery`): {@link resolveSendRouteOrHoldFromDb} in one round-trip. A
 * transient refusal comes back as its deferral code rather than a throw,
 * because a throw crossing the action boundary loses its class and leaves the
 * caller (the campaign page hop) dead instead of holding.
 */
export const resolveSendRouteOrHold = internalQuery({
	args: {
		messageType: messageTypeValidator,
		to: v.optional(v.string()),
		from: v.optional(v.string()),
	},
	handler: async (
		ctx,
		args
	): Promise<{ route: ResolvedRoute | null; deferralCode?: RoutingDeferralCode }> =>
		await resolveSendRouteOrHoldFromDb(ctx, args.messageType, { to: args.to, from: args.from }),
});

/**
 * Resolve both the policy-aware route and its underlying strategy route for
 * the last-mile action. The action uses the base candidate only for an MTA
 * recovery probe; the policy-aware route remains authoritative for every
 * persisted Convex safety signal.
 */
export async function resolveLastMileRoutePlanFromDb(
	ctx: QueryCtx,
	messageType: MessageType,
	addressContext: { to: string; from: string; now?: number; sendId?: string }
): Promise<{
	route: ResolvedRoute | null;
	baseRoute: ResolvedRoute | null;
	isMtaGoverned: boolean;
	deferralCode?: RoutingDeferralCode;
	/**
	 * The return-path host a RELAY send may stamp as its VERP envelope sender,
	 * or `undefined` to keep the composer's — the shipped behaviour. Answered
	 * HERE, inside the routing query the send path already runs, rather than
	 * in a second round trip from the dispatcher.
	 */
	relayReturnPathHost?: string | undefined;
	/**
	 * Whether the From domain is owed a DKIM signature by the built-in MTA
	 * (`delivery/dkimSignatureRequirement.ts`). One indexed read, here for the
	 * same reason as `relayReturnPathHost`.
	 */
	requireDkimSignature: boolean;
	/** See `SendRouteFacts`. Absent when the message is deferred anyway. */
	usedUpRelays?: string[];
}> {
	const now = addressContext.now ?? Date.now();
	const requireDkimSignature = await isDkimSignatureRequired(ctx, addressContext.from);
	const routeConfig = await ctx.db
		.query('providerRoutes')
		.withIndex('by_message_type', (q) => q.eq('messageType', messageType))
		.first();
	// Only a relay whose envelope-sender control is decided by OBSERVATION can
	// carry our VERP address, so the gate is derived — not hard-coded — from the
	// candidate set resolution itself uses: any kind the catalog marks `probe`.
	// Deriving it from `candidateSendProviderKinds` is what keeps it from being
	// narrower than what `resolveRoute` may return; the bring-your-own-relay
	// install reaches its relay through the ENV fallback with no `providerRoutes`
	// row at all, and gating on the row alone left every one of those sends
	// unstamped while the sweep kept proving the capability.
	//
	// Candidates rather than the resolved route, because the warm-up overflow /
	// breaker-open fallback selects its relay AFTER this query returns, and that
	// route must still be stamped.
	//
	// COST: a route with NO probe-decided candidate (mta/ses/resend only) pays
	// nothing. A route that CAN reach the relay — including a hybrid mta+smtp
	// one, whose sends mostly resolve to the MTA — pays one indexed read of the
	// transport's probe row on every governed send. That read is what
	// `relayReturnPathHostFor` short-circuits on: only a relay already PROVEN to
	// honour a custom return path goes on to read the From domain, so the
	// common hybrid case stays at exactly one row.
	const relayCandidateKind = probeableCandidateKind(candidateSendProviderKinds(routeConfig));
	const relayReturnPathHost =
		relayCandidateKind === null
			? undefined
			: await relayReturnPathHostFor(ctx, relayCandidateKind, addressContext.from, now);
	const isHybrid = Boolean(
		routeConfig?.deliverabilityFallback?.isEnabled && routeCarriesOwnArm(routeConfig.providers)
	);
	try {
		// TWO resolutions of ONE message: the governed route and the base route
		// the fallback is measured against. The mix context is a property of the
		// message, not of the resolution, so it is resolved once by the first
		// call and handed to the second — otherwise every governed send under
		// `adaptive_mix` would pay a second assignment lookup and a second
		// singleton-organization lookup for an answer it already has. Both go
		// through the PRIVATE resolver: hand-off is an in-module concern, so the
		// exported helper never has to widen for it.
		const resolution = await resolveSendRouteWithInputs(
			ctx,
			messageType,
			addressContext,
			undefined
		);
		const route = resolution.route;
		const baseRoute = (
			await resolveSendRouteWithInputs(
				ctx,
				messageType,
				{ ...addressContext, baseOnly: true },
				{ mix: resolution.mix }
			)
		).route;
		return {
			route,
			baseRoute,
			usedUpRelays: resolution.usedUpRelays,
			isMtaGoverned: isHybrid || baseRoute?.providerType === OWN_ARM_TRANSPORT_KIND,
			relayReturnPathHost,
			requireDkimSignature,
		};
	} catch (error) {
		const deferralCode = routingDeferralCode(error);
		if (!deferralCode) throw error;
		return {
			route: null,
			baseRoute: null,
			isMtaGoverned: isHybrid,
			deferralCode,
			relayReturnPathHost,
			requireDkimSignature,
		};
	}
}

export const resolveLastMileRoutePlan = internalQuery({
	args: {
		messageType: messageTypeValidator,
		to: v.string(),
		from: v.string(),
		// The durable Send id, so the dispatch-time resolution replays the arm
		// the enqueue transaction recorded (see `SendRouteAddressContext`).
		sendId: v.optional(v.string()),
		// No clock argument, deliberately — the sibling `resolveSendRouteOrHold` exposes
		// none either. `now` lives on the …FromDb helper for tests, which call it
		// directly; accepting one over the wire would let a backdated value revive
		// a TTL-expired return-path verdict.
	},
	handler: async (ctx, args) =>
		await resolveLastMileRoutePlanFromDb(ctx, args.messageType, {
			to: args.to,
			from: args.from,
			...(args.sendId !== undefined ? { sendId: args.sendId } : {}),
		}),
});

/**
 * The relay a governed send falls back to once the MTA hands back an
 * overflow/breaker decision. Reports a transient refusal instead of throwing,
 * so an unverified or unavailable relay defers the message rather than
 * terminalizing it.
 */
export async function resolveGovernedRelayRouteFromDb(
	ctx: QueryCtx,
	messageType: MessageType,
	options: {
		to?: string;
		from?: string;
		sendId?: string;
		forceRelayReason: 'breaker_open' | 'warmup_overflow';
	}
): Promise<{ route: ResolvedRoute | null; deferralCode?: RoutingDeferralCode }> {
	return await resolveSendRouteOrHoldFromDb(ctx, messageType, options);
}

export const resolveGovernedRelayRoute = internalQuery({
	args: {
		messageType: messageTypeValidator,
		to: v.optional(v.string()),
		from: v.optional(v.string()),
		sendId: v.optional(v.string()),
		forceRelayReason: v.union(v.literal('breaker_open'), v.literal('warmup_overflow')),
	},
	handler: async (ctx, args) =>
		await resolveGovernedRelayRouteFromDb(ctx, args.messageType, {
			to: args.to,
			from: args.from,
			sendId: args.sendId,
			forceRelayReason: args.forceRelayReason,
		}),
});
