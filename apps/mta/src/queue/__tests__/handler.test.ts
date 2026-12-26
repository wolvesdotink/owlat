import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Redis from 'ioredis-mock';
import type { Queue, ReservedJob } from 'groupmq';

vi.mock('../../smtp/sender.js', () => ({ sendToMx: vi.fn() }));
vi.mock('../../smtp/destinationProvider.js', () => ({
	resolveDestinationSnapshot: vi.fn(async (_redis: unknown, domain: string) => ({
		recipientDomain: domain,
		providerKey: 'other',
		throttleKey: domain,
		mx: {
			status: 'deliverable',
			source: 'mx',
			hosts: [{ exchange: `mx.${domain}`, priority: 0 }],
		},
		daneDiscoveryAuthenticated: true,
	})),
}));
vi.mock('../../intelligence/circuitBreaker.js', () => ({
	canSend: vi.fn().mockResolvedValue({ allowed: true, state: 'closed', generation: 0 }),
	canSendScope: vi.fn().mockResolvedValue({ allowed: true, state: 'closed', generation: 0 }),
	releaseHalfOpenProbe: vi.fn().mockResolvedValue(undefined),
	reserveHalfOpenProbe: vi.fn().mockResolvedValue(true),
	recordOutcome: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../intelligence/domainThrottle.js', () => ({
	acquireSlot: vi.fn().mockResolvedValue(true),
	recordSuccess: vi.fn().mockResolvedValue(undefined),
	recordDefer: vi.fn().mockResolvedValue(undefined),
	recordReject: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../intelligence/smtpResponse.js', () => ({
	shouldDefer: vi.fn().mockResolvedValue(0),
	recordResponse: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../intelligence/warming.js', () => ({
	checkCap: vi.fn().mockResolvedValue({ allowed: true, sentToday: 0, dailyCap: Infinity }),
	ensureWarmingReservation: vi.fn(),
	getDailyCap: vi.fn().mockResolvedValue(Infinity),
	releaseWarmingSlot: vi.fn().mockResolvedValue(undefined),
	recordSend: vi.fn().mockResolvedValue(undefined),
	recordBounce: vi.fn().mockResolvedValue(undefined),
	recordDeferral: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../intelligence/suppressionList.js', () => ({
	isSuppressed: vi.fn().mockResolvedValue(false),
	suppress: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../intelligence/orgLimits.js', () => ({
	check: vi.fn().mockResolvedValue({ allowed: true }),
	checkAndIncrement: vi.fn().mockResolvedValue({ allowed: true }),
}));
vi.mock('../../intelligence/contentScreening.js', () => ({
	screenContent: vi.fn().mockResolvedValue({ allowed: true }),
}));
vi.mock('../../scaling/ipPool.js', () => ({
	selectIpWithLease: vi.fn().mockResolvedValue({ ip: '10.0.0.1', eligibilityGeneration: 1 }),
	isIpEligibilityLeaseValid: vi.fn().mockResolvedValue(true),
	otherIpLeases: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../scaling/poolRules.js', () => ({
	resolvePool: vi.fn().mockResolvedValue({ pool: 'transactional' }),
}));
vi.mock('../../scaling/degradation.js', () => ({
	shouldBackoffDomain: vi.fn().mockResolvedValue({ backoff: false }),
	recordDomainFailure: vi.fn().mockResolvedValue(undefined),
	clearDomainFailure: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../webhooks/convexNotifier.js', () => ({
	notifyConvex: vi.fn().mockResolvedValue(true),
	queueConvexWebhook: vi.fn(),
}));
vi.mock('../../monitoring/collector.js', () => ({
	registry: { registerMetric: vi.fn() },
	emailsSentTotal: { inc: vi.fn() },
	dkimSignatureWithheldTotal: { inc: vi.fn() },
	record: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../monitoring/deliveryLogger.js', () => ({
	logDeliveryEvent: vi.fn().mockResolvedValue(undefined),
}));
const loggerMock = vi.hoisted(() => {
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
	return { logger, jobLogger: vi.fn((_job: unknown) => logger) };
});
vi.mock('../../monitoring/logger.js', () => loggerMock);

import { handleEmailJob } from '../handler.js';
import type { EmailJob } from '../../types.js';
import type { MtaConfig } from '../../config.js';
import type { CtxWithProviderPressure } from '../../dispatch/types.js';
import { createOwlatHostConfig } from '../../__tests__/helpers/fixtures.js';
import { deferBudgetKey, MAX_DEFER_SUCCESSORS_PER_MESSAGE } from '../deferBudget.js';
import { generateKeyPairSync } from 'crypto';
import { clearCache as clearDkimCache, setDkimKey } from '../../smtp/dkimStore.js';
import { DkimSignatureUnavailableError, clearDkimPublicationCache } from '../../smtp/dkim.js';
import { readDkimSigningHolds } from '../../smtp/dkimSigningHold.js';
import { ContentMissingError, putContent, UPLOAD_HOLD_MS } from '../contentStore.js';

/** The longest wait a receiver can ask for: one hour. */
const MAX_GREYLIST_DELAY_MS = 60 * 60 * 1000;

const createConfig = (overrides: Partial<MtaConfig> = {}): MtaConfig =>
	createOwlatHostConfig({ maxMessageAgeMs: 4 * 24 * 60 * 60 * 1000, ...overrides });

function createJob(overrides: Partial<EmailJob> = {}): EmailJob {
	return {
		messageId: 'msg-001',
		intakeReceiptId: 'work-attempt-1',
		to: 'user@example.com',
		from: 'sender@owlat.com',
		subject: 'Test',
		html: '<p>Hello</p>',
		ipPool: 'transactional',
		organizationId: 'org-1',
		dkimDomain: 'owlat.com',
		firstEnqueuedAt: Date.now(),
		...overrides,
	};
}

function createGovernedJob(overrides: Partial<EmailJob> = {}): EmailJob {
	return createJob({
		deliveryDomain: 'production',
		routingLease: {
			token: 'lease-1',
			destinationProvider: 'other',
			probe: true,
			globalProbe: true,
			ip: '10.0.0.1',
			eligibilityGeneration: 1,
			globalBreakerGeneration: 0,
			providerBreakerGeneration: 0,
		},
		routingReentry: {
			envelopeInput: { kind: 'transactional' },
			retryState: { attempt: 1, startedAt: Date.now(), idempotencyKey: 'msg-001' },
		},
		routingReentryToken: 'reentry-token',
		workAttemptId: 'work-attempt-1',
		...overrides,
	});
}

function createAttempt(job = createJob()): CtxWithProviderPressure {
	return {
		job,
		domain: 'example.com',
		destination: {
			recipientDomain: 'example.com',
			providerKey: 'other',
			throttleKey: 'example.com',
			mx: {
				status: 'deliverable',
				source: 'mx',
				hosts: [{ exchange: 'mx.example.com', priority: 0 }],
			},
			daneDiscoveryAuthenticated: true,
		},
		fromDomain: 'owlat.com',
		pool: 'transactional',
		dedicatedIp: undefined,
		ip: '10.0.0.1',
		eligibilityGeneration: 1,
		providerVolumePressure: 0,
		utcDate: '2026-07-22',
	};
}

/**
 * Wrap an EmailJob in the GroupMQ ReservedJob envelope the worker hands the
 * handler. `attempts` / `maxAttempts` / `timestamp` mirror the real reserve.
 */
function reserve(
	data: EmailJob,
	envelope: Partial<ReservedJob<EmailJob>> = {}
): ReservedJob<EmailJob> {
	return {
		id: 'job-1',
		groupId: 'transactional:example.com',
		data,
		attempts: 0,
		maxAttempts: 5,
		seq: 1,
		timestamp: data.firstEnqueuedAt ?? Date.now(),
		orderMs: 0,
		score: 0,
		deadlineAt: 0,
		...envelope,
	};
}

/**
 * A queue stub exposing only the `add` the handler uses for defer re-enqueue.
 * `add` returns a fake Job-shaped object — the handler ignores the return.
 */
function createQueueStub(): Pick<Queue<EmailJob>, 'add' | 'getJob'> & {
	add: ReturnType<typeof vi.fn>;
	getJob: ReturnType<typeof vi.fn>;
} {
	return {
		add: vi.fn().mockResolvedValue({ id: 'requeued-1' }),
		getJob: vi.fn().mockResolvedValue(null),
	};
}

/**
 * Assert a jittered delay falls within ±15% of the base value.
 * Matches the withJitter() helper in handler.ts (jitterFactor in [0.85, 1.15]).
 */
function expectJitteredDelay(actual: number, base: number) {
	expect(actual).toBeGreaterThanOrEqual(Math.round(base * 0.85));
	expect(actual).toBeLessThanOrEqual(Math.round(base * 1.15));
}

const DAY_MS = 24 * 60 * 60 * 1000;

