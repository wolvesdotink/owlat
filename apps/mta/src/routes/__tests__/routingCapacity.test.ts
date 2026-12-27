import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Redis from 'ioredis-mock';
import { Hono } from 'hono';
import type RealRedis from 'ioredis';
import {
	acceptedRelayReasonsHeader,
	MTA_OPT_IN_RELAY_REASONS,
	type MtaOptInRelayReason,
	type MtaRoutingDecisionResponse,
} from '@owlat/mta-protocol';
import type { AuthEnv } from '../../__tests__/helpers/honoAuth.js';
import { makeCtxWithIp, makeDestination } from '../../__tests__/helpers/dispatchCtx.js';
import { createOwlatJob } from '../../__tests__/helpers/fixtures.js';
import type { MtaConfig } from '../../config.js';
import type { EmailJob } from '../../types.js';
import { warmingCapPhase } from '../../dispatch/phases/warmingCap.js';
import * as orgLimits from '../../intelligence/orgLimits.js';
import { initializeWarming } from '../../intelligence/warming.js';
import {
	warmingProviderStateKey,
	warmingReservationsKey,
	warmingStateKey,
} from '../../intelligence/warmingKeys.js';
import { recordProviderWarmingSend } from '../../intelligence/warmingProviderStore.js';
import { initializePools, setIpPoolBlock } from '../../scaling/ipPool.js';
import { createRoutingDecisionHandler, readRoutingLease } from '../routingDecision.js';

vi.mock('../../monitoring/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../smtp/destinationProvider.js', () => ({
	resolveDestinationSnapshot: vi.fn().mockResolvedValue({
		providerKey: 'microsoft',
		mx: {
			status: 'deliverable',
			source: 'mx',
			hosts: [{ exchange: 'mx.example.com', priority: 5 }],
		},
	}),
}));

const FIRST_IP = '192.0.2.10';
const SECOND_IP = '192.0.2.11';
const ORG = 'org-1';
const TODAY = '2026-07-27';
const NOW = new Date(`${TODAY}T09:10:00.000Z`);

let redis: RealRedis;
let config: MtaConfig;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	redis = new Redis() as unknown as RealRedis;
	await redis.flushall();
	await usePool([FIRST_IP]);
});

afterEach(() => {
	vi.useRealTimers();
});

async function usePool(ips: string[], cap = 5): Promise<void> {
	const ipPools = { transactional: ips, campaign: ips };
	config = { ipPools } as MtaConfig;
	for (const ip of ips) {
		await redis.hset(`mta:fcrdns:${ip}`, 'verdict', 'pass', 'checkedAt', '1');
		await initializeWarming(redis, ip);
		await redis.hset(warmingStateKey(ip), 'dailyCap', String(cap));
	}
	await initializePools(redis, ipPools);
}

/** Use up what an IP may send today. */
async function fill(ip: string): Promise<void> {
	await redis.hset(warmingStateKey(ip), 'sentToday', '1000000', 'sentTodayReset', TODAY);
}

/** Leave the mailbox provider the smallest part of the IP's day, and use it up. */
async function useUpProviderPart(ip: string): Promise<void> {
	await redis.hset(warmingProviderStateKey(ip, 'microsoft'), {
		capMultiplier: '0.05',
		sentToday: '1000000',
		sentTodayReset: TODAY,
	});
}

async function openGlobalBreaker(status: 'open' | 'half-open'): Promise<void> {
	const [stateKey] = await breakerStateKeys();
	await redis.hset(stateKey!, 'status', status, 'cooldownUntil', String(Date.now() - 1));
}

/** The breaker owns its key; find it by letting the breaker write it once. */
async function breakerStateKeys(): Promise<string[]> {
	const { recordOutcome } = await import('../../intelligence/circuitBreaker.js');
	await recordOutcome(redis, ORG, 'delivered');
	const buffers = await redis.keys('*{org-1}*');
	return [buffers[0]!.replace(/[^:]+$/, 'state')];
}

