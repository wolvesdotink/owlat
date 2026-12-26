/**
 * GET /health — Full system status
 * GET /metrics — Prometheus format metrics
 */

import type { Context } from 'hono';
import type Redis from 'ioredis';
import type { Queue } from 'groupmq';
import type { EmailJob } from '../types.js';
import { resolve as dnsResolve } from 'dns/promises';
import { X509Certificate } from 'node:crypto';
import type { MtaConfig } from '../config.js';
import { isRedisHealthy } from '../redis.js';
import { getPoolStatus } from '../scaling/ipPool.js';
import { getDnsblStatus } from '../intelligence/dnsbl.js';
import { getWarmingState } from '../intelligence/warming.js';
import { queueDepth, registry } from '../monitoring/collector.js';
import { getSmtpReachability } from './smtpReachability.js';
import { getFcrdnsReadiness } from '../scaling/fcrdns.js';
import { getIpv6SpfReadiness } from '../scaling/ipv6SpfReadiness.js';
import { getSourceAddressReadiness } from '../scaling/sourceAddressReadiness.js';
import { getEgressAddressReadiness } from '../scaling/egressAddressReadiness.js';
import { probeDelayedQueue } from '../queue/delayedOrphans.js';
import { countWaitingByClass } from '../queue/inspect.js';
import { QUEUE_LIMITS } from '../queue/intakeLimit.js';
import { MAIL_CLASSES, type MailClass } from '../queue/mailClass.js';
import { logger } from '../monitoring/logger.js';
import { readDkimSigningHolds, type DkimSigningHold } from '../smtp/dkimSigningHold.js';

const startTime = Date.now();
const CERTIFICATE_EXPIRY_WARNING_MS = 14 * 24 * 60 * 60 * 1_000;

export type SmtpTlsReadiness = {
	status: 'pass' | 'warn' | 'fail';
	hostname: string;
	isHostnameMatched: boolean;
	validFrom?: number;
	validTo?: number;
	reason?: string;
	checkedAt: number;
};

export function classifySmtpTlsCertificate(
	input: {
		hostname: string;
		isHostnameMatched: boolean;
		validFrom: number;
		validTo: number;
	},
	now: number
): SmtpTlsReadiness {
	if (!input.isHostnameMatched) {
		return { ...input, status: 'fail', reason: 'hostname-mismatch', checkedAt: now };
	}
	if (input.validFrom > now) {
		return { ...input, status: 'fail', reason: 'not-yet-valid', checkedAt: now };
	}
	if (input.validTo <= now) {
		return { ...input, status: 'fail', reason: 'expired', checkedAt: now };
	}
	if (input.validTo - now < CERTIFICATE_EXPIRY_WARNING_MS) {
		return { ...input, status: 'warn', reason: 'expires-within-14-days', checkedAt: now };
	}
	return { ...input, status: 'pass', checkedAt: now };
}

/**
 * Parse the configured STARTTLS certificate without exposing its PEM or subject.
 * `isAwaitingCertificate` marks a missing certificate whose files are watched
 * (bounce/tlsReload.ts): still a failure, since inbound mail that requires TLS
 * is refused meanwhile, but reported as pending rather than unconfigured.
 */
export function inspectSmtpTlsCertificate(
	certificatePem: string | undefined,
	hostname: string,
	now = Date.now(),
	isAwaitingCertificate = false
): SmtpTlsReadiness {
	if (!certificatePem) {
		return {
			status: 'fail',
			hostname,
			isHostnameMatched: false,
			reason: isAwaitingCertificate ? 'certificate-pending' : 'certificate-not-configured',
			checkedAt: now,
		};
	}
	try {
		const certificate = new X509Certificate(certificatePem);
		const validFrom = Date.parse(certificate.validFrom);
		const validTo = Date.parse(certificate.validTo);
		if (!Number.isFinite(validFrom) || !Number.isFinite(validTo)) {
			throw new Error('Certificate dates are invalid');
		}
		return classifySmtpTlsCertificate(
			{
				hostname,
				isHostnameMatched: certificate.checkHost(hostname) !== undefined,
				validFrom,
				validTo,
			},
			now
		);
	} catch {
		return {
			status: 'fail',
			hostname,
			isHostnameMatched: false,
			reason: 'certificate-invalid',
			checkedAt: now,
		};
	}
}

