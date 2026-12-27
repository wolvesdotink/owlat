import type { Context } from 'hono';
import type Redis from 'ioredis';
import {
	extractDomainOrNull,
	GOVERNED_MTA_MAX_MESSAGE_AGE_MS,
	isDeliveryDomain,
	isGovernedMessageType,
	isValidEmail,
	parseAddress,
	ROUTING_REENTRY_TOKEN_MAX_LENGTH,
} from '@owlat/shared';
import type { MtaConfig } from '../config.js';
import { fireAndForget } from '../lib/fireAndForget.js';
import { readJsonBody } from '../lib/jsonBody.js';
import { guardDecoder } from '@owlat/worker-protocol/decodeJson';
import { logger } from '../monitoring/logger.js';
import type { AuthContext } from '../server.js';
import {
	canSend,
	canSendScope,
	isRelayAllowedByGlobalBreaker,
	releaseHalfOpenProbe,
	reserveHalfOpenProbe,
} from '../intelligence/circuitBreaker.js';
import * as orgLimits from '../intelligence/orgLimits.js';
import { releaseWarmingSlot, type WarmingReservation } from '../intelligence/warming.js';
import { resolveDestinationSnapshot } from '../smtp/destinationProvider.js';
import { resolvePool } from '../scaling/poolRules.js';
import { otherIpLeases, selectIpWithLease, type IpEligibilityLease } from '../scaling/ipPool.js';
import { reachableFamiliesOf } from '../smtp/mxAddresses.js';
import type { DestinationProviderKey } from '@owlat/shared/deliverabilityRouting';
import type { IpPoolType } from '../types.js';
import {
	MTA_ACCEPTED_RELAY_REASONS_HEADER,
	MTA_ROUTING_DECISION_REQUEST_KEYS,
	MTA_ROUTING_DECISION_REQUEST_OPTIONAL_KEYS,
	readAcceptedRelayReasons,
	type MtaRelayDecisionReason,
	type MtaRoutingDecisionRequest,
	type MtaRoutingDecisionResponse,
} from '@owlat/mta-protocol';
import { reserveOwnedCapacity } from './routingCapacity.js';

const ROUTING_LEASE_TTL_SECONDS = 15 * 60;
const ROUTING_LEASE_PREFIX = 'mta:routing-lease:';

export interface RoutingLeaseRecord {
	token: string;
	messageId: string;
	workAttemptId: string;
	routingReentryToken: string;
	startedAt: number;
	deliveryDomain: MtaRoutingDecisionRequest['deliveryDomain'];
	organizationId: string;
	recipient: string;
	from: string;
	messageType: MtaRoutingDecisionRequest['messageType'];
	candidateProvider: MtaRoutingDecisionRequest['candidateProvider'];
	ipPool: IpPoolType;
	allowWarmupOverflow: boolean;
	destinationProvider: DestinationProviderKey;
	probe: boolean;
	globalProbe: boolean;
	expiresAt: number;
	ip?: string;
	eligibilityGeneration?: number;
	globalBreakerGeneration: number;
	providerBreakerGeneration?: number;
	warmingReservation?: WarmingReservation;
	/** The caller has a relay for mail the organization's send limit holds back. */
	switchesAtSendingLimit?: true;
}

export function isRoutingLeaseBoundTo(
	lease: RoutingLeaseRecord | null,
	request: MtaRoutingDecisionRequest,
	now = Date.now()
): lease is RoutingLeaseRecord {
	return Boolean(
		lease &&
		lease.expiresAt >= now &&
		lease.messageId === request.messageId &&
		lease.workAttemptId === request.workAttemptId &&
		lease.routingReentryToken === request.routingReentryToken &&
		lease.startedAt === request.startedAt &&
		lease.deliveryDomain === request.deliveryDomain &&
		lease.organizationId === request.organizationId &&
		lease.recipient === request.recipient.toLowerCase() &&
		lease.from === normalizedFrom(request.from) &&
		lease.messageType === request.messageType &&
		lease.candidateProvider === request.candidateProvider &&
		lease.ipPool === request.ipPool &&
		lease.allowWarmupOverflow === request.allowWarmupOverflow
	);
}

function normalizedFrom(value: string): string {
	return parseAddress(value)?.address ?? '';
}

function authorizedForOrg(c: Context, organizationId: string): boolean {
	const auth = c.get('auth') as AuthContext;
	return auth.isMasterKey || auth.orgCredential?.organizationId === organizationId;
}