async function decide(
	options: {
		messageId?: string;
		accepts?: readonly MtaOptInRelayReason[];
		allowWarmupOverflow?: boolean;
		deliveryDomain?: 'production' | 'member_test';
	} = {}
): Promise<MtaRoutingDecisionResponse> {
	const app = new Hono<AuthEnv>();
	app.use('/send/decision', async (c, next) => {
		c.set('auth', { isMasterKey: true });
		await next();
	});
	app.post('/send/decision', createRoutingDecisionHandler(redis, config));
	const messageId = options.messageId ?? 'send-1';
	const response = await app.request('/send/decision', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...acceptedRelayReasonsHeader(options.accepts ?? MTA_OPT_IN_RELAY_REASONS),
		},
		body: JSON.stringify({
			messageId,
			workAttemptId: `work-${messageId}`,
			routingReentryToken: 'reentry-1',
			startedAt: Date.now(),
			deliveryDomain: options.deliveryDomain ?? 'production',
			messageType: 'transactional',
			organizationId: ORG,
			recipient: 'person@example.com',
			from: 'sender@example.org',
			candidateProvider: 'mta',
			ipPool: 'transactional',
			allowWarmupOverflow: options.allowWarmupOverflow ?? true,
		}),
	});
	expect(response.status).toBe(200);
	return (await response.json()) as MtaRoutingDecisionResponse;
}

async function leaseOf(decision: MtaRoutingDecisionResponse) {
	if (decision.decision !== 'mta') throw new Error(`expected mta, got ${decision.decision}`);
	const read = await readRoutingLease(redis, decision.lease.token);
	if (read.status !== 'ok') throw new Error('lease not stored');
	return read.lease;
}

const reservedOn = (ip: string) => redis.zcard(warmingReservationsKey(ip, TODAY));

describe('the own server is asked for all its room before the relay', () => {
	it('sends from another IP when the selected one is full', async () => {
		await usePool([FIRST_IP, SECOND_IP]);
		await fill(FIRST_IP);

		// The pool is round-robin, so two messages start at different IPs.
		for (const messageId of ['send-1', 'send-2']) {
			const lease = await leaseOf(await decide({ messageId }));
			expect(lease).toMatchObject({ ip: SECOND_IP, warmingReservation: { ip: SECOND_IP } });
		}
		expect(await reservedOn(FIRST_IP)).toBe(0);
	});

	it('sends from another IP when the mailbox provider takes no more from the first', async () => {
		await usePool([FIRST_IP, SECOND_IP]);
		await useUpProviderPart(FIRST_IP);

		for (const messageId of ['send-1', 'send-2']) {
			expect((await leaseOf(await decide({ messageId }))).ip).toBe(SECOND_IP);
		}
		expect(await reservedOn(FIRST_IP)).toBe(0);
	});

	it('hands the message to the relay once no IP has room, and keeps no slot', async () => {
		await usePool([FIRST_IP, SECOND_IP]);
		await fill(FIRST_IP);
		await useUpProviderPart(SECOND_IP);

		expect(await decide()).toEqual({ decision: 'relay', reason: 'warmup_overflow' });
		expect(await reservedOn(SECOND_IP)).toBe(0);
	});

	it('does not use an IP that is blocked', async () => {
		await usePool([FIRST_IP, SECOND_IP]);
		await fill(FIRST_IP);
		await setIpPoolBlock(redis, SECOND_IP, 'dnsbl', true);

		expect(await decide()).toEqual({ decision: 'relay', reason: 'warmup_overflow' });
	});

	it('keeps mail without a relay on the own server', async () => {
		await fill(FIRST_IP);

		expect(await decide({ allowWarmupOverflow: false, accepts: [] })).toMatchObject({
			decision: 'mta',
		});
	});
});

