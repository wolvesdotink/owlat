/**
 * The `POST /send/decision` wire — the last-mile routing conversation between
 * Convex's governed dispatch and the MTA's routing governance.
 *
 * The REQUEST's vocabulary is `GovernedRoutingContext` in `@owlat/shared`.
 * {@link MtaRoutingDecisionRequest} names the body once and BOTH ends are typed
 * against it, so Convex's producer cannot restate the fields inline and drift
 * from what the MTA's handler validates.
 *
 * This module also owns the ANSWER — accept-list, reason union, defer-origin
 * table and all. The MTA's route (`apps/mta/src/routes/routingDecision.ts`) and
 * Convex's reader (`apps/api/convex/lib/sendProviders/mta/index.ts`) both take
 * it from here: two declarations of one wire drift apart.
 */

import type { GovernedRoutingContext } from '@owlat/shared/routingDispatch';

/** The decision request body. `requireProviderProbe` is the one optional knob. */
export type MtaRoutingDecisionRequest = GovernedRoutingContext & {
	requireProviderProbe?: boolean;
};

/** Every field of the request body the MTA REQUIRES — i.e. the whole context. */
export type MtaRoutingDecisionRequestKey = keyof GovernedRoutingContext;

/**
 * The required field set, written once as a record so BOTH directions are a
 * compile error: a key here that `GovernedRoutingContext` does not have is an
 * excess property, and a field added to the context and not added here is a
 * missing one.
 *
 * That second direction is the one that used to bite. The MTA's `validRequest`
 * checks an EXACT key list, and Convex's producer spreads a typed
 * {@link MtaRoutingDecisionRequest} onto the wire — so a new context field
 * reached the body the moment the producer was made to compile, while a
 * hand-mirrored list on the reader's side answered the enlarged body 400. Convex
 * cannot tell a 400 from an unreachable endpoint: every governed own-MTA send
 * would defer as `local`, uncounted by gate 2, with nothing failing to compile
 * on either side. The list the reader checks against is this one now.
 */
const MTA_ROUTING_DECISION_REQUIRED_FIELDS: Record<MtaRoutingDecisionRequestKey, true> = {
	messageId: true,
	workAttemptId: true,
	routingReentryToken: true,
	startedAt: true,
	deliveryDomain: true,
	messageType: true,
	organizationId: true,
	recipient: true,
	from: true,
	candidateProvider: true,
	allowWarmupOverflow: true,
	ipPool: true,
};

/** The required keys, as the accept-list a reader validates a body against. */
export const MTA_ROUTING_DECISION_REQUEST_KEYS = Object.keys(
	MTA_ROUTING_DECISION_REQUIRED_FIELDS
) as readonly MtaRoutingDecisionRequestKey[];

/** Every field of the request body the MTA merely PERMITS. */
type MtaRoutingDecisionOptionalKey = Exclude<
	keyof MtaRoutingDecisionRequest,
	MtaRoutingDecisionRequestKey
>;

const MTA_ROUTING_DECISION_OPTIONAL_FIELDS: Record<MtaRoutingDecisionOptionalKey, true> = {
	requireProviderProbe: true,
};

/**
 * The optional keys — a body may carry these and no key at all beyond them and
 * {@link MTA_ROUTING_DECISION_REQUEST_KEYS}. Written as a record for the same
 * two-way reason: an optional field added to {@link MtaRoutingDecisionRequest}
 * fails to compile here until the reader is told to accept it, rather than
 * being answered 400 by a reader nobody updated.
 */
export const MTA_ROUTING_DECISION_REQUEST_OPTIONAL_KEYS = Object.keys(
	MTA_ROUTING_DECISION_OPTIONAL_FIELDS
) as readonly MtaRoutingDecisionOptionalKey[];

/**
 * WHO DECIDED TO DEFER — the MTA's routing governance, or a fault on our own
 * side. Both shapes are `defer` to the caller (the message waits either way),
 * but only `governed` is a statement about whether this sending identity may
 * send.
 */
export type MtaDeferOrigin = 'governed' | 'local';

/**
 * EVERY defer reason the MTA may answer, each paired with WHOSE FAULT IT IS.
 *
 * One table, two jobs, so the accept-list and the classification cannot drift
 * apart: a reason absent here is an answer Convex did not understand and falls
 * through to the unrecognised-body return, and a reason added here cannot be
 * added without naming an origin. It is also the table the MTA'S OWN
 * HANDLER types its `defer` answers against, so the two ends change together
 * or one of them stops compiling.
 *
 * `governed` is the MTA declining this SENDING IDENTITY — an open global safety
 * circuit, a probe budget, no warmed IP to send from. `lease_persistence` is
 * none of those: it is ANY REDIS FAILURE WHILE TAKING THE LEASE — reserving a
 * half-open probe, writing the lease record, whatever the one catch in
 * `apps/mta/src/routes/routingDecision.ts` covers — so it is our own storage
 * layer failing and no receiver ever refused the mail. Gate 2 halts a cell at
 * 25% of `governed` deferrals; a Redis outage on our own MTA must not be able to
 * spend that budget.
 */
export const MTA_DEFER_REASON_ORIGIN = {
	global_safety: 'governed',
	global_probe: 'governed',
	no_owned_ip: 'governed',
	lease_persistence: 'local',
} as const satisfies Record<string, MtaDeferOrigin>;

export type MtaDeferReason = keyof typeof MTA_DEFER_REASON_ORIGIN;

/**
 * Classify one answered defer reason, or `undefined` for a reason nobody
 * vouched for. `hasOwnProperty` rather than truthiness so `constructor` and
 * `__proto__` cannot be answered as recognised reasons.
 */