/**
 * Judge one decision request.
 *
 * The key list is the PACKAGE's, never a copy of it. This check is exact —
 * an unknown key is a 400 — and Convex's producer spreads a typed
 * `MtaRoutingDecisionRequest` onto the wire, so a field added to the contract
 * and honoured by that producer would be refused here the moment it was added
 * there. Convex cannot distinguish that 400 from an unreachable endpoint, so it
 * would defer EVERY governed own-MTA send as `local` — uncounted by gate 2 —
 * with nothing failing to compile on either side. Deriving both lists from the
 * declaration is what makes that a compile error instead.
 */
function validRequest(value: unknown): value is MtaRoutingDecisionRequest {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	const body = value as Record<string, unknown>;
	const exact: readonly string[] = MTA_ROUTING_DECISION_REQUEST_KEYS;
	const optional: readonly string[] = MTA_ROUTING_DECISION_REQUEST_OPTIONAL_KEYS;
	return (
		Object.keys(body).every((key) => exact.includes(key) || optional.includes(key)) &&
		Object.keys(body).length ===
			exact.length + optional.filter((key) => body[key] !== undefined).length &&
		exact.every((key) => key in body) &&
		typeof body['messageId'] === 'string' &&
		body['messageId'].length > 0 &&
		body['messageId'].length <= 256 &&
		typeof body['workAttemptId'] === 'string' &&
		body['workAttemptId'].length > 0 &&
		body['workAttemptId'].length <= 128 &&
		typeof body['routingReentryToken'] === 'string' &&
		body['routingReentryToken'].length > 0 &&
		body['routingReentryToken'].length <= ROUTING_REENTRY_TOKEN_MAX_LENGTH &&
		typeof body['startedAt'] === 'number' &&
		Number.isFinite(body['startedAt']) &&
		body['startedAt'] <= Date.now() &&
		Date.now() - body['startedAt'] < GOVERNED_MTA_MAX_MESSAGE_AGE_MS &&
		isDeliveryDomain(body['deliveryDomain']) &&
		isGovernedMessageType(body['messageType']) &&
		typeof body['organizationId'] === 'string' &&
		body['organizationId'].length > 0 &&
		body['organizationId'].length <= 128 &&
		typeof body['recipient'] === 'string' &&
		isValidEmail(body['recipient']) &&
		typeof body['from'] === 'string' &&
		normalizedFrom(body['from']).length > 0 &&
		(body['candidateProvider'] === 'mta' || body['candidateProvider'] === 'relay') &&
		(body['ipPool'] === 'campaign' || body['ipPool'] === 'transactional') &&
		typeof body['allowWarmupOverflow'] === 'boolean' &&
		(body['requireProviderProbe'] === undefined ||
			typeof body['requireProviderProbe'] === 'boolean')
	);
}

async function writeLease(redis: Redis, lease: RoutingLeaseRecord): Promise<void> {
	const stored = await redis.set(
		`${ROUTING_LEASE_PREFIX}${lease.token}`,
		JSON.stringify(lease),
		'EX',
		ROUTING_LEASE_TTL_SECONDS,
		'NX'
	);
	if (stored !== 'OK') throw new Error('Routing lease token collision');
}

/**
 * WHY A LEASE READ DID NOT PRODUCE A LEASE — three answers, not one `null`.
 *
 * The caller turns this into a code on the wire, and Convex turns that code into
 * WHOSE FAULT the resulting deferral is (`deferralOrigin`). Gate 2
 * halts a cell at 25% `governed` deferrals, so "the MTA declined this identity"
 * and "our own Redis lost the record" must not arrive as the same answer.
 *
 * `unreadable` is the one that is OURS: a value that is present but is not the
 * record we wrote — truncated, corrupt, or carrying another token — is a storage
 * fault with no receiver anywhere near it.
 */
export type RoutingLeaseRead =
	| { status: 'ok'; lease: RoutingLeaseRecord }
	| { status: 'absent' }
	| { status: 'expired' }
	| { status: 'unreadable' };

/**
 * Read the lease record behind a token.
 *
 * THE ABSENT/EXPIRED BOUNDARY, DECIDED HERE AND ON PURPOSE. `writeLease` sets
 * the key with `EX ROUTING_LEASE_TTL_SECONDS` and stamps `expiresAt` the same
 * number of milliseconds ahead in the same call, so the Redis TTL and the
 * embedded deadline elapse together: a key we no longer see is, in the ordinary
 * case, a lease that aged out. Eviction, a flush, or a failover to an empty
 * replica produce the identical nil, and NOTHING IN A `GET` DISTINGUISHES THEM —
 * so `absent` keeps the shipped reading ("the decision is stale, resolve again",
 * `governed`) rather than guessing. Only a value we can see and cannot use is
 * reported as a storage fault. A `GET` that THROWS is not a read result at all:
 * it propagates and the route answers 500, which Convex categorises as
 * `SERVER_ERROR` and never counts against gate 2's deferral budget.
 */
