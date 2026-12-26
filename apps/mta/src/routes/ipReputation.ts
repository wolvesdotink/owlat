/**
 * Per-IP Reputation Dashboard Routes
 *
 * Aggregates per-IP metrics from warming, DNSBL, and delivery logs
 * into a single reputation view for monitoring and debugging.
 */

import { Hono } from 'hono';
import type Redis from 'ioredis';
import type { MtaConfig } from '../config.js';
import { getIpMetrics, getIspMetrics } from '../monitoring/collector.js';
import { getWarmingState } from '../intelligence/warming.js';
import {
	readBulkSentToday,
	readNarrowedProviders,
	type NarrowedProvider,
} from '../intelligence/warmingProviderStore.js';
import {
	getState as getCircuitBreakerState,
	isRelayAllowedByGlobalBreaker,
} from '../intelligence/circuitBreaker.js';
import { getPoolStatus } from '../scaling/ipPool.js';
import { masterKeyAuth } from '../auth/masterKeyAuth.js';
import { getFcrdnsReadiness } from '../scaling/fcrdns.js';
import { getIpv6SpfReadiness } from '../scaling/ipv6SpfReadiness.js';
import { getSourceAddressReadiness } from '../scaling/sourceAddressReadiness.js';
import {
	configuredDnsblZones,
	getDnsblStatus,
	hasUnmeasuredDnsblZone,
} from '../intelligence/dnsbl.js';
import {
	DESTINATION_PROVIDER_KEYS,
	type DeliverabilitySignal,
} from '@owlat/shared/deliverabilityRouting';
import { ipAddressFamily } from '@owlat/shared/ipAddress';
import { isDnsblUnknownReason, type DnsblUnknownReason } from '@owlat/shared/dnsbl';

const PERSISTENT_DEFER_MIN = 5;
const PERSISTENT_DEFER_RATIO = 0.5;

async function routingSignals(
	redis: Redis,
	organizationId: string | undefined,
	poolStatuses: Awaited<ReturnType<typeof getPoolStatus>>,
	dnsblUnmeasuredByIp: ReadonlyMap<string, boolean>,
	now: number
): Promise<DeliverabilitySignal[]> {
	const signals: DeliverabilitySignal[] = [];
	if (poolStatuses.length > 0 && poolStatuses.every((pool) => !pool.active)) {
		const reasons = new Set(poolStatuses.flatMap((pool) => pool.blockReasons ?? []));
		if (reasons.has('fcrdns')) {
			signals.push({
				provider: 'all',
				source: 'ip_quarantined',
				severity: 'critical',
				observedAt: now,
			});
		}
		if (reasons.has('dnsbl')) {
			signals.push({
				provider: 'all',
				source: 'dnsbl_listed',
				severity: 'critical',
				observedAt: now,
			});
		}
	}

	// A partly blocklisted pool still has addresses to send from, so shipped
	// routing deliberately keeps sending — but "one of our addresses is listed"
	// must not be silently collapsed into "clean". It travels as an advisory
	// signal the ramp controller reads for its blocklist hard stop.
	const dnsblBlockedCount = poolStatuses.filter((pool) =>
		(pool.blockReasons ?? []).includes('dnsbl')
	).length;
	if (dnsblBlockedCount > 0 && dnsblBlockedCount < poolStatuses.length) {
		signals.push({
			provider: 'all',
			source: 'dnsbl_partial',
			severity: 'critical',
			observedAt: now,
		});
	}

	// An unfinished lookup (timeout, SERVFAIL, REFUSED, resolver policy, rate
	// limit) or an address never swept yet is reported as unknown, never as
	// clean: absence of a listing we could not look up is not evidence of health.
	// This reads the per-zone `unknownOn` record, NOT the priority-collapsed
	// `overallStatus` — otherwise a warning-severity listing on one zone would
	// mask an uncompleted lookup on another and the three-state would collapse.
	if (poolStatuses.some((pool) => dnsblUnmeasuredByIp.get(pool.ip) ?? true)) {
		signals.push({
			provider: 'all',
			source: 'dnsbl_unknown',
			severity: 'warning',
			observedAt: now,
		});
	}

	const today = new Date(now).toISOString().split('T')[0]!;
	await Promise.all(
		DESTINATION_PROVIDER_KEYS.map(async (provider) => {
			const [metrics, breaker] = await Promise.all([
				getIspMetrics(redis, provider, today),
				organizationId
					? getCircuitBreakerState(redis, organizationId, provider)
					: Promise.resolve(null),
			]);
			if (breaker?.status === 'open') {
				signals.push({
					provider,
					source: 'breaker_open',
					severity: 'critical',
					observedAt: now,
				});
			}
			const sent = metrics['sent'] ?? 0;
			const deferred = metrics['deferred'] ?? 0;
			if (
				deferred >= PERSISTENT_DEFER_MIN &&
				sent > 0 &&
				deferred / sent >= PERSISTENT_DEFER_RATIO
			) {
				signals.push({
					provider,
					source: 'persistent_defers',
					severity: 'warning',
					observedAt: now,
				});
			}
		})
	);
	return signals;
}