/**
 * Mail held because a sending domain that requires a DKIM signature has no
 * usable key. It degrades the MTA like a dead worker would: for those domains
 * nothing leaves, and the queue only grows. `held` names each domain and why,
 * so the operator knows which key to restore or which record to publish.
 */
export function dkimSigningReadiness(held: DkimSigningHold[]): {
	status: 'ok' | 'held';
	held: DkimSigningHold[];
} {
	return { status: held.length > 0 ? 'held' : 'ok', held };
}

/**
 * What waits in the queue, and which mail is refused because of it. Like the
 * delay set, a full queue does not degrade the MTA: a large campaign fills its
 * share in normal operation, and what keeps the queue from draining is reported
 * on its own.
 */
export function queueIntakeReadiness(waitingByClass: Record<MailClass, number>): {
	waiting: number;
	intake: Record<MailClass, { waiting: number; limit: number; isFull: boolean }>;
} {
	const waiting = MAIL_CLASSES.reduce((sum, mailClass) => sum + waitingByClass[mailClass], 0);
	const readiness = (mailClass: MailClass) => ({
		waiting: waitingByClass[mailClass],
		limit: QUEUE_LIMITS[mailClass],
		isFull: waiting > QUEUE_LIMITS[mailClass],
	});
	return {
		waiting,
		intake: {
			personal: readiness('personal'),
			transactional: readiness('transactional'),
			bulk: readiness('bulk'),
		},
	};
}

// Worker heartbeat tracking
const WORKER_HEARTBEAT_KEY = 'mta:worker:heartbeat';
/**
 * Seconds a heartbeat stays "fresh". A worker that has not written one within
 * this window is considered dead — regardless of whether it processed a job.
 */
export const WORKER_HEARTBEAT_TTL = 120;
/**
 * How often a live worker refreshes its heartbeat: a quarter of the freshness
 * window, so three consecutive misses are tolerated before it reads as dead.
 */
export const WORKER_HEARTBEAT_INTERVAL_MS = (WORKER_HEARTBEAT_TTL / 4) * 1_000;

/**
 * Record a worker heartbeat.
 *
 * Written when the worker starts, then refreshed on a timer for as long as the
 * worker lives (see startWorkerHeartbeat in queue/setup.ts), and additionally
 * after each processed job so a changed serverId beats immediately. Liveness is
 * therefore a property of the worker being up, not of it having traffic — an
 * idle install reports a live worker.
 */
export async function recordWorkerHeartbeat(redis: Redis, serverId: string): Promise<void> {
	await redis.hset(WORKER_HEARTBEAT_KEY, serverId, String(Date.now()));
	await redis.expire(WORKER_HEARTBEAT_KEY, WORKER_HEARTBEAT_TTL * 2);
}

/**
 * Create the health endpoint handler. `currentSmtpTlsCert` returns the inbound
 * certificate in service after any hot reload (bounce/tlsReload.ts); without it
 * the boot certificate from `config` is inspected.
 */