describe('handleEmailJob', () => {
	let redis: InstanceType<typeof Redis>;
	let config: MtaConfig;
	let queue: ReturnType<typeof createQueueStub>;

	afterEach(() => {
		vi.useRealTimers();
	});

	beforeEach(async () => {
		vi.resetAllMocks();
		redis = new Redis();
		await redis.flushall();
		config = createConfig();
		queue = createQueueStub();

		// Re-establish default mock implementations after resetAllMocks
		const sender = await import('../../smtp/sender.js');
		vi.mocked(sender.sendToMx).mockResolvedValue({
			success: true,
			smtpCode: 250,
			smtpResponse: '250 OK',
			remoteMessageId: 'default-remote-id@mx.example.com',
		});

		const cb = await import('../../intelligence/circuitBreaker.js');
		vi.mocked(cb.canSend).mockResolvedValue({ allowed: true, state: 'closed', generation: 0 });
		vi.mocked(cb.canSendScope).mockResolvedValue({
			allowed: true,
			state: 'closed',
			generation: 0,
		});
		vi.mocked(cb.releaseHalfOpenProbe).mockResolvedValue(undefined);
		vi.mocked(cb.reserveHalfOpenProbe).mockResolvedValue(true);
		vi.mocked(cb.recordOutcome).mockResolvedValue(undefined);

		const dt = await import('../../intelligence/domainThrottle.js');
		vi.mocked(dt.acquireSlot).mockResolvedValue(true);
		vi.mocked(dt.recordSuccess).mockResolvedValue(undefined);
		vi.mocked(dt.recordDefer).mockResolvedValue(undefined);
		vi.mocked(dt.recordReject).mockResolvedValue(undefined);

		const smtp = await import('../../intelligence/smtpResponse.js');
		vi.mocked(smtp.shouldDefer).mockResolvedValue(0);
		vi.mocked(smtp.recordResponse).mockResolvedValue(undefined);

		const warm = await import('../../intelligence/warming.js');
		vi.mocked(warm.checkCap).mockResolvedValue({ allowed: true, sentToday: 0, dailyCap: Infinity });
		vi.mocked(warm.ensureWarmingReservation).mockResolvedValue({ allowed: true });
		vi.mocked(warm.releaseWarmingSlot).mockResolvedValue(undefined);
		vi.mocked(warm.recordSend).mockResolvedValue(undefined);
		vi.mocked(warm.recordBounce).mockResolvedValue(undefined);
		vi.mocked(warm.recordDeferral).mockResolvedValue(undefined);

		const supp = await import('../../intelligence/suppressionList.js');
		vi.mocked(supp.isSuppressed).mockResolvedValue(false);
		vi.mocked(supp.suppress).mockResolvedValue(undefined);

		const org = await import('../../intelligence/orgLimits.js');
		vi.mocked(org.check).mockResolvedValue({ allowed: true });
		vi.mocked(org.checkAndIncrement).mockResolvedValue({ allowed: true });

		const cs = await import('../../intelligence/contentScreening.js');
		vi.mocked(cs.screenContent).mockResolvedValue({ allowed: true });

		const ip = await import('../../scaling/ipPool.js');
		vi.mocked(ip.selectIpWithLease).mockResolvedValue({
			ip: '10.0.0.1',
			eligibilityGeneration: 1,
		});
		vi.mocked(ip.isIpEligibilityLeaseValid).mockResolvedValue(true);
		vi.mocked(ip.otherIpLeases).mockResolvedValue([]);

		const pr = await import('../../scaling/poolRules.js');
		vi.mocked(pr.resolvePool).mockResolvedValue({ pool: 'transactional' });

		const deg = await import('../../scaling/degradation.js');
		vi.mocked(deg.shouldBackoffDomain).mockResolvedValue({ backoff: false });
		vi.mocked(deg.recordDomainFailure).mockResolvedValue(undefined);
		vi.mocked(deg.clearDomainFailure).mockResolvedValue(undefined);

		const wh = await import('../../webhooks/convexNotifier.js');
		vi.mocked(wh.notifyConvex).mockResolvedValue(true);
		vi.mocked(wh.queueConvexWebhook).mockImplementation(async (event, webhookConfig, client) => {
			await wh.notifyConvex(event, webhookConfig, client);
			return 'outbox-test';
		});

		const mc = await import('../../monitoring/collector.js');
		vi.mocked(mc.record).mockResolvedValue(undefined);

		const dl = await import('../../monitoring/deliveryLogger.js');
		vi.mocked(dl.logDeliveryEvent).mockResolvedValue(undefined);
	});

	async function run(data: EmailJob, envelope: Partial<ReservedJob<EmailJob>> = {}) {
		const intakeReceiptId = data.intakeReceiptId ?? data.workAttemptId ?? data.messageId;
		if (!(await redis.get(`mta:work-attempts:${intakeReceiptId}`))) {
			await redis.set(
				`mta:work-attempts:${intakeReceiptId}`,
				JSON.stringify({ state: 'reserved', messageId: data.messageId, reservedAt: Date.now() })
			);
		}
		return handleEmailJob(
			reserve(data, envelope),
			queue as unknown as Queue<EmailJob>,
			redis,
			config
		);
	}

	it('delivers successfully and records to all systems', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { recordOutcome } = await import('../../intelligence/circuitBreaker.js');
		const { recordSuccess } = await import('../../intelligence/domainThrottle.js');
		const { recordSend } = await import('../../intelligence/warming.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
		const { clearDomainFailure } = await import('../../scaling/degradation.js');

		vi.mocked(sendToMx).mockResolvedValue({
			success: true,
			smtpCode: 250,
			smtpResponse: '250 OK <remote-id@mx.example.com>',
			remoteMessageId: 'remote-id@mx.example.com',
		});

		await run(createJob());

		expect(sendToMx).toHaveBeenCalled();
		expect(recordOutcome).toHaveBeenCalledWith(
			redis,
			'org-1',
			'delivered',
			config,
			'other',
			undefined,
			expect.stringMatching(/^effect:v1:/)
		);
		expect(recordSuccess).toHaveBeenCalled();
		expect(recordSend).toHaveBeenCalled();
		expect(clearDomainFailure).toHaveBeenCalled();
		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'sent', messageId: 'msg-001' }),
			config,
			redis
		);
		// A delivered job is never re-enqueued.
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('replays an uncertain reservation as ambiguous without another SMTP call', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { isSuppressed } = await import('../../intelligence/suppressionList.js');
		const { markSmtpOutcomeUncertain, reserveSmtpOutcome } =
			await import('../smtpOutcomeJournal.js');
		const fresh = await reserveSmtpOutcome(redis, 'job-1', 'msg-001', createAttempt(), {
			now: Date.now(),
			capacity: config.smtpOutcomeJournalMaxSize,
		});
		if (fresh.kind !== 'fresh') throw new Error('expected fresh reservation');
		await markSmtpOutcomeUncertain(redis, fresh.entry, fresh.raw);
		vi.mocked(isSuppressed).mockResolvedValue(true);

		await run(createJob());

		expect(sendToMx).not.toHaveBeenCalled();
		expect(isSuppressed).not.toHaveBeenCalled();
		const { queueConvexWebhook } = await import('../../webhooks/convexNotifier.js');
		expect(queueConvexWebhook).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'failed', messageId: 'msg-001' }),
			config,
			redis,
			'dispatch:msg-001:failed'
		);
	});

	it('does not repeat SMTP when the result-journal write fails after the network call', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		vi.mocked(sendToMx).mockImplementation(async (...args) => {
			const beforeDataBodyWrite = args[6] as (() => Promise<void>) | undefined;
			await beforeDataBodyWrite?.();
			return {
				success: true,
				smtpCode: 250,
				smtpResponse: '250 OK',
				remoteMessageId: 'default-remote-id@mx.example.com',
			};
		});
		const originalEval = redis.eval.bind(redis);
		const evalSpy = vi.spyOn(redis, 'eval').mockImplementation(async (...args: unknown[]) => {
			if (String(args[0]).includes('current == ARGV[1]')) {
				throw new Error('journal response lost');
			}
			return await (originalEval as (...inner: unknown[]) => Promise<unknown>)(...args);
		});

		await expect(run(createJob())).rejects.toThrow('journal response lost');
		evalSpy.mockRestore();
		await run(createJob());

		expect(sendToMx).toHaveBeenCalledTimes(1);
	});

	it('keeps a completed result until terminal outbox persistence succeeds', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { queueConvexWebhook } = await import('../../webhooks/convexNotifier.js');
		const { recordOutcome } = await import('../../intelligence/circuitBreaker.js');
		const { isSuppressed } = await import('../../intelligence/suppressionList.js');
		const { resolveDestinationSnapshot } = await import('../../smtp/destinationProvider.js');
		vi.mocked(queueConvexWebhook)
			.mockRejectedValueOnce(new Error('outbox unavailable'))
			.mockResolvedValue('outbox-recovered');

		await expect(run(createJob())).rejects.toThrow('outbox unavailable');
		vi.mocked(isSuppressed).mockResolvedValue(true);
		await run(createJob());

		expect(sendToMx).toHaveBeenCalledTimes(1);
		expect(queueConvexWebhook).toHaveBeenCalledTimes(2);
		expect(recordOutcome).toHaveBeenCalledTimes(1);
		expect(resolveDestinationSnapshot).toHaveBeenCalledTimes(1);
		expect(isSuppressed).toHaveBeenCalledTimes(1);
		expect(queueConvexWebhook).toHaveBeenLastCalledWith(
			expect.objectContaining({ event: 'sent', messageId: 'msg-001' }),
			config,
			redis,
			'dispatch:msg-001:sent'
		);
	});

	it('retains a terminal tombstone when its response is lost before GroupMQ ACK', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { recordOutcome } = await import('../../intelligence/circuitBreaker.js');
		const originalEval = redis.eval.bind(redis);
		let loseTerminalizationResponse = true;
		const evalSpy = vi.spyOn(redis, 'eval').mockImplementation(async (...args: unknown[]) => {
			const result = await (originalEval as (...inner: unknown[]) => Promise<unknown>)(...args);
			if (
				loseTerminalizationResponse &&
				String(args[0]).includes("redis.call('ZREM', KEYS[2], KEYS[1])")
			) {
				loseTerminalizationResponse = false;
				throw new Error('terminalization response lost');
			}
			return result;
		});

		await expect(run(createJob())).rejects.toThrow('terminalization response lost');
		evalSpy.mockRestore();
		await run(createJob());

		expect(sendToMx).toHaveBeenCalledTimes(1);
		expect(recordOutcome).toHaveBeenCalledTimes(1);
	});

	it('reconciles an accepted SMTP-defer successor before age changes on replay', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { queueConvexWebhook } = await import('../../webhooks/convexNotifier.js');
		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 451,
			error: '451 4.7.1 retry later',
		});
		const originalEval = redis.eval.bind(redis);
		let rejectTerminalization = true;
		const evalSpy = vi.spyOn(redis, 'eval').mockImplementation(async (...args: unknown[]) => {
			if (
				rejectTerminalization &&
				String(args[0]).includes("redis.call('ZREM', KEYS[2], KEYS[1])")
			) {
				rejectTerminalization = false;
				throw new Error('terminalization unavailable');
			}
			return await (originalEval as (...inner: unknown[]) => Promise<unknown>)(...args);
		});
		let now = Date.now();
		const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
		const data = createJob({ firstEnqueuedAt: now - config.maxMessageAgeMs + 1_000 });

		await expect(run(data)).rejects.toThrow('terminalization unavailable');
		now += 2_000;
		await run(data);
		evalSpy.mockRestore();
		nowSpy.mockRestore();

		expect(sendToMx).toHaveBeenCalledOnce();
		expect(queue.add).toHaveBeenCalledOnce();
		// NO LIFECYCLE CALLBACK: the message is deferred, not terminal, so nothing
		// may tell Convex its fate. The MEASUREMENT beside it is a different claim —
		// `smtp.classified` reports what the receiver said — and the
		// replay lands on the SAME outbox slot, so a reconciled attempt reports the
		// one response once rather than twice.
		const queued = vi.mocked(queueConvexWebhook).mock.calls;
		expect(queued.map(([sent]) => sent.event)).toEqual(['smtp.classified', 'smtp.classified']);
		expect(new Set(queued.map(([, , , key]) => key)).size).toBe(1);
	});

	it('promotes a retained legacy job through its prior work-attempt receipt', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const legacy = createGovernedJob();
		delete legacy.intakeReceiptId;

		await run(legacy);

		expect(sendToMx).toHaveBeenCalledOnce();
		expect(JSON.parse((await redis.get('mta:work-attempts:work-attempt-1'))!)).toMatchObject({
			state: 'accepted',
			messageId: 'msg-001',
		});
	});

	it('preserves retained non-governed jobs that predate intake receipts', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const legacy = createJob();
		delete legacy.intakeReceiptId;

		await handleEmailJob(reserve(legacy), queue as unknown as Queue<EmailJob>, redis, config);

		expect(sendToMx).toHaveBeenCalledOnce();
		expect(await redis.get('mta:work-attempts:msg-001')).toBeNull();
	});

	it('defers before SMTP when outcome-journal capacity is unavailable', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { reserveSmtpOutcome } = await import('../smtpOutcomeJournal.js');
		config.smtpOutcomeJournalMaxSize = 1;
		await reserveSmtpOutcome(
			redis,
			'other-job',
			'other-message',
			createAttempt(createJob({ messageId: 'other-message' })),
			{
				now: Date.now(),
				capacity: 1,
			}
		);

		await run(createJob());

		expect(sendToMx).not.toHaveBeenCalled();
		expect(queue.add).toHaveBeenCalledOnce();
	});

	function provenancePipelineWithError() {
		const pipeline = {
			setex: vi.fn(),
			zadd: vi.fn(),
			zremrangebyscore: vi.fn(),
			zremrangebyrank: vi.fn(),
			expire: vi.fn(),
			exec: vi.fn().mockResolvedValue([
				[null, 'OK'],
				[new Error('recipient index unavailable'), null],
			]),
		};
		for (const method of [
			'setex',
			'zadd',
			'zremrangebyscore',
			'zremrangebyrank',
			'expire',
		] as const) {
			pipeline[method].mockReturnValue(pipeline);
		}
		return pipeline;
	}

	it('fails closed before SMTP and durably requeues on a provenance tuple error', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		vi.spyOn(redis, 'pipeline').mockReturnValue(provenancePipelineWithError() as never);
		await run(createGovernedJob());
		expect(sendToMx).not.toHaveBeenCalled();
		expect(queue.add).toHaveBeenCalledOnce();
		expect(queue.add).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ workAttemptId: 'work-attempt-1' }),
			})
		);
	});

	it('propagates provenance requeue failure so GroupMQ cannot ACK', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		vi.spyOn(redis, 'pipeline').mockReturnValue(provenancePipelineWithError() as never);
		queue.add.mockRejectedValueOnce(new Error('requeue persistence failed'));
		await expect(run(createGovernedJob())).rejects.toThrow('requeue persistence failed');
		expect(sendToMx).not.toHaveBeenCalled();
	});

	it('reuses one deterministic successor when provenance requeue commits but its response is lost', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		vi.spyOn(redis, 'pipeline').mockReturnValue(provenancePipelineWithError() as never);
		let committedJobId: string | undefined;
		queue.add.mockImplementation(async (options: { jobId?: string }) => {
			if (!committedJobId) {
				committedJobId = options.jobId;
				throw new Error('requeue response lost after commit');
			}
			expect(options.jobId).toBe(committedJobId);
			return { id: committedJobId };
		});
		const governed = createGovernedJob();
		await expect(run(governed)).rejects.toThrow('response lost after commit');
		await run(governed);
		expect(queue.add).toHaveBeenCalledTimes(2);
		expect(committedJobId).toMatch(/^defer-[0-9a-f]{64}$/);
		expect(sendToMx).not.toHaveBeenCalled();
	});

	it('does not fork SMTP after a committed successor completes and is trimmed', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const pipelineSpy = vi
			.spyOn(redis, 'pipeline')
			.mockReturnValueOnce(provenancePipelineWithError() as never);
		let committed: { jobId: string; data: EmailJob; groupId: string; delay: number } | undefined;
		queue.add.mockImplementationOnce(async (options) => {
			committed = options as typeof committed;
			throw new Error('successor committed; response lost');
		});
		queue.getJob.mockResolvedValue(null);
		const predecessor = createGovernedJob();
		await expect(run(predecessor)).rejects.toThrow('response lost');
		pipelineSpy.mockRestore();

		// The successor starts, promotes the durable handoff, sends once, and is
		// then conceptually absent from GroupMQ's completed-job window.
		expect(committed?.jobId).toMatch(/^defer-[0-9a-f]{64}$/);
		await run(committed!.data, { id: committed!.jobId });
		expect(sendToMx).toHaveBeenCalledTimes(1);

		// Retrying the predecessor after successor completion/trim observes the
		// accepted handoff receipt and returns before its pipeline or SMTP.
		await run(predecessor);
		expect(sendToMx).toHaveBeenCalledTimes(1);
	});

	it('releases test reservations without recording production warming or breaker usage', async () => {
		const { recordOutcome, releaseHalfOpenProbe } =
			await import('../../intelligence/circuitBreaker.js');
		const { recordSend, releaseWarmingSlot } = await import('../../intelligence/warming.js');
		const reservation = {
			ip: '10.0.0.1',
			messageId: 'msg-001',
			utcDate: '2026-07-22',
			expiresAt: Date.now() + 60_000,
		};
		await run(
			createGovernedJob({
				deliveryDomain: 'member_test',
				routingLease: {
					...createGovernedJob().routingLease!,
					warmingReservation: reservation,
				},
			})
		);

		expect(recordOutcome).not.toHaveBeenCalled();
		expect(recordSend).not.toHaveBeenCalled();
		expect(releaseWarmingSlot).toHaveBeenCalledWith(redis, reservation);
		expect(releaseHalfOpenProbe).toHaveBeenCalledTimes(2);
	});

	it('defers without acquiring SMTP when the selected IP is quarantined after selection', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { isIpEligibilityLeaseValid } = await import('../../scaling/ipPool.js');
		vi.mocked(isIpEligibilityLeaseValid).mockResolvedValueOnce(false);

		await run(createJob());

		expect(sendToMx).not.toHaveBeenCalled();
		expect(queue.add).toHaveBeenCalledOnce();
		expect(queue.add).toHaveBeenCalledWith(expect.objectContaining({ delay: expect.any(Number) }));
	});

	it.each(['production', 'member_test'] as const)(
		'hands a %s governed job back to Convex when IP eligibility changes, without SMTP',
		async (deliveryDomain) => {
			const { sendToMx } = await import('../../smtp/sender.js');
			const { isIpEligibilityLeaseValid } = await import('../../scaling/ipPool.js');
			const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
			const { releaseHalfOpenProbe } = await import('../../intelligence/circuitBreaker.js');
			vi.mocked(isIpEligibilityLeaseValid).mockResolvedValueOnce(false);

			await run(createGovernedJob({ deliveryDomain }));

			expect(sendToMx).not.toHaveBeenCalled();
			expect(queue.add).not.toHaveBeenCalled();
			expect(releaseHalfOpenProbe).toHaveBeenCalledTimes(2);
			expect(notifyConvex).toHaveBeenCalledWith(
				expect.objectContaining({
					event: 'routing.reentry',
					messageId: 'msg-001',
					routingReentry: expect.objectContaining({
						retryState: expect.objectContaining({ idempotencyKey: 'msg-001' }),
					}),
				}),
				config,
				redis
			);
		}
	);

	it('releases stale routing ownership before persisting handoff and never retries through SMTP', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { isIpEligibilityLeaseValid } = await import('../../scaling/ipPool.js');
		const { queueConvexWebhook } = await import('../../webhooks/convexNotifier.js');
		const { releaseHalfOpenProbe } = await import('../../intelligence/circuitBreaker.js');
		let leaseReleased = false;
		let eligibilityChecks = 0;
		vi.mocked(isIpEligibilityLeaseValid).mockImplementation(async () => {
			eligibilityChecks += 1;
			return eligibilityChecks === 1 ? false : !leaseReleased;
		});
		vi.mocked(releaseHalfOpenProbe).mockImplementation(async () => {
			leaseReleased = true;
		});
		vi.mocked(queueConvexWebhook)
			.mockRejectedValueOnce(new Error('protected outbox unavailable'))
			.mockResolvedValueOnce('recovered-outbox-id');

		await expect(run(createGovernedJob())).rejects.toThrow('protected outbox unavailable');
		await run(createGovernedJob());

		expect(sendToMx).not.toHaveBeenCalled();
		expect(queueConvexWebhook).toHaveBeenCalledTimes(2);
		expect(queueConvexWebhook).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ event: 'routing.reentry', workAttemptId: 'work-attempt-1' }),
			config,
			redis,
			'routing-reentry:work-attempt-1:reentry-token'
		);
		expect(releaseHalfOpenProbe).toHaveBeenCalledTimes(4);
		expect(vi.mocked(releaseHalfOpenProbe).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(queueConvexWebhook).mock.invocationCallOrder[0]!
		);
	});

	it('hands a stale breaker generation back to Convex instead of relay/self-requeue', async () => {
		const { canSend } = await import('../../intelligence/circuitBreaker.js');
		const { sendToMx } = await import('../../smtp/sender.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
		vi.mocked(canSend).mockResolvedValue({ allowed: true, state: 'closed', generation: 2 });

		await run(createGovernedJob());

		expect(sendToMx).not.toHaveBeenCalled();
		expect(queue.add).not.toHaveBeenCalled();
		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'routing.reentry',
				routingReentryReason: 'circuit_breaker_changed',
			}),
			config,
			redis
		);
	});

	it('routes a cross-midnight full warming cap back to Convex and releases its old slot', async () => {
		const { ensureWarmingReservation, releaseWarmingSlot } =
			await import('../../intelligence/warming.js');
		const { sendToMx } = await import('../../smtp/sender.js');
		const oldReservation = {
			ip: '10.0.0.1',
			messageId: 'msg-001',
			utcDate: '2026-07-21',
			expiresAt: Date.now() - 1,
		};
		vi.mocked(ensureWarmingReservation).mockResolvedValue({ allowed: false });

		await run(
			createGovernedJob({
				routingLease: {
					...createGovernedJob().routingLease!,
					warmingReservation: oldReservation,
				},
			})
		);

		expect(sendToMx).not.toHaveBeenCalled();
		expect(queue.add).not.toHaveBeenCalled();
		expect(releaseWarmingSlot).toHaveBeenCalledWith(redis, oldReservation);
	});

	it('releases the renewed warming slot when the IP changes right before SMTP', async () => {
		const { ensureWarmingReservation, releaseWarmingSlot } =
			await import('../../intelligence/warming.js');
		const { isIpEligibilityLeaseValid } = await import('../../scaling/ipPool.js');
		const oldReservation = {
			ip: '10.0.0.1',
			messageId: 'msg-001',
			utcDate: '2026-07-21',
			expiresAt: Date.now() - 1,
		};
		const renewed = { ...oldReservation, utcDate: '2026-07-22', expiresAt: Date.now() + 60_000 };
		vi.mocked(ensureWarmingReservation).mockResolvedValue({ allowed: true, reservation: renewed });
		vi.mocked(isIpEligibilityLeaseValid).mockResolvedValueOnce(false);

		await run(
			createGovernedJob({
				routingLease: { ...createGovernedJob().routingLease!, warmingReservation: oldReservation },
			})
		);

		expect(releaseWarmingSlot).toHaveBeenCalledWith(redis, renewed);
	});

	it('delivers a final governed attempt after its old warming reservation becomes uncapped', async () => {
		const { ensureWarmingReservation, recordSend } = await import('../../intelligence/warming.js');
		const { sendToMx } = await import('../../smtp/sender.js');
		const oldReservation = {
			ip: '10.0.0.1',
			messageId: 'msg-001',
			utcDate: '2026-07-21',
			expiresAt: Date.now() - 1,
		};
		vi.mocked(ensureWarmingReservation).mockResolvedValue({
			allowed: true,
			reservation: undefined,
		});
		const governedJob = createGovernedJob({
			routingLease: {
				...createGovernedJob().routingLease!,
				warmingReservation: oldReservation,
			},
			routingReentry: {
				envelopeInput: { kind: 'campaign' },
				retryState: {
					attempt: 9,
					startedAt: Date.now(),
					idempotencyKey: 'msg-001',
				},
			},
		});

		await run(governedJob);

		expect(sendToMx).toHaveBeenCalledOnce();
		expect(queue.add).not.toHaveBeenCalled();
		expect(recordSend).toHaveBeenCalledWith(
			redis,
			'10.0.0.1',
			undefined,
			expect.stringMatching(/^effect:v1:/),
			// The day the attempt was gated on, carried onto the effect.
			expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)
		);
	});

	it('never re-enters dispatch after ownership moved back to Convex routing', async () => {
		// GroupMQ records completion only after the handler returns. A crash in
		// that window redelivers this job while the successor Convex enqueued is
		// already sending — and by then the condition that triggered the handoff
		// (a breaker generation, a rolled warming day) has typically cleared, so
		// an unfenced replay would happily put the same message on the wire.
		const { canSend } = await import('../../intelligence/circuitBreaker.js');
		const { sendToMx } = await import('../../smtp/sender.js');
		const { queueConvexWebhook } = await import('../../webhooks/convexNotifier.js');
		vi.mocked(canSend).mockResolvedValue({ allowed: true, state: 'closed', generation: 2 });

		const job = createGovernedJob();
		await run(job);
		vi.mocked(canSend).mockResolvedValue({ allowed: true, state: 'closed', generation: 0 });
		await run(job);

		expect(sendToMx).not.toHaveBeenCalled();
		expect(queue.add).not.toHaveBeenCalled();
		expect(queueConvexWebhook).toHaveBeenCalledTimes(1);
	});

	it('releases the routing reservations a screened production send never consumed', async () => {
		const { screenContent } = await import('../../intelligence/contentScreening.js');
		const { releaseWarmingSlot } = await import('../../intelligence/warming.js');
		const { releaseHalfOpenProbe } = await import('../../intelligence/circuitBreaker.js');
		const reservation = {
			ip: '10.0.0.1',
			messageId: 'msg-001',
			utcDate: '2026-07-25',
			expiresAt: Date.now() + DAY_MS,
		};
		vi.mocked(screenContent).mockResolvedValue({ allowed: false, reason: 'empty_body' });

		await run(
			createGovernedJob({
				routingLease: { ...createGovernedJob().routingLease!, warmingReservation: reservation },
			})
		);

		// The message never reached SMTP, so holding the slot would burn a day of
		// a warming IP's cap on mail that was never sent.
		expect(releaseWarmingSlot).toHaveBeenCalledWith(redis, reservation);
		expect(releaseHalfOpenProbe).toHaveBeenCalledTimes(2);
	});

	it('releases the routing reservations of an expired message', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { releaseWarmingSlot } = await import('../../intelligence/warming.js');
		const reservation = {
			ip: '10.0.0.1',
			messageId: 'msg-001',
			utcDate: '2026-07-25',
			expiresAt: Date.now() + DAY_MS,
		};
		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 451,
			error: '451 4.7.1 retry later',
		});
		const firstEnqueuedAt = Date.now() - 4 * DAY_MS;

		await run(
			createGovernedJob({
				firstEnqueuedAt,
				routingLease: { ...createGovernedJob().routingLease!, warmingReservation: reservation },
			}),
			{ timestamp: firstEnqueuedAt }
		);

		expect(releaseWarmingSlot).toHaveBeenCalledWith(redis, reservation);
	});

	it.each([
		{
			label: 'a screened drop',
			event: 'failed',
			setup: async () => {
				const { screenContent } = await import('../../intelligence/contentScreening.js');
				vi.mocked(screenContent).mockResolvedValue({ allowed: false, reason: 'empty_body' });
				return { firstEnqueuedAt: Date.now() };
			},
		},
		{
			label: 'an expired message',
			event: 'bounced',
			setup: async () => {
				const { sendToMx } = await import('../../smtp/sender.js');
				vi.mocked(sendToMx).mockResolvedValue({
					success: false,
					bounceType: 'deferred',
					smtpCode: 451,
					error: '451 4.7.1 retry later',
				});
				return { firstEnqueuedAt: Date.now() - 4 * DAY_MS };
			},
		},
	])('rebuilds an identical terminal payload when $label replays', async ({ event, setup }) => {
		// The protected outbox row is deterministic by message id and event, and
		// it compares payloads byte-for-byte. A replay that stamps a fresh clock
		// is rejected outright, which dead-letters the job. A transient outbox
		// failure on the first run is the cheapest way to reach the second
		// rebuild that the guard would compare against.
		//
		// Only Date is faked: the handler's own timers and the mock Redis keep
		// running, while the clock a payload could stamp moves on demand.
		vi.useFakeTimers({ toFake: ['Date'] });
		const wh = await import('../../webhooks/convexNotifier.js');
		const { queueConvexWebhook } = wh;
		const { firstEnqueuedAt } = await setup();
		const job = createJob({ firstEnqueuedAt });
		// FAIL THE TERMINAL CALLBACK, not merely the first webhook of the attempt.
		// The expired-message case reduces a deferral first, whose `smtp.classified`
		// measurement is deliberately fail-soft — rejecting it changes
		// nothing and the attempt would never reach the terminalization this case is
		// about. So the transient failure is aimed at the event under test.
		let hasFailed = false;
		vi.mocked(queueConvexWebhook).mockImplementation(async (sent, webhookConfig, client) => {
			if (!hasFailed && sent.event === event) {
				hasFailed = true;
				throw new Error('outbox unavailable');
			}
			await wh.notifyConvex(sent, webhookConfig, client);
			return 'outbox-test';
		});

		await expect(run(job, { timestamp: firstEnqueuedAt })).rejects.toThrow('outbox unavailable');
		// The replay runs a minute later on the clock the payload builders read.
		vi.advanceTimersByTime(60_000);
		await run(job, { timestamp: firstEnqueuedAt });

		const payloads = vi
			.mocked(queueConvexWebhook)
			.mock.calls.map(([sent]) => sent)
			.filter((sent) => sent.event === event);
		expect(payloads).toHaveLength(2);
		expect(payloads[0]).toEqual(payloads[1]);
	});

	it('retries a message whose attempt failed before anything reached the wire', async () => {
		// `sendToMx` reads leases, resolves MX/profiles, signs DKIM and resolves
		// TLS before it opens a socket. A transient failure there transmitted
		// nothing, so it must stay an ordinary queue retry — not an ambiguous
		// outcome that terminally fails a message that never left the process.
		const { sendToMx } = await import('../../smtp/sender.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
		vi.mocked(sendToMx).mockRejectedValueOnce(new Error('redis failover during DKIM read'));

		const job = createJob();
		await expect(run(job)).rejects.toThrow('redis failover during DKIM read');
		expect(notifyConvex).not.toHaveBeenCalledWith(
			expect.objectContaining({ event: 'failed' }),
			config,
			redis
		);

		await run(job);

		expect(sendToMx).toHaveBeenCalledTimes(2);
		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'sent' }),
			config,
			redis
		);
	});

	it('keeps an interrupted on-the-wire attempt ambiguous instead of resending', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
		vi.mocked(sendToMx).mockImplementationOnce(async (...args) => {
			const beforeDataBodyWrite = args[6] as (() => Promise<void>) | undefined;
			await beforeDataBodyWrite?.();
			throw new Error('socket died mid-DATA');
		});

		const job = createJob();
		await expect(run(job)).rejects.toThrow('socket died mid-DATA');
		await run(job);

		expect(sendToMx).toHaveBeenCalledTimes(1);
		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'failed' }),
			config,
			redis
		);
	});

	it('rejects when content screening fails', async () => {
		const { screenContent } = await import('../../intelligence/contentScreening.js');
		const { sendToMx } = await import('../../smtp/sender.js');
		const { logDeliveryEvent } = await import('../../monitoring/deliveryLogger.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');

		vi.mocked(screenContent).mockResolvedValue({ allowed: false, reason: 'empty_body' });

		await run(createJob());

		expect(sendToMx).not.toHaveBeenCalled();
		expect(queue.add).not.toHaveBeenCalled();
		expect(logDeliveryEvent).toHaveBeenCalledWith(
			redis,
			expect.objectContaining({ status: 'screened', provider: 'other' }),
			config
		);
		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'failed',
				errorCode: 'CONTENT_SCREENED',
			}),
			config,
			redis
		);
	});

	it('skips suppressed recipients', async () => {
		const { isSuppressed } = await import('../../intelligence/suppressionList.js');
		const { sendToMx } = await import('../../smtp/sender.js');
		const { logDeliveryEvent } = await import('../../monitoring/deliveryLogger.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');

		vi.mocked(isSuppressed).mockResolvedValue(true);

		await run(createJob());

		expect(sendToMx).not.toHaveBeenCalled();
		expect(queue.add).not.toHaveBeenCalled();
		expect(logDeliveryEvent).toHaveBeenCalledWith(
			redis,
			expect.objectContaining({ status: 'suppressed', provider: 'other' }),
			config
		);
		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'failed',
				errorCode: 'RECIPIENT_SUPPRESSED',
			}),
			config,
			redis
		);
	});

	it('echoes the intake correlation id on the webhook and binds it to the job log', async () => {
		const { isSuppressed } = await import('../../intelligence/suppressionList.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
		vi.mocked(isSuppressed).mockResolvedValue(true);

		await run(createJob({ correlationId: 'txn_V1StGXR8_Z5jdHi6' }));

		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'failed', correlationId: 'txn_V1StGXR8_Z5jdHi6' }),
			config,
			redis
		);
		expect(loggerMock.jobLogger).toHaveBeenCalledWith(
			expect.objectContaining({ messageId: 'msg-001', correlationId: 'txn_V1StGXR8_Z5jdHi6' })
		);
	});

	it('sends no correlation id for a job that was accepted without one', async () => {
		const { isSuppressed } = await import('../../intelligence/suppressionList.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
		vi.mocked(isSuppressed).mockResolvedValue(true);

		await run(createJob());

		const event = vi.mocked(notifyConvex).mock.calls[0]?.[0];
		expect(event).toBeDefined();
		expect(event).not.toHaveProperty('correlationId');
	});

	it('logs a deferred SMTP attempt with the shared keys on top and the specifics under detail', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 451,
			error: '451 4.7.1 slow down — too many messages',
		});

		await run(createJob(), { attempts: 4 });

		const line = loggerMock.logger.info.mock.calls
			.map((call) => call[0] as Record<string, unknown>)
			.find((fields) => fields?.['event'] === 'mta.delivery.outcome');
		expect(line).toMatchObject({
			event: 'mta.delivery.outcome',
			outcome: 'deferred',
			category: expect.any(String),
			detail: {
				to: 'user@example.com',
				smtpCode: 451,
				error: '451 4.7.1 slow down — too many messages',
				suggestedDelay: expect.any(Number),
			},
		});
		for (const key of ['smtpCode', 'error', 'suggestedDelay', 'annotation', 'to']) {
			expect(line).not.toHaveProperty(key);
		}
		const detail = (line?.['detail'] ?? {}) as Record<string, unknown>;
		for (const value of Object.values(detail)) {
			expect(['string', 'number', 'boolean']).toContain(typeof value);
		}
	});

	it('handles hard bounce — suppresses recipient and notifies Convex', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { suppress } = await import('../../intelligence/suppressionList.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');

		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'hard',
			smtpCode: 550,
			error: '550 5.1.1 User unknown',
		});

		await run(createJob());

		expect(suppress).toHaveBeenCalledWith(redis, 'user@example.com', 'hard_bounce');
		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'bounced', bounceType: 'hard' }),
			config,
			redis
		);
		expect(queue.add).not.toHaveBeenCalled();
	});

	// ── PR-04 (1): honor the computed per-category retry delay on re-enqueue ──
	// The delay must be the classifier's suggestedDelayMs (±jitter), NOT the
	// worker's static 30000*4^attempt exponential backoff.

	it('PR-04 (a): rate-limited (451 slow down) re-enqueues at ~900000ms, not the static backoff', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');

		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 451,
			error: '451 4.7.1 slow down — too many messages',
		});

		await run(createJob(), { attempts: 4 });

		expect(queue.add).toHaveBeenCalledTimes(1);
		const opts = queue.add.mock.calls[0]![0];
		expect(opts.groupId).toBe('transactional:example.com');
		expectJitteredDelay(opts.delay as number, 900_000);
		// Must NOT match the dead static backoff 30000*4^attempt (= 7_680_000 capped at 7_200_000).
		expect(opts.delay).toBeLessThan(7_200_000);
	});

	it('does not count a lost source IP as a deferral by the receiver', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'held',
			error: 'Selected outbound IP is no longer eligible',
		});

		await run(createJob({ remoteDeferrals: 2 }));

		expect(queue.add).toHaveBeenCalledTimes(1);
		const opts = queue.add.mock.calls[0]![0];
		expectJitteredDelay(opts.delay as number, 60_000);
		expect(opts.data.remoteDeferrals).toBe(2);
	});

	it('re-enqueues a deferred Postbox job back onto the Postbox lane (plan 2.13)', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');

		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 451,
			error: '451 4.7.1 greylisted, please try again in 300 seconds',
		});

		await run(createJob({ queueLane: 'postbox' }), {
			groupId: 'postbox:transactional:example.com',
		});

		expect(queue.add).toHaveBeenCalledTimes(1);
		const opts = queue.add.mock.calls[0]![0];
		expect(opts.groupId).toBe('postbox:transactional:example.com');
		expect(opts.data.queueLane).toBe('postbox');
	});

	it('PR-04 (a): greylist "try again in 300 seconds" re-enqueues at ~300000ms', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');

		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 451,
			error: '451 4.7.1 greylisted, please try again in 300 seconds',
		});

		await run(createJob());

		expect(queue.add).toHaveBeenCalledTimes(1);
		const opts = queue.add.mock.calls[0]![0];
		expectJitteredDelay(opts.delay as number, 300_000);
	});

	// ── The successor must always wake inside its own receipt's TTL ──
	// Both halves of the strand that put 6.37M entries in `:delayed`: a delay a
	// stranger dictated, and a wake scheduled past the point at which anything
	// could still promote it.

	it('bounds a hostile greylist interval instead of parking the job for ~694 days', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');

		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 450,
			error: '450 4.7.1 Greylisted, try again in 999999 minutes',
		});

		await run(createJob());

		expect(queue.add).toHaveBeenCalledTimes(1);
		const delay = queue.add.mock.calls[0]![0].delay as number;
		expectJitteredDelay(delay, MAX_GREYLIST_DELAY_MS);
		// The bound that matters: the defer-handoff receipt is written with a
		// GOVERNED_MTA_MAX_MESSAGE_AGE_MS TTL, so a wake beyond it can only
		// dead-letter.
		expect(delay).toBeLessThan(config.maxMessageAgeMs);
	});

	it('pulls a deadline-hugging defer back to the message expiry', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');

		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 450,
			error: '450 4.7.1 Greylisted, try again in 55 minutes',
		});

		// Ten minutes of lifetime left, against a 55-minute rung: waking on the
		// remote's schedule would find the receipt expired. Waking at the
		// deadline earns a proper expired-bounce instead.
		const remainingMs = 10 * 60_000;
		await run(createJob({ firstEnqueuedAt: Date.now() - config.maxMessageAgeMs + remainingMs }));

		expect(queue.add).toHaveBeenCalledTimes(1);
		expect(queue.add.mock.calls[0]![0].delay as number).toBeLessThanOrEqual(remainingMs);
	});

	it("pulls a deferral back to the message's own delivery deadline", async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 450,
			error: '450 4.7.1 Greylisted, try again in 55 minutes',
		});
		const remainingMs = 10 * 60_000;
		const deliverBy = Date.now() + remainingMs;

		await run(createJob({ deliverBy }));

		const [{ delay, data }] = queue.add.mock.calls[0]! as [{ delay: number; data: EmailJob }];
		expect(delay).toBeLessThanOrEqual(remainingMs);
		expect(data.deliverBy).toBe(deliverBy);
	});

	it('does not deliver a message whose deadline passed while it waited', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
		const firstEnqueuedAt = Date.now() - 60 * 60_000;
		const deliverBy = firstEnqueuedAt + 50 * 60_000;

		await run(createJob({ firstEnqueuedAt, deliverBy }));

		expect(sendToMx).not.toHaveBeenCalled();
		expect(queue.add).not.toHaveBeenCalled();
		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'bounced',
				bounceType: 'soft',
				bounceCause: 'sender',
				message: 'Message expired after 3000000ms without delivery',
				timestamp: deliverBy,
			}),
			config,
			redis
		);
	});

	it('PR-04 (a): soft bounce re-enqueues at ~60000ms', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');

		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'soft',
			error: 'All MX hosts failed for example.com',
		});

		await run(createJob());

		expect(queue.add).toHaveBeenCalledTimes(1);
		expectJitteredDelay(queue.add.mock.calls[0]![0].delay as number, 60_000);
	});

	it('counts a receiver deferral on the successor so its next retry waits longer', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'soft',
			error: 'All MX hosts failed for example.com',
		});

		await run(createJob({ remoteDeferrals: 4 }));

		expect(queue.add).toHaveBeenCalledTimes(1);
		const opts = queue.add.mock.calls[0]![0];
		expect(opts.data.remoteDeferrals).toBe(5);
		expectJitteredDelay(opts.delay as number, 480_000);
	});

	it('remembers on the successor that a refusal was already reported to the ramp', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 450,
			smtpPhase: 'rcpt',
			error: '450 blocked using zen.spamhaus.org',
		});

		await run(createJob());

		expect(queue.add).toHaveBeenCalledTimes(1);
		expect(queue.add.mock.calls[0]![0].data.refusalReported).toBe(true);
	});

	it('does not count a self-throttle defer as a receiver deferral', async () => {
		const { checkCap } = await import('../../intelligence/warming.js');
		vi.mocked(checkCap).mockResolvedValue({ allowed: false, sentToday: 50, dailyCap: 50 });

		await run(createJob({ remoteDeferrals: 2, refusalReported: true }));

		expect(queue.add).toHaveBeenCalledTimes(1);
		expect(queue.add.mock.calls[0]![0].data).toMatchObject({
			remoteDeferrals: 2,
			refusalReported: true,
		});
	});

	// ── PR-04 (2): self-throttle defers re-enqueue WITHOUT burning an attempt ──
	// Pre-send pipeline defers (breaker / org-limit / smtp-intel / domain
	// throttle / warming cap / no-IP) re-enqueue with the computed delay and
	// the handler RESOLVES (no throw) so GroupMQ does not increment attempts.

	// P3-7: a spent DAILY warming cap now re-enqueues at the next cap window
	// (bounded by `capDeferDelayMs`) rather than at a blind 300 s — the verdict
	// cannot change until the day's counter resets. The re-enqueue-instead-of-
	// throw behaviour this case exists to pin is unchanged; only the delay is.
	it('PR-04 (b): warming cap reached re-enqueues at the cap window and does not throw', async () => {
		const { checkCap } = await import('../../intelligence/warming.js');
		const { capDeferDelayMs } = await import('../../intelligence/warmingCapWindow.js');
		vi.mocked(checkCap).mockResolvedValue({ allowed: false, sentToday: 50, dailyCap: 50 });

		await expect(run(createJob())).resolves.toBeUndefined();

		expect(queue.add).toHaveBeenCalledTimes(1);
		expectJitteredDelay(queue.add.mock.calls[0]![0].delay as number, capDeferDelayMs(Date.now()));
	});

	it('holds a governed job over the warming cap in the queue and frees its breaker probes', async () => {
		const { checkCap } = await import('../../intelligence/warming.js');
		const { releaseHalfOpenProbe } = await import('../../intelligence/circuitBreaker.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
		vi.mocked(checkCap).mockResolvedValue({ allowed: false, sentToday: 50, dailyCap: 50 });
		const job = createGovernedJob();

		await run(job);

		expect(notifyConvex).not.toHaveBeenCalled();
		expect(releaseHalfOpenProbe).toHaveBeenCalledTimes(2);
		expect(queue.add).toHaveBeenCalledTimes(1);
		// Still pinned: a blocked IP is what sends the job back to routing later.
		expect(queue.add.mock.calls[0]![0].data).toMatchObject({ routingLease: job.routingLease });
	});

	it('stops minting successors once a message has spent its defer budget', async () => {
		// A defer costs no delivery attempt, so nothing in GroupMQ bounds a
		// ladder that advances faster than the delays it asks for. Seed the
		// message at its last honest rung and take the two after it.
		const { checkCap } = await import('../../intelligence/warming.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
		vi.mocked(checkCap).mockResolvedValue({ allowed: false, sentToday: 50, dailyCap: 50 });
		await redis.set(deferBudgetKey('msg-001'), String(MAX_DEFER_SUCCESSORS_PER_MESSAGE - 1));

		await expect(run(createJob(), { id: 'last-rung' })).resolves.toBeUndefined();
		expect(queue.add).toHaveBeenCalledTimes(1);

		queue.add.mockClear();
		await expect(run(createJob(), { id: 'one-rung-too-far' })).resolves.toBeUndefined();

		// Dead-lettered loudly instead: no successor, one terminal bounce.
		expect(queue.add).not.toHaveBeenCalled();
		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'bounced',
				messageId: 'msg-001',
				bounceType: 'soft',
				message: expect.stringContaining('deferred'),
			}),
			config,
			redis
		);
	});

	it('PR-04 (b): warming-capped 5x in a row stays retryable (re-enqueued, never dead-lettered)', async () => {
		const { checkCap } = await import('../../intelligence/warming.js');
		vi.mocked(checkCap).mockResolvedValue({ allowed: false, sentToday: 50, dailyCap: 50 });

		// Simulate five consecutive self-throttle defers. Because the handler
		// re-enqueues instead of throwing, none consume a delivery attempt — so
		// even at attempts=4 (the last before maxAttempts=5) it still re-queues.
		for (let attempt = 0; attempt < 5; attempt++) {
			queue.add.mockClear();
			await expect(
				run(createJob(), { id: `warming-job-${attempt}`, attempts: attempt })
			).resolves.toBeUndefined();
			expect(queue.add).toHaveBeenCalledTimes(1);
		}
	});

	// The defer-handoff receipt must not be keyed by the SUCCESSOR job id: that
	// is re-derived on every deferral, so each rung of a ladder would mint a
	// fresh key held for the full four-day message lifetime, and an instance
	// stuck in a 60s self-throttle loop piles up millions of them until Redis
	// runs out of memory. Keyed by the chain, a ladder of any length occupies
	// exactly one.
	it('PR-04 (b): a long self-throttle ladder holds exactly ONE defer-handoff key', async () => {
		const { checkCap } = await import('../../intelligence/warming.js');
		vi.mocked(checkCap).mockResolvedValue({ allowed: false, sentToday: 50, dailyCap: 50 });

		let data = createJob();
		let jobId = 'ladder-root';
		let chainKey: string | undefined;

		for (let rung = 0; rung < 25; rung++) {
			queue.add.mockClear();
			await expect(run(data, { id: jobId })).resolves.toBeUndefined();
			expect(queue.add).toHaveBeenCalledTimes(1);

			// The leak this guards: one key per rung, each pinned for four days.
			const keys = await redis.keys('mta:defer-handoffs:*');
			expect(keys).toHaveLength(1);
			// ...and it is the same slot every rung, overwritten in place.
			chainKey ??= keys[0];
			expect(keys[0]).toBe(chainKey);

			const enqueued = queue.add.mock.calls[0]![0] as { jobId: string; data: EmailJob };
			data = enqueued.data;
			jobId = enqueued.jobId;
		}

		expect(chainKey).toMatch(/^mta:defer-handoffs:chain-[0-9a-f]{64}$/);
		expect(data.deferChainId).toBe(chainKey!.split(':').pop());
	});

	it('PR-04 (b): circuit breaker open re-enqueues with the cooldown delay, no throw', async () => {
		const { canSend } = await import('../../intelligence/circuitBreaker.js');
		vi.mocked(canSend).mockResolvedValue({
			allowed: false,
			state: 'open',
			retryAfter: 60000,
			generation: 0,
		});

		await expect(run(createJob())).resolves.toBeUndefined();

		expect(queue.add).toHaveBeenCalledTimes(1);
		expectJitteredDelay(queue.add.mock.calls[0]![0].delay as number, 60000);
	});

	it('PR-04 (b): no IPs available re-enqueues (60000ms), no throw', async () => {
		const { selectIpWithLease } = await import('../../scaling/ipPool.js');
		vi.mocked(selectIpWithLease).mockResolvedValue(null);

		await expect(run(createJob())).resolves.toBeUndefined();

		expect(queue.add).toHaveBeenCalledTimes(1);
		expectJitteredDelay(queue.add.mock.calls[0]![0].delay as number, 60000);
	});

	it('PR-04 (2): re-enqueued job preserves the original firstEnqueuedAt across re-queues', async () => {
		const { checkCap } = await import('../../intelligence/warming.js');
		vi.mocked(checkCap).mockResolvedValue({ allowed: false, sentToday: 50, dailyCap: 50 });

		const firstEnqueuedAt = Date.now() - DAY_MS; // 1 day old, well under cap
		await run(createJob({ firstEnqueuedAt }));

		expect(queue.add).toHaveBeenCalledTimes(1);
		const requeuedData = queue.add.mock.calls[0]![0].data as EmailJob;
		expect(requeuedData.firstEnqueuedAt).toBe(firstEnqueuedAt);
	});

	// ── PR-04 (3): max message age give-up emits a terminal expired-bounce ──

	it('PR-04 (c): persistent 4xx on a 5-day-old message gives up — expired-bounce, no re-enqueue', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { logDeliveryEvent } = await import('../../monitoring/deliveryLogger.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');

		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 451,
			error: '451 4.7.1 greylisted, please try again later',
		});

		const firstEnqueuedAt = Date.now() - 5 * DAY_MS; // older than the 4-day cap
		await run(createJob({ firstEnqueuedAt }), { timestamp: firstEnqueuedAt });

		// Gave up: no re-enqueue.
		expect(queue.add).not.toHaveBeenCalled();
		// Terminal bounce notified to Convex, as the recipient's.
		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'bounced' }),
			config,
			redis
		);
		expect(vi.mocked(notifyConvex).mock.calls[0]?.[0]).not.toHaveProperty('bounceCause');
		// Delivery log records status 'expired'.
		expect(logDeliveryEvent).toHaveBeenCalledWith(
			redis,
			expect.objectContaining({
				status: 'expired',
				messageId: 'msg-001',
				provider: 'other',
			}),
			config
		);
	});

	it.each([
		[452, '4.2.2'],
		[552, '5.2.2'],
	])(
		"expires a mailbox that stayed full (%i %s) as the recipient's soft bounce",
		async (...reply) => {
			const [smtpCode, enhancedCode] = reply;
			const { sendToMx } = await import('../../smtp/sender.js');
			const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
			vi.mocked(sendToMx).mockResolvedValue({
				success: false,
				bounceType: 'deferred',
				smtpCode,
				enhancedCode,
				smtpPhase: 'rcpt',
				error: `${smtpCode} ${enhancedCode} Mailbox full`,
			});

			const firstEnqueuedAt = Date.now() - 5 * DAY_MS;
			await run(createJob({ firstEnqueuedAt }), { timestamp: firstEnqueuedAt });

			expect(queue.add).not.toHaveBeenCalled();
			expect(notifyConvex).toHaveBeenCalledWith(
				expect.objectContaining({ event: 'bounced', bounceType: 'soft' }),
				config,
				redis
			);
			expect(vi.mocked(notifyConvex).mock.calls[0]?.[0]).not.toHaveProperty('bounceCause');
		}
	);

	it("expires a message the receiver kept refusing for our sending identity as the sender's", async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
		// A retryable refusal of our IP: deferred, never terminal, until the age
		// limit. The give-up must not count toward the recipient's soft bounces.
		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 421,
			enhancedCode: '4.7.0',
			smtpPhase: 'rcpt',
			error: '421 4.7.0 Unusual rate of unsolicited mail from your IP address. Try again later.',
		});

		const firstEnqueuedAt = Date.now() - 5 * DAY_MS;
		await run(createJob({ firstEnqueuedAt }), { timestamp: firstEnqueuedAt });

		expect(queue.add).not.toHaveBeenCalled();
		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'bounced', bounceType: 'soft', bounceCause: 'sender' }),
			config,
			redis
		);
	});

	it('keeps the recipient of a message that expired on a temporary spam verdict', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
		const { suppress } = await import('../../intelligence/suppressionList.js');
		// No enhanced code, so only the wording says whom the refusal is about.
		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 451,
			smtpPhase: 'rcpt',
			error: 'server rejected rcpt with 451: Message rejected due to spam policy',
		});

		// Inside the age limit it waits for a retry.
		await run(createJob());
		expect(queue.add).toHaveBeenCalledOnce();
		expect(vi.mocked(notifyConvex).mock.calls.map(([event]) => event.event)).not.toContain(
			'bounced'
		);

		queue.add.mockClear();
		const firstEnqueuedAt = Date.now() - 5 * DAY_MS;
		const expired = createJob({
			messageId: 'msg-expired',
			intakeReceiptId: 'work-attempt-expired',
			firstEnqueuedAt,
		});
		await run(expired, { id: 'job-expired', timestamp: firstEnqueuedAt });
		expect(queue.add).not.toHaveBeenCalled();
		expect(suppress).not.toHaveBeenCalled();
		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'bounced', bounceType: 'soft', bounceCause: 'sender' }),
			config,
			redis
		);
	});

	describe('a message our own machinery held until it expired', () => {
		// Each hold is a decision of ours, taken before any receiver heard of the
		// message, so the give-up must not count toward the recipient.
		const ownHolds: ReadonlyArray<readonly [string, () => Promise<void>]> = [
			[
				'the warm-up cap',
				async () => {
					const { checkCap } = await import('../../intelligence/warming.js');
					vi.mocked(checkCap).mockResolvedValue({ allowed: false, sentToday: 50, dailyCap: 50 });
				},
			],
			[
				'an open circuit breaker',
				async () => {
					const { canSend } = await import('../../intelligence/circuitBreaker.js');
					vi.mocked(canSend).mockResolvedValue({ allowed: false, state: 'open', generation: 0 });
				},
			],
			[
				'no eligible sending IP',
				async () => {
					const { selectIpWithLease } = await import('../../scaling/ipPool.js');
					vi.mocked(selectIpWithLease).mockResolvedValue(null);
				},
			],
			[
				'the organization rate limit',
				async () => {
					const { check } = await import('../../intelligence/orgLimits.js');
					vi.mocked(check).mockResolvedValue({ allowed: false });
				},
			],
		];

		it.each(ownHolds)("expires under %s as the sender's", async (_name, hold) => {
			const { sendToMx } = await import('../../smtp/sender.js');
			const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
			const { suppress } = await import('../../intelligence/suppressionList.js');
			await hold();

			const firstEnqueuedAt = Date.now() - 5 * DAY_MS;
			await run(createJob({ firstEnqueuedAt }), { timestamp: firstEnqueuedAt });

			expect(sendToMx).not.toHaveBeenCalled();
			expect(queue.add).not.toHaveBeenCalled();
			expect(suppress).not.toHaveBeenCalled();
			expect(notifyConvex).toHaveBeenCalledWith(
				expect.objectContaining({ event: 'bounced', bounceType: 'soft', bounceCause: 'sender' }),
				config,
				redis
			);
		});

		it("still expires a domain-connection backoff as the recipient's", async () => {
			// The backoff stands in for the connection failures that started it,
			// and a connection failure that runs out of time is the recipient
			// domain's: a domain that never answers is eventually suppressed.
			const { shouldBackoffDomain } = await import('../../scaling/degradation.js');
			const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
			vi.mocked(shouldBackoffDomain).mockResolvedValue({ backoff: true, retryAfter: 30_000 });

			const firstEnqueuedAt = Date.now() - 5 * DAY_MS;
			await run(createJob({ firstEnqueuedAt }), { timestamp: firstEnqueuedAt });

			expect(notifyConvex).toHaveBeenCalledWith(
				expect.objectContaining({ event: 'bounced', bounceType: 'soft' }),
				config,
				redis
			);
			expect(vi.mocked(notifyConvex).mock.calls[0]?.[0]).not.toHaveProperty('bounceCause');
		});
	});

	it('expires at the exact shared four-day boundary', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 451,
			error: '451 4.7.1 retry later',
		});
		const firstEnqueuedAt = Date.now() - 4 * DAY_MS;
		await run(createJob({ firstEnqueuedAt }), { timestamp: firstEnqueuedAt });
		expect(sendToMx).toHaveBeenCalledOnce();
		expect(queue.add).not.toHaveBeenCalled();
		expect(notifyConvex).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'bounced' }),
			config,
			redis
		);
	});

	it('PR-04 (c): a 1-hour-old message under the same persistent 4xx is still retried', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { notifyConvex } = await import('../../webhooks/convexNotifier.js');

		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 451,
			error: '451 4.7.1 greylisted, please try again later',
		});

		const firstEnqueuedAt = Date.now() - 60 * 60 * 1000; // 1 hour old
		await run(createJob({ firstEnqueuedAt }), { timestamp: firstEnqueuedAt });

		// Still retried: re-enqueued, no terminal bounce.
		expect(queue.add).toHaveBeenCalledTimes(1);
		expect(notifyConvex).not.toHaveBeenCalledWith(
			expect.objectContaining({ event: 'bounced' }),
			config,
			redis
		);
	});

	it('PR-04 (c): self-throttle defer also expires past max age', async () => {
		const { checkCap } = await import('../../intelligence/warming.js');
		const { logDeliveryEvent } = await import('../../monitoring/deliveryLogger.js');
		vi.mocked(checkCap).mockResolvedValue({ allowed: false, sentToday: 50, dailyCap: 50 });

		const firstEnqueuedAt = Date.now() - 5 * DAY_MS;
		await run(createJob({ firstEnqueuedAt }), { timestamp: firstEnqueuedAt });

		expect(queue.add).not.toHaveBeenCalled();
		expect(logDeliveryEvent).toHaveBeenCalledWith(
			redis,
			expect.objectContaining({ status: 'expired', provider: 'other' }),
			config
		);
	});

	it('PR-04 (c): legacy job without firstEnqueuedAt falls back to ReservedJob.timestamp for age', async () => {
		const { sendToMx } = await import('../../smtp/sender.js');
		const { logDeliveryEvent } = await import('../../monitoring/deliveryLogger.js');

		vi.mocked(sendToMx).mockResolvedValue({
			success: false,
			bounceType: 'deferred',
			smtpCode: 451,
			error: '451 4.7.1 try again later',
		});

		const legacy = createJob();
		delete legacy.firstEnqueuedAt;
		const oldTimestamp = Date.now() - 5 * DAY_MS;

		await run(legacy, { timestamp: oldTimestamp });

		expect(queue.add).not.toHaveBeenCalled();
		expect(logDeliveryEvent).toHaveBeenCalledWith(
			redis,
			expect.objectContaining({ status: 'expired', provider: 'other' }),
			config
		);
	});

	describe('a message kept in the content store', () => {
		const stored = () =>
			putContent(redis, Buffer.from('message'), ['work-attempt-1'], UPLOAD_HOLD_MS, 'personal');
		const hasContent = async () => (await redis.keys('mta:{content}:data:*')).length > 0;

		it('is dropped from the store once delivered', async () => {
			await run(createJob({ contentId: await stored() }));
			expect(await hasContent()).toBe(false);
		});

		it.each([
			{ age: 0, queued: 1, kept: true },
			{ age: 5 * DAY_MS, queued: 0, kept: false },
		])('is kept ($kept) by a deferral after $age ms', async ({ age, queued, kept }) => {
			const contentId = await stored();
			const { sendToMx } = await import('../../smtp/sender.js');
			vi.mocked(sendToMx).mockResolvedValue({
				success: false,
				bounceType: 'deferred',
				smtpCode: 451,
				error: '451 4.7.1 greylisted, please try again later',
			});
			const firstEnqueuedAt = Date.now() - age;
			await run(createJob({ contentId, firstEnqueuedAt }), { timestamp: firstEnqueuedAt });

			expect(queue.add).toHaveBeenCalledTimes(queued);
			if (kept) expect(queue.add.mock.calls[0]![0]!.data).toMatchObject({ contentId });
			expect(await hasContent()).toBe(kept);
		});

		it('is dropped when the message is never sent', async () => {
			const { isSuppressed } = await import('../../intelligence/suppressionList.js');
			vi.mocked(isSuppressed).mockResolvedValue(true);
			await run(createJob({ contentId: await stored() }));
			expect(await hasContent()).toBe(false);
		});

		it('fails the send, without blaming the recipient, when the content is gone', async () => {
			const { sendToMx } = await import('../../smtp/sender.js');
			vi.mocked(sendToMx).mockRejectedValue(new ContentMissingError('f'.repeat(64)));
			await run(createJob({ contentId: 'f'.repeat(64) }));

			const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
			expect(vi.mocked(notifyConvex).mock.calls.map((call) => call[0])).toEqual([
				expect.objectContaining({ event: 'failed', errorCode: 'CONTENT_UNAVAILABLE' }),
			]);
			expect(queue.add).not.toHaveBeenCalled();
		});
	});

	describe('a send that requires a DKIM signature', () => {
		const pem = () =>
			generateKeyPairSync('rsa', {
				modulusLength: 1024,
				publicKeyEncoding: { type: 'spki', format: 'pem' },
				privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
			}).privateKey;

		beforeEach(() => {
			clearDkimCache();
			clearDkimPublicationCache();
		});

		it('is held, not sent and not suppressed, when the domain has no key', async () => {
			const { sendToMx } = await import('../../smtp/sender.js');
			const { suppress } = await import('../../intelligence/suppressionList.js');
			const { notifyConvex } = await import('../../webhooks/convexNotifier.js');

			await run(createJob({ requireDkimSignature: true }));

			expect(sendToMx).not.toHaveBeenCalled();
			expect(suppress).not.toHaveBeenCalled();
			expect(notifyConvex).not.toHaveBeenCalled();
			expect(queue.add).toHaveBeenCalledOnce();
			expectJitteredDelay(queue.add.mock.calls[0]![0].delay as number, 5 * 60_000);
			expect(await readDkimSigningHolds(redis)).toEqual([
				{ domain: 'owlat.com', cause: 'no_key', since: expect.any(Number) },
			]);
		});

		it('holds a Postbox message whose key is lost rather than send it unsigned', async () => {
			const { sendToMx } = await import('../../smtp/sender.js');

			await run(
				createJob({
					messageId: 'pb-message1-0',
					organizationId: 'postbox',
					queueLane: 'postbox',
					requireDkimSignature: true,
				})
			);

			expect(sendToMx).not.toHaveBeenCalled();
			expect(queue.add).toHaveBeenCalledOnce();
			expect((await readDkimSigningHolds(redis))[0]?.cause).toBe('no_key');
		});

		it('is held the same way when the stored key is corrupt', async () => {
			const { sendToMx } = await import('../../smtp/sender.js');
			await setDkimKey(redis, 'owlat.com', 's1', 'not a private key', 'org-1');

			await run(createJob({ requireDkimSignature: true }));

			expect(sendToMx).not.toHaveBeenCalled();
			expect(queue.add).toHaveBeenCalledOnce();
			expect((await readDkimSigningHolds(redis))[0]?.cause).toBe('unusable');
		});

		it('goes out once the key is back, and the hold clears', async () => {
			const { sendToMx } = await import('../../smtp/sender.js');
			await run(createJob({ requireDkimSignature: true }));
			expect(sendToMx).not.toHaveBeenCalled();

			// The held message comes back as the successor the defer enqueued.
			const successor = queue.add.mock.calls[0]![0] as { jobId: string; data: EmailJob };
			await setDkimKey(redis, 'owlat.com', 's1', pem(), 'org-1');
			queue.add.mockClear();
			await run(successor.data, { id: successor.jobId });

			expect(sendToMx).toHaveBeenCalledOnce();
			expect(queue.add).not.toHaveBeenCalled();
			expect(await readDkimSigningHolds(redis)).toEqual([]);
		});

		it('still goes out unsigned when the requirement is absent', async () => {
			const { sendToMx } = await import('../../smtp/sender.js');

			await run(createJob());

			expect(sendToMx).toHaveBeenCalledOnce();
			expect(await readDkimSigningHolds(redis)).toEqual([]);
		});

		it("expires as the sender's problem, so the recipient keeps no soft bounce", async () => {
			const { notifyConvex } = await import('../../webhooks/convexNotifier.js');
			const { suppress } = await import('../../intelligence/suppressionList.js');
			const firstEnqueuedAt = Date.now() - 5 * DAY_MS;

			await run(createJob({ requireDkimSignature: true, firstEnqueuedAt }), {
				timestamp: firstEnqueuedAt,
			});

			expect(queue.add).not.toHaveBeenCalled();
			expect(suppress).not.toHaveBeenCalled();
			expect(notifyConvex).toHaveBeenCalledWith(
				expect.objectContaining({ event: 'bounced', bounceType: 'soft', bounceCause: 'sender' }),
				config,
				redis
			);
		});

		it('is held when compose refuses to sign after the phase passed', async () => {
			const { sendToMx } = await import('../../smtp/sender.js');
			const { suppress } = await import('../../intelligence/suppressionList.js');
			await setDkimKey(redis, 'owlat.com', 's1', pem(), 'org-1');
			vi.mocked(sendToMx).mockRejectedValue(
				new DkimSignatureUnavailableError('owlat.com', 'sign_failed')
			);

			await expect(run(createJob({ requireDkimSignature: true }))).resolves.toBeUndefined();

			expect(suppress).not.toHaveBeenCalled();
			expect(queue.add).toHaveBeenCalledOnce();
			expect((await readDkimSigningHolds(redis))[0]?.cause).toBe('sign_failed');
		});
	});
});