export async function readRoutingLease(redis: Redis, token: string): Promise<RoutingLeaseRead> {
	const raw = await redis.get(`${ROUTING_LEASE_PREFIX}${token}`);
	if (!raw) return { status: 'absent' };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { status: 'unreadable' };
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return { status: 'unreadable' };
	}
	const lease = parsed as RoutingLeaseRecord;
	// A record under our key that names another token, or carries no usable
	// deadline, is not the record this MTA wrote — corruption, not governance.
	if (lease.token !== token || !Number.isFinite(lease.expiresAt)) return { status: 'unreadable' };
	return lease.expiresAt >= Date.now() ? { status: 'ok', lease } : { status: 'expired' };
}

/**
 * Answer the decision request.
 *
 * Every `decision` answer this handler gives goes through here, so the shapes
 * it may emit are exactly {@link MtaRoutingDecisionResponse} — the same
 * declaration Convex validates them against. A new defer reason therefore
 * cannot be invented on this side alone: it has to be added to
 * `MTA_DEFER_REASON_ORIGIN` with an origin beside it, which is the accept-list
 * the other end reads. Refusals (`{ error }`) are not decisions and stay on
 * `c.json` directly.
 */
function decide(c: Context, answer: MtaRoutingDecisionResponse) {
	return c.json(answer);
}