export function createHealthHandler(
	redis: Redis,
	config: MtaConfig,
	currentSmtpTlsCert: () => string | undefined = () => config.bounceServerTlsCert
) {
	return async (c: Context) => {
		const redisOk = await isRedisHealthy();

		// Get IP pool status
		const pools = await getPoolStatus(redis, config.ipPools);

		// Get DNSBL + warming status per IP
		const ipStatus = await Promise.all(
			pools.map(async (pool) => {
				const dnsbl = await getDnsblStatus(redis, pool.ip);
				const warmingState = await getWarmingState(redis, pool.ip);
				const fcrdns = await getFcrdnsReadiness(redis, pool.ip);
				const ipv6Spf = await getIpv6SpfReadiness(redis, pool.ip);
				const sourceAddress = await getSourceAddressReadiness(redis, pool.ip);
				const egressAddress = await getEgressAddressReadiness(redis, pool.ip);

				return {
					...pool,
					dnsbl: dnsbl?.['overallStatus'] ?? 'unknown',
					fcrdns,
					ipv6Spf,
					sourceAddress,
					egressAddress,
					warming: warmingState
						? {
								phase: warmingState.phase,
								day: warmingState.currentDay,
								dailyCap: warmingState.dailyCap === Infinity ? 'unlimited' : warmingState.dailyCap,
								sentToday: warmingState.sentToday,
								bounceRate: warmingState.bounceRate,
							}
						: null,
				};
			})
		);

		// Check for emergency state
		const allIpsBlocked = (await redis.get('mta:emergency:all_ips_blocked')) === '1';

		// ── Extended health checks ──

		// Worker liveness check
		const workerStatus = await checkWorkerLiveness(redis, config.serverId);

		// DNS resolver health
		const dnsOk = await checkDnsResolver();

		// Real TCP/25 reachability from every configured source IP. Cached by the
		// probe module so normal health polling does not hammer the remote MX.
		const sendingIps = [...new Set([...config.ipPools.transactional, ...config.ipPools.campaign])];
		const smtpProbe = await getSmtpReachability(sendingIps);
		const smtpTls = inspectSmtpTlsCertificate(
			currentSmtpTlsCert(),
			config.ehloHostname,
			Date.now(),
			config.bounceServerTlsPaths !== undefined
		);

		// Delay-set integrity. Deliberately NOT folded into `degraded` below: a
		// leak in the retry ladder is not a reason to tell an operator their
		// delivery path is down, and the two failures want different answers.
		// It is loud where it belongs — the MTA's own log, and `owlat doctor`.
		const [queueProbe, waitingByClass] = await Promise.all([
			probeDelayedQueue(redis),
			countWaitingByClass(redis),
		]);
		const intake = queueIntakeReadiness(waitingByClass);
		if (queueProbe.status === 'orphaned') {
			logger.warn(
				queueProbe,
				'Delayed queue holds overdue jobs with no payload — these can never be delivered and nothing will reclaim them'
			);
		}

		const dkimSigning = dkimSigningReadiness(
			redisOk ? await readDkimSigningHolds(redis).catch(() => []) : []
		);

		// Determine overall status
		const identityNotReady = ipStatus.some(
			(ip) =>
				!ip.fcrdns ||
				(ip.fcrdns.verdict !== 'pass' && ip.fcrdns.verdict !== 'warn' && !ip.fcrdns.overridden)
		);
		const degraded =
			!redisOk ||
			allIpsBlocked ||
			identityNotReady ||
			!workerStatus.alive ||
			!dnsOk ||
			smtpProbe.status !== 'ok' ||
			dkimSigning.status === 'held';
		const tlsDegraded = smtpTls.status === 'fail';
		const status = degraded || tlsDegraded ? 'degraded' : 'ok';

		return c.json({
			status,
			uptime: Math.floor((Date.now() - startTime) / 1000),
			redis: redisOk ? 'connected' : 'disconnected',
			serverId: config.serverId,
			ips: ipStatus,
			emergency: { allIpsBlocked },
			worker: workerStatus,
			dns: dnsOk ? 'ok' : 'unreachable',
			smtpOutbound: smtpProbe,
			smtpTls,
			dkimSigning,
			queue: { ...queueProbe, ...intake },
		});
	};
}

/**
 * Check if the GroupMQ worker is alive based on its heartbeat: alive means a
 * running worker refreshed the key within WORKER_HEARTBEAT_TTL seconds, which
 * an idle worker does on its own timer.
 */
async function checkWorkerLiveness(
	redis: Redis,
	serverId: string
): Promise<{
	alive: boolean;
	lastHeartbeat?: number;
	secondsSinceHeartbeat?: number;
}> {
	try {
		const lastBeat = await redis.hget(WORKER_HEARTBEAT_KEY, serverId);
		if (!lastBeat) {
			return { alive: false };
		}

		const lastBeatMs = parseInt(lastBeat, 10);
		const secondsSince = Math.floor((Date.now() - lastBeatMs) / 1000);

		return {
			alive: secondsSince < WORKER_HEARTBEAT_TTL,
			lastHeartbeat: lastBeatMs,
			secondsSinceHeartbeat: secondsSince,
		};
	} catch {
		return { alive: false };
	}
}

/**
 * Check DNS resolver health by resolving a well-known domain
 */
async function checkDnsResolver(): Promise<boolean> {
	try {
		const records = await dnsResolve('dns.google', 'A');
		return records.length > 0;
	} catch {
		try {
			// Fallback to another well-known domain
			const records = await dnsResolve('one.one.one.one', 'A');
			return records.length > 0;
		} catch {
			return false;
		}
	}
}

/**
 * Create the Prometheus metrics endpoint
 */
export function createMetricsHandler(queue: Queue<EmailJob>) {
	return async (c: Context) => {
		queueDepth.set({ state: 'waiting' }, await queue.getWaitingCount());
		const metrics = await registry.metrics();
		return c.text(metrics, 200, {
			'Content-Type': registry.contentType,
		});
	};
}