describe('the organization’s send limit', () => {
	beforeEach(async () => {
		await orgLimits.setOrgLimits(redis, ORG, 1, 1);
		await orgLimits.checkAndIncrement(redis, ORG, 'an-earlier-message');
	});

	it('sends the rest through the relay and counts nothing for it', async () => {
		expect(await decide()).toEqual({ decision: 'relay', reason: 'sending_limit' });
		expect((await orgLimits.getOrgUsage(redis, ORG)).hourlySent).toBe(1);
		expect(await reservedOn(FIRST_IP)).toBe(0);
	});

	it.each([
		['did not say it understands the reason', { accepts: [] }],
		['has no relay for it', { allowWarmupOverflow: false }],
	] as const)('leaves the mail here for a caller that %s', async (_label, options) => {
		const lease = await leaseOf(await decide(options));
		expect(lease.switchesAtSendingLimit).toBeUndefined();
	});

	it('is remembered on the lease while there is room', async () => {
		await orgLimits.setOrgLimits(redis, ORG, 10, 10);
		expect((await leaseOf(await decide())).switchesAtSendingLimit).toBe(true);
	});

	it.each(['open', 'half-open'] as const)(
		'never leads to the relay while the organization’s breaker is %s',
		async (status) => {
			await openGlobalBreaker(status);
			expect(await decide()).toMatchObject({ decision: 'defer', reason: 'global_safety' });
		}
	);
});

describe('no own IP that can send', () => {
	beforeEach(async () => {
		await setIpPoolBlock(redis, FIRST_IP, 'dnsbl', true);
	});

	it('leads to the relay only for a caller that said it has one', async () => {
		expect(await decide({ allowWarmupOverflow: false, accepts: ['no_owned_ip'] })).toEqual({
			decision: 'relay',
			reason: 'no_owned_ip',
		});
		expect(await decide({ accepts: ['sending_limit'] })).toMatchObject({
			decision: 'defer',
			reason: 'no_owned_ip',
		});
	});

	it.each(['open', 'half-open'] as const)(
		'reports the safety stop instead while the organization’s breaker is %s',
		async (status) => {
			await openGlobalBreaker(status);
			for (const accepts of [MTA_OPT_IN_RELAY_REASONS, []]) {
				expect(await decide({ accepts })).toMatchObject({
					decision: 'defer',
					reason: 'global_safety',
				});
			}
		}
	);
});

/**
 * Many decisions are given before the first message is counted, so several
 * messages find the provider's part used up only when they are due. Each trip
 * back costs one of the message's few routing tries. The two IPs may give the
 * provider 10 messages between them, so a burst of 40 is far more than fits.
 */
it('gets a burst out within the routing tries of every message', async () => {
	await usePool([FIRST_IP, SECOND_IP], 100);
	for (const ip of [FIRST_IP, SECOND_IP]) {
		await redis.hset(warmingProviderStateKey(ip, 'microsoft'), {
			capMultiplier: '0.01',
			sentToday: '0',
			sentTodayReset: TODAY,
		});
	}

	const waiting = Array.from({ length: 40 }, (_, index) => ({ id: `send-${index}`, tries: 0 }));
	const carried = { own: 0, relay: 0 };
	let mostTries = 0;
	while (waiting.length > 0) {
		const round = waiting.splice(0);
		const queued: Array<{ message: (typeof round)[number]; job: EmailJob }> = [];
		for (const message of round) {
			message.tries += 1;
			mostTries = Math.max(mostTries, message.tries);
			const decision = await decide({ messageId: message.id });
			if (decision.decision === 'relay') {
				carried.relay += 1;
				continue;
			}
			const lease = await leaseOf(decision);
			queued.push({
				message,
				job: createOwlatJob({
					messageId: message.id,
					ipPool: 'transactional',
					routingLease: lease,
					routingReentryToken: 'reentry-1',
				}),
			});
		}
		for (const { message, job } of queued) {
			const ip = job.routingLease!.ip!;
			const outcome = await warmingCapPhase.run(
				{ redis, config },
				makeCtxWithIp({
					job,
					ip,
					pool: 'transactional',
					destination: makeDestination({ providerKey: 'microsoft' }),
					eligibilityGeneration: job.routingLease!.eligibilityGeneration!,
				})
			);
			if (outcome.kind === 'continue') {
				carried.own += 1;
				await recordProviderWarmingSend(
					redis,
					{ ip, provider: 'microsoft', utcDate: TODAY },
					'transactional'
				);
			} else {
				expect(outcome.kind).toBe('routing_reentry');
				waiting.push(message);
			}
		}
	}

	expect(carried.own + carried.relay).toBe(40);
	expect(carried.own).toBeGreaterThan(0);
	expect(carried.relay).toBeGreaterThan(0);
	expect(mostTries).toBeLessThanOrEqual(3);
});