export function mtaDeferReasonOrigin(reason: unknown): MtaDeferOrigin | undefined {
	if (typeof reason !== 'string') return undefined;
	if (!Object.prototype.hasOwnProperty.call(MTA_DEFER_REASON_ORIGIN, reason)) return undefined;
	return MTA_DEFER_REASON_ORIGIN[reason as MtaDeferReason];
}

/**
 * Every reason the MTA may attach to a `relay` answer — each one a
 * provider-local condition that leaves the identity itself in good standing.
 * A bare `{ decision: 'relay' }` (no reason) is the answer to a request that
 * NAMED relay as its candidate provider, and carries no reason because none of
 * these applies.
 *
 * Like {@link MTA_DEFER_REASON_ORIGIN}, this is BOTH the type's source and the
 * accept-list Convex validates an answer against ({@link
 * isMtaRelayDecisionReason}) — a reason added here reaches both ends at once, so
 * the emitter and the validator cannot drift into a relay answer the reader
 * silently turns into a 60-second defer.
 */
export const MTA_RELAY_DECISION_REASONS = [
	'provider_breaker',
	'provider_probe_limit',
	'provider_hysteresis',
	'warmup_overflow',
	'sending_limit',
	'no_owned_ip',
] as const;

export type MtaRelayDecisionReason = (typeof MTA_RELAY_DECISION_REASONS)[number];

const RELAY_DECISION_REASONS = new Set<string>(MTA_RELAY_DECISION_REASONS);

/** Recognise one answered relay reason. A `Set`, so no inherited key matches. */
export function isMtaRelayDecisionReason(reason: unknown): reason is MtaRelayDecisionReason {
	return typeof reason === 'string' && RELAY_DECISION_REASONS.has(reason);
}

/**
 * The relay reasons the MTA may only answer to a caller that asked for them.
 *
 * A backend from before one of these reasons does not recognise it and would
 * treat the answer as a fault, which spends the message's few routing attempts.
 * And the request body has no room for a new key, because an older MTA answers
 * 400 to one. So the caller names them in a header, per message, and only when
 * it has a relay the message can use. An older MTA ignores the header.
 */
export const MTA_OPT_IN_RELAY_REASONS = [
	'sending_limit',
	'no_owned_ip',
] as const satisfies readonly MtaRelayDecisionReason[];

export type MtaOptInRelayReason = (typeof MTA_OPT_IN_RELAY_REASONS)[number];

export const MTA_ACCEPTED_RELAY_REASONS_HEADER = 'x-owlat-accepted-relay-reasons';

/** The header to spread into a `/send/decision` request; nothing for no reason. */
export function acceptedRelayReasonsHeader(
	reasons: readonly MtaOptInRelayReason[]
): Record<string, string> {
	return reasons.length === 0 ? {} : { [MTA_ACCEPTED_RELAY_REASONS_HEADER]: reasons.join(',') };
}

/** Read the header; a reason this build does not know is dropped. */
export function readAcceptedRelayReasons(
	header: string | undefined
): ReadonlySet<MtaOptInRelayReason> {
	const named = new Set((header ?? '').split(',').map((reason) => reason.trim()));
	return new Set(MTA_OPT_IN_RELAY_REASONS.filter((reason) => named.has(reason)));
}

/** The authenticated last-mile lease the MTA grants with an `mta` decision. */
export interface MtaRoutingLeaseGrant {
	token: string;
	providerProbe: boolean;
	globalProbe: boolean;
}

/**
 * The answer ON THE WIRE, exactly as the MTA serialises it.
 *
 * Convex validates every one of these shapes EXACTLY (key counts included), so
 * a field added here without being added there is rejected as an answer we did
 * not understand — the safe direction, and never a silent one.
 */
export type MtaRoutingDecisionResponse =
	| { decision: 'mta'; lease: MtaRoutingLeaseGrant }
	| { decision: 'relay' }
	| { decision: 'relay'; reason: MtaRelayDecisionReason }
	| { decision: 'defer'; reason: MtaDeferReason; retryAfterMs: number };

/**
 * The reason Convex records for a relay answer that carried none — the MTA
 * permitting the relay candidate it was asked about. Not a wire literal: the
 * MTA never sends it, Convex synthesises it so every relay decision it holds
 * names a reason.
 */
export const MTA_RELAY_ALLOWED_REASON = 'relay_allowed';

/**
 * The decision AS CONVEX HOLDS IT once the wire answer is validated: the same
 * three outcomes, with the lease unpacked, the reason-less relay answer named,
 * and the defer carrying the origin its reason classifies to.
 */
export type MtaRoutingDecision =
	| { kind: 'mta'; leaseToken: string; isProviderProbe: boolean; isGlobalProbe: boolean }
	| { kind: 'relay'; reason: typeof MTA_RELAY_ALLOWED_REASON | MtaRelayDecisionReason }
	| {
			kind: 'defer';
			retryAfterMs: number;
			/**
			 * What the MTA answered. Absent when it gave no answer this build
			 * understood, which a caller must not mistake for one of the reasons.
			 */
			reason?: MtaDeferReason;
			/**
			 * An unconfigured, unreachable, slow or malformed decision endpoint is
			 * `local`, and so is an ANSWER that reports our own infrastructure failing
			 * rather than the identity's standing ({@link MTA_DEFER_REASON_ORIGIN}) —
			 * the receiver saw neither. `delivery/deferralOutcome.ts` counts the first
			 * and skips the second, so an outage on our side cannot halt a cell for a
			 * fortnight.
			 */
			origin: MtaDeferOrigin;
	  };