function listedDnsblIds(config: MtaConfig, dnsbl: Record<string, string> | null) {
	if (!dnsbl) return [];
	return configuredDnsblZones(config)
		.filter((list) => dnsbl[list.id] === 'listed')
		.map((list) => list.id);
}

export function dnsblCheckedAt(
	config: MtaConfig,
	ip: string,
	dnsbl: Record<string, string> | null
): number | undefined {
	if (!dnsbl) return undefined;
	const family = ipAddressFamily(ip);
	if (!family) return undefined;
	const timestamps = configuredDnsblZones(config, family).map((list) =>
		Number(dnsbl[`${list.id}At`])
	);
	return timestamps.length > 0 && timestamps.every(Number.isFinite)
		? Math.min(...timestamps)
		: undefined;
}

/**
 * Why this address is unmeasured, when it is. Spread into the summary so a
 * measured address carries no field at all — the pinned wire bytes of a clean
 * snapshot stay exactly what every shipped Convex parses.
 */
export function dnsblUnknownReason(
	dnsbl: Record<string, string> | null,
	unmeasured: boolean
): { dnsblUnknownReason?: DnsblUnknownReason } {
	const reason = dnsbl?.['unknownReason'];
	return unmeasured && isDnsblUnknownReason(reason) ? { dnsblUnknownReason: reason } : {};
}

/**
 * The mailbox providers a warming address is narrowed for. Spread like
 * `dnsblUnknownReason`: an address that is not narrowed carries no field.
 */
async function narrowedProviders(
	redis: Redis,
	ip: string,
	warmingState: Awaited<ReturnType<typeof getWarmingState>>
): Promise<{ narrowedProviders?: NarrowedProvider[] }> {
	if (!warmingState || warmingState.phase === 'graduated') return {};
	const narrowed = await readNarrowedProviders(redis, ip);
	return narrowed.length > 0 ? { narrowedProviders: narrowed } : {};
}

/**
 * The part of today's sends that was campaign mail, which has a ceiling of its
 * own below the daily cap. Spread like `narrowedProviders`: none carries no field.
 */
async function bulkSent(
	redis: Redis,
	ip: string,
	utcDate: string,
	warmingState: Awaited<ReturnType<typeof getWarmingState>>
): Promise<{ bulkSent?: number }> {
	if (!warmingState || warmingState.phase === 'graduated') return {};
	const count = await readBulkSentToday(redis, ip, utcDate);
	return count > 0 ? { bulkSent: count } : {};
}