export function createRoutingDecisionHandler(redis: Redis, config: MtaConfig) {
	/** Hand the message to the relay, unless the organization's breaker forbids any mail. */
	const relayUnlessStopped = async (
		c: Context,
		organizationId: string,
		reason?: MtaRelayDecisionReason
	) =>
		(await isRelayAllowedByGlobalBreaker(redis, organizationId))
			? decide(c, reason ? { decision: 'relay', reason } : { decision: 'relay' })
			: decide(c, { decision: 'defer', reason: 'global_safety', retryAfterMs: 60_000 });

	return async (c: Context) => {
		const read = await readJsonBody(c, guardDecoder(validRequest), {
			invalidMessage: 'Invalid routing decision request',
		});
		if (!read.ok) return read.response;
		const input = read.value;
		if (!authorizedForOrg(c, input.organizationId))
			return c.json({ error: 'Credential not authorized for this organization' }, 403);

		const global = await canSend(redis, input.organizationId);
		if (!global.allowed) {
			return decide(c, {
				decision: 'defer',
				reason: 'global_safety',
				retryAfterMs: global.retryAfter ?? 60_000,
			});
		}
		if (input.candidateProvider === 'relay') {
			return relayUnlessStopped(c, input.organizationId);
		}
		const acceptedRelayReasons = readAcceptedRelayReasons(
			c.req.header(MTA_ACCEPTED_RELAY_REASONS_HEADER)
		);

		const toDomain = extractDomainOrNull(input.recipient)!;
		const destination = await resolveDestinationSnapshot(redis, toDomain, { config });
		const provider = await canSendScope(redis, input.organizationId, destination.providerKey);
		if (!provider.allowed) {
			return relayUnlessStopped(c, input.organizationId, 'provider_breaker');
		}
		if (input.requireProviderProbe === true && provider.state !== 'half-open') {
			return decide(c, { decision: 'relay', reason: 'provider_hysteresis' });
		}
		// Re-read global after the provider check. A global breaker transition must
		// dominate every provider-local fallback decision, including one racing
		// this request; it is never safe to translate that transition into relay.
		const currentGlobal = await canSend(redis, input.organizationId);
		if (!currentGlobal.allowed) {
			return decide(c, {
				decision: 'defer',
				reason: 'global_safety',
				retryAfterMs: currentGlobal.retryAfter ?? 60_000,
			});
		}
		if (currentGlobal.state === 'half-open' && global.state !== 'half-open') {
			return decide(c, { decision: 'defer', reason: 'global_probe', retryAfterMs: 60_000 });
		}

		const switchesAtSendingLimit =
			input.allowWarmupOverflow && acceptedRelayReasons.has('sending_limit');
		if (
			switchesAtSendingLimit &&
			!(await orgLimits.check(redis, input.organizationId, input.messageId)).allowed
		) {
			return relayUnlessStopped(c, input.organizationId, 'sending_limit');
		}

		const fromDomain = extractDomainOrNull(input.from) ?? undefined;
		const poolRule = await resolvePool(
			redis,
			input.organizationId,
			input.ipPool,
			fromDomain,
			toDomain
		);
		const reachableFamilies = reachableFamiliesOf(destination.mx, {
			allowPrivate: config.allowPrivateMxTargets === true,
		});
		const selected = await selectIpWithLease(
			redis,
			poolRule.pool,
			config.ipPools,
			poolRule.dedicatedIp,
			reachableFamilies
		);
		if (!selected) {
			// The caller relays `no_owned_ip` on nothing but this answer, so it is
			// given only while the organization's breaker is closed.
			if (acceptedRelayReasons.has('no_owned_ip'))
				return relayUnlessStopped(c, input.organizationId, 'no_owned_ip');
			return (await isRelayAllowedByGlobalBreaker(redis, input.organizationId))
				? decide(c, { decision: 'defer', reason: 'no_owned_ip', retryAfterMs: 60_000 })
				: decide(c, { decision: 'defer', reason: 'global_safety', retryAfterMs: 60_000 });
		}

		let ipLease: IpEligibilityLease = selected;
		let warmingReservation: WarmingReservation | undefined;
		if (input.allowWarmupOverflow && input.deliveryDomain === 'production') {
			const capacity = await reserveOwnedCapacity(
				redis,
				selected,
				async () =>
					poolRule.dedicatedIp
						? []
						: otherIpLeases(redis, poolRule.pool, config.ipPools, selected.ip, reachableFamilies),
				{ messageId: input.messageId, provider: destination.providerKey }
			);
			if (!capacity) return relayUnlessStopped(c, input.organizationId, 'warmup_overflow');
			ipLease = capacity.lease;
			warmingReservation = capacity.reservation;
		}

		let globalProbe = false;
		let providerProbe = false;
		let leaseToken: string | undefined;
		try {
			if (currentGlobal.state === 'half-open') {
				globalProbe = await reserveHalfOpenProbe(
					redis,
					input.organizationId,
					undefined,
					input.messageId,
					Date.now(),
					currentGlobal.generation
				);
				if (!globalProbe) {
					if (warmingReservation) await releaseWarmingSlot(redis, warmingReservation);
					return decide(c, { decision: 'defer', reason: 'global_probe', retryAfterMs: 60_000 });
				}
			}
			if (provider.state === 'half-open') {
				providerProbe = await reserveHalfOpenProbe(
					redis,
					input.organizationId,
					destination.providerKey,
					input.messageId,
					Date.now(),
					provider.generation
				);
				if (!providerProbe) {
					if (globalProbe)
						await releaseHalfOpenProbe(
							redis,
							input.organizationId,
							undefined,
							input.messageId,
							currentGlobal.generation
						);
					if (warmingReservation) await releaseWarmingSlot(redis, warmingReservation);
					return relayUnlessStopped(c, input.organizationId, 'provider_probe_limit');
				}
			}

			leaseToken = crypto.randomUUID();
			const lease: RoutingLeaseRecord = {
				token: leaseToken,
				messageId: input.messageId,
				workAttemptId: input.workAttemptId,
				routingReentryToken: input.routingReentryToken,
				startedAt: input.startedAt,
				deliveryDomain: input.deliveryDomain,
				organizationId: input.organizationId,
				recipient: input.recipient.toLowerCase(),
				from: normalizedFrom(input.from),
				messageType: input.messageType,
				candidateProvider: input.candidateProvider,
				ipPool: input.ipPool,
				allowWarmupOverflow: input.allowWarmupOverflow,
				destinationProvider: destination.providerKey,
				probe: providerProbe,
				globalProbe,
				expiresAt: Date.now() + ROUTING_LEASE_TTL_SECONDS * 1000,
				ip: ipLease.ip,
				eligibilityGeneration: ipLease.eligibilityGeneration,
				globalBreakerGeneration: currentGlobal.generation,
				providerBreakerGeneration: provider.generation,
				...(warmingReservation ? { warmingReservation } : {}),
				...(switchesAtSendingLimit ? { switchesAtSendingLimit: true as const } : {}),
			};
			await writeLease(redis, lease);
			return decide(c, {
				decision: 'mta',
				lease: { token: leaseToken, providerProbe, globalProbe },
			});
		} catch {
			if (leaseToken) await redis.del(`${ROUTING_LEASE_PREFIX}${leaseToken}`).catch(() => 0);
			if (providerProbe) {
				await fireAndForget(
					releaseHalfOpenProbe(
						redis,
						input.organizationId,
						destination.providerKey,
						input.messageId,
						provider.generation
					),
					logger,
					'release_provider_probe'
				);
			}
			if (globalProbe) {
				await fireAndForget(
					releaseHalfOpenProbe(
						redis,
						input.organizationId,
						undefined,
						input.messageId,
						currentGlobal.generation
					),
					logger,
					'release_global_probe'
				);
			}
			if (warmingReservation) {
				await fireAndForget(
					releaseWarmingSlot(redis, warmingReservation),
					logger,
					'release_warming_slot'
				);
			}
			return decide(c, { decision: 'defer', reason: 'lease_persistence', retryAfterMs: 60_000 });
		}
	};
}