export function createIpReputationRoutes(redis: Redis, config: MtaConfig): Hono {
	const app = new Hono();

	// All ip-reputation routes require the master key (constant-time compare)
	app.use('*', masterKeyAuth(config));

	// GET /ip-reputation/:ip — aggregate reputation data for a single IP
	app.get('/:ip', async (c) => {
		const ip = c.req.param('ip');
		const today = new Date().toISOString().split('T')[0]!;

		// Gather data from multiple systems in parallel
		const [todayMetrics, warmingState, poolStatuses, fcrdns, ipv6Spf, sourceAddress, dnsbl] =
			await Promise.all([
				getIpMetrics(redis, ip, today),
				getWarmingState(redis, ip),
				getPoolStatus(redis, config.ipPools),
				getFcrdnsReadiness(redis, ip),
				getIpv6SpfReadiness(redis, ip),
				getSourceAddressReadiness(redis, ip),
				getDnsblStatus(redis, ip),
			]);

		const ipPoolEntry = poolStatuses.find((p) => p.ip === ip);

		// Calculate rates
		const totalSent = todayMetrics['sent'] ?? 0;
		const bounceRate = totalSent > 0 ? (todayMetrics['bounced'] ?? 0) / totalSent : 0;
		const deferralRate = totalSent > 0 ? (todayMetrics['deferred'] ?? 0) / totalSent : 0;
		const errorRate = totalSent > 0 ? (todayMetrics['error'] ?? 0) / totalSent : 0;

		return c.json({
			ip,
			date: today,
			metrics: {
				sent: totalSent,
				delivered: todayMetrics['delivered'] ?? 0,
				bounced: todayMetrics['bounced'] ?? 0,
				deferred: todayMetrics['deferred'] ?? 0,
				rejected: todayMetrics['rejected'] ?? 0,
				errors: todayMetrics['error'] ?? 0,
			},
			rates: {
				bounceRate: Math.round(bounceRate * 10000) / 100,
				deferralRate: Math.round(deferralRate * 10000) / 100,
				errorRate: Math.round(errorRate * 10000) / 100,
			},
			warming: warmingState
				? {
						phase: warmingState.phase,
						currentDay: warmingState.currentDay,
						dailyCap: warmingState.dailyCap,
						sentToday: warmingState.sentToday,
						bounceRate: warmingState.bounceRate,
						deferralRate: warmingState.deferralRate,
					}
				: null,
			pool: ipPoolEntry
				? {
						pool: ipPoolEntry.pool,
						active: ipPoolEntry.active,
						blockReasons: ipPoolEntry.blockReasons,
					}
				: null,
			fcrdns,
			ipv6Spf,
			sourceAddress,
			dnsbl: dnsbl?.['overallStatus'] ?? 'unknown',
			dnsblListings: listedDnsblIds(config, dnsbl),
			dnsblUnmeasured: hasUnmeasuredDnsblZone(config, ip, dnsbl),
			dnsblCheckedAt: dnsblCheckedAt(config, ip, dnsbl),
			...dnsblUnknownReason(dnsbl, hasUnmeasuredDnsblZone(config, ip, dnsbl)),
		});
	});

	// GET /ip-reputation — list all IPs with summary
	app.get('/', async (c) => {
		const allIps = [...new Set([...config.ipPools.transactional, ...config.ipPools.campaign])];
		const now = Date.now();
		const today = new Date(now).toISOString().split('T')[0]!;
		const poolStatuses = await getPoolStatus(redis, config.ipPools);

		const summaries = await Promise.all(
			allIps.map(async (ip) => {
				const [metrics, warmingState, fcrdns, ipv6Spf, sourceAddress, dnsbl] = await Promise.all([
					getIpMetrics(redis, ip, today),
					getWarmingState(redis, ip),
					getFcrdnsReadiness(redis, ip),
					getIpv6SpfReadiness(redis, ip),
					getSourceAddressReadiness(redis, ip),
					getDnsblStatus(redis, ip),
				]);

				const ipPoolEntry = poolStatuses.find((p) => p.ip === ip);
				const totalSent = metrics['sent'] ?? 0;

				return {
					ip,
					sent: totalSent,
					delivered: metrics['delivered'] ?? 0,
					bounced: metrics['bounced'] ?? 0,
					deferred: metrics['deferred'] ?? 0,
					bounceRate:
						totalSent > 0 ? Math.round(((metrics['bounced'] ?? 0) / totalSent) * 10000) / 100 : 0,
					warmingPhase: warmingState?.phase ?? 'unknown',
					warmingDay: warmingState?.currentDay ?? 0,
					...(await narrowedProviders(redis, ip, warmingState)),
					...(await bulkSent(redis, ip, today, warmingState)),
					pool: ipPoolEntry?.pool ?? 'unknown',
					active: ipPoolEntry?.active ?? false,
					blockReasons: ipPoolEntry?.blockReasons ?? [],
					fcrdns,
					ipv6Spf,
					sourceAddress,
					dnsbl: dnsbl?.['overallStatus'] ?? 'unknown',
					dnsblListings: listedDnsblIds(config, dnsbl),
					dnsblUnmeasured: hasUnmeasuredDnsblZone(config, ip, dnsbl),
					dnsblCheckedAt: dnsblCheckedAt(config, ip, dnsbl),
					...dnsblUnknownReason(dnsbl, hasUnmeasuredDnsblZone(config, ip, dnsbl)),
				};
			})
		);

		const organizationParam = c.req.query('organizationId');
		const organizationId =
			organizationParam && organizationParam.length <= 128 ? organizationParam : undefined;
		const dnsblUnmeasuredByIp = new Map(
			summaries.map((summary) => [summary.ip, summary.dnsblUnmeasured])
		);
		const signals = await routingSignals(
			redis,
			organizationId,
			poolStatuses,
			dnsblUnmeasuredByIp,
			now
		);
		// The consumer's half of this snapshot is declared once, in
		// `@owlat/mta-protocol`: `delivery/warmingSync.ts` normalizes what
		// arrives here against `MtaIpReputationPayload`. This producer is
		// deliberately WIDER than that contract and weaker in two places — `dnsbl`
		// and `warmingPhase` are plain strings here, narrowed by the normalizer's
		// own guards — so it is NOT bound to it at compile time. A TEST binds it
		// instead: `__tests__/wireCompat.test.ts` drives this route and asserts its
		// response text equals `IP_REPUTATION_SNAPSHOT_BYTES`, then feeds the same
		// answer through the normalizer. Rename a field here and that fails; leave
		// it unpinned and the warming plane goes stale in silence.
		return c.json({
			date: today,
			ips: summaries,
			// The rows name only an address's first pool; the Deliverability Center
			// needs both lists verbatim to hand back exact IP_POOLS_* lines.
			pools: { transactional: config.ipPools.transactional, campaign: config.ipPools.campaign },
			routing: { generatedAt: now, signals },
			// The backend keeps this answer for the time it cannot reach this server,
			// when nobody else can say whether the organization's mail was stopped.
			...(organizationId
				? { isRelayAllowed: await isRelayAllowedByGlobalBreaker(redis, organizationId) }
				: {}),
		});
	});

	return app;
}
