/**
 * Behaviour of the POST /send intake handler.
 *
 * `/send` is the *only* send-intake route (the duplicated `/send/batch`
 * route was removed — see send.ts). These cases lock the per-message
 * gates that the deleted batch path silently skipped — validation,
 * org-scoping, dedup, the health gate — plus the job that gets built and
 * how it is routed onto the queue. The postbox From-forgery gate has its
 * own focused suite in `sendFromBinding.test.ts`.
 *
 * We construct the Hono handler directly with minimal fakes, so every
 * branch is reachable without a live Redis/queue or a real server.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { GOVERNED_MTA_MAX_MESSAGE_AGE_MS } from '@owlat/shared';
import { Hono } from 'hono';
import type { AuthEnv } from '../../__tests__/helpers/honoAuth.js';
import type { Queue } from 'groupmq';
import type Redis from 'ioredis';
import RedisMock from 'ioredis-mock';
import { createApp, type AuthContext } from '../../server.js';
import { buildGroupKey, extractDomain } from '../../queue/groups.js';
import { PRIORITY_BANDS, priorityToOrderMs } from '../../intelligence/engagementPriority.js';
import { logger } from '../../monitoring/logger.js';
import { createTestConfig } from '../../__tests__/helpers/fixtures.js';
import { ATTACHMENTS_UNSUPPORTED_ERROR } from '@owlat/mta-protocol';
import {
	CONTENT_STORE_MAX_BYTES,
	readContent,
	releaseJobContent,
} from '../../queue/contentStore.js';
import type { EmailJob } from '../../types.js';

vi.mock('../../redis.js', () => ({
	isRedisHealthy: vi.fn().mockResolvedValue(true),
	getRedis: vi.fn(),
}));
vi.mock('../../scaling/degradation.js', async () => {
	const actual = await vi.importActual('../../scaling/degradation.js');
	return {
		...actual,
		checkSystemHealth: vi
			.fn()
			.mockResolvedValue({ redisHealthy: true, backpressure: false, allIpsBlocked: false }),
	};
});
vi.mock('../routingDecision.js', () => ({
	readRoutingLease: vi.fn().mockResolvedValue({
		status: 'ok',
		lease: {
			token: 'test-routing-lease',
			destinationProvider: 'other',
			probe: false,
			globalProbe: false,
			globalBreakerGeneration: 0,
			providerBreakerGeneration: 0,
			expiresAt: Date.now() + 60_000,
		},
	}),
	isRoutingLeaseBoundTo: vi.fn().mockReturnValue(true),
	createRoutingDecisionHandler: vi.fn().mockReturnValue(() => new Response(null, { status: 204 })),
}));

const { createSendHandler, createSendReceiptHandler } = await import('../send.js');
const { promoteIntakeReceipt } = await import('../sendReceipt.js');
const { checkSystemHealth } = await import('../../scaling/degradation.js');
const mockedHealth = vi.mocked(checkSystemHealth);

afterEach(() => vi.useRealTimers());

interface FakeQueue {
	add: ReturnType<typeof vi.fn>;
	getJob: ReturnType<typeof vi.fn>;
}

function fakeQueue(): FakeQueue {
	const jobs = new Map<string, unknown>();
	return {
		add: vi.fn().mockImplementation(async (options: { jobId?: string }) => {
			if (options.jobId) jobs.set(options.jobId, options);
			return { id: 'mock-job-id' };
		}),
		// GroupMQ rejects for a job it does not hold; it never answers null.
		getJob: vi.fn().mockImplementation(async (id: string) => {
			if (!jobs.has(id)) throw new Error(`Job ${id} not found`);
			return jobs.get(id);
		}),
	};
}

function receiptRedis(): Redis {
	const values = new Map<string, string>();
	return fakeRedis({
		set: vi.fn(async (key: string, value: string, ...args: unknown[]) => {
			if (args.includes('NX') && values.has(key)) return null;
			values.set(key, value);
			return 'OK';
		}),
		get: vi.fn(async (key: string) => values.get(key) ?? null),
	});
}

/** Minimal Redis double. `set` returns 'OK' (new id) unless overridden. */
function fakeRedis(overrides: Record<string, unknown> = {}): Redis {
	return {
		zcard: vi.fn().mockResolvedValue(0),
		set: vi.fn().mockResolvedValue('OK'),
		del: vi.fn().mockResolvedValue(1),
		eval: vi.fn().mockResolvedValue(1),
		llen: vi.fn().mockResolvedValue(0),
		hgetall: vi.fn().mockResolvedValue({}),
		get: vi.fn().mockResolvedValue(null),
		...overrides,
	} as unknown as Redis;
}

function buildApp(
	queue: FakeQueue,
	redis: Redis,
	auth: AuthContext = { isMasterKey: true },
	mode: 'governed' | 'postbox' | 'system' = 'governed'
): Hono<AuthEnv> {
	const app = new Hono<AuthEnv>();
	app.use('/send', async (c, next) => {
		c.set('auth', auth);
		await next();
	});
	app.post('/send', createSendHandler(queue as unknown as Queue<never>, redis, mode));
	return app;
}

/** A request body that passes every gate; override fields per case. */
function validBody(overrides: Record<string, unknown> = {}): string {
	const messageId = typeof overrides['messageId'] === 'string' ? overrides['messageId'] : 'msg-1';
	return JSON.stringify({
		messageId,
		to: 'bob@example.com',
		from: 'alice@example.com',
		subject: 'Hi',
		html: '<p>x</p>',
		ipPool: 'transactional',
		organizationId: 'crm-orgA',
		messageType: 'transactional',
		deliveryDomain: 'production',
		dkimDomain: 'example.com',
		routingLease: 'test-routing-lease',
		workAttemptId: 'work-attempt-1',
		routingReentryToken: 'reentry-token',
		allowWarmupOverflow: false,
		routingReentry: {
			envelopeInput: { kind: 'transactional' },
			retryState: { attempt: 1, startedAt: Date.now(), idempotencyKey: messageId },
		},
		...overrides,
	});
}

function post(app: Hono<AuthEnv>, body: string) {
	return app.request('/send', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body,
	});
}

describe('POST /send — health gate', () => {
	it('returns 503 when Redis is unhealthy and does not enqueue', async () => {
		mockedHealth.mockResolvedValueOnce({
			redisHealthy: false,
			backpressure: false,
			allIpsBlocked: false,
		});
		const queue = fakeQueue();
		const res = await post(buildApp(queue, fakeRedis()), validBody());

		expect(res.status).toBe(503);
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('returns 429 under backpressure and does not enqueue', async () => {
		mockedHealth.mockResolvedValueOnce({
			redisHealthy: true,
			backpressure: true,
			allIpsBlocked: false,
		});
		const queue = fakeQueue();
		const res = await post(buildApp(queue, fakeRedis()), validBody());

		expect(res.status).toBe(429);
		expect(queue.add).not.toHaveBeenCalled();
	});
});

describe('POST /send — request validation', () => {
	it.each([
		{ offset: GOVERNED_MTA_MAX_MESSAGE_AGE_MS - 1, status: 200 },
		{ offset: GOVERNED_MTA_MAX_MESSAGE_AGE_MS, status: 400 },
		{ offset: GOVERNED_MTA_MAX_MESSAGE_AGE_MS + 1, status: 400 },
	] as const)(
		'enforces the original cumulative deadline at offset $offset',
		async ({ offset, status }) => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-03-01T00:00:00Z'));
			const startedAt = Date.now() - offset;
			const queue = fakeQueue();
			const res = await post(
				buildApp(queue, fakeRedis()),
				validBody({
					routingReentry: {
						envelopeInput: { kind: 'transactional' },
						retryState: { attempt: 1, startedAt, idempotencyKey: 'msg-1' },
					},
				})
			);

			expect(res.status).toBe(status);
			if (status === 200) {
				expect(queue.add).toHaveBeenCalledOnce();
				expect(queue.add.mock.calls[0]?.[0].data).toMatchObject({ firstEnqueuedAt: startedAt });
			} else {
				expect(queue.add).not.toHaveBeenCalled();
			}
		}
	);

	it('rejects a future delivery origin instead of rebasing it', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-01T00:00:00Z'));
		const queue = fakeQueue();
		const res = await post(
			buildApp(queue, fakeRedis()),
			validBody({
				routingReentry: {
					envelopeInput: { kind: 'transactional' },
					retryState: {
						attempt: 1,
						startedAt: Date.now() + 1,
						idempotencyKey: 'msg-1',
					},
				},
			})
		);
		expect(res.status).toBe(400);
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('returns 400 when a required field is missing', async () => {
		const queue = fakeQueue();
		const res = await post(buildApp(queue, fakeRedis()), validBody({ subject: undefined }));

		expect(res.status).toBe(400);
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('returns 400 on a malformed "to" address', async () => {
		const queue = fakeQueue();
		const res = await post(buildApp(queue, fakeRedis()), validBody({ to: 'not-an-email' }));

		expect(res.status).toBe(400);
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('returns 400 when dkimDomain is missing', async () => {
		const queue = fakeQueue();
		const res = await post(buildApp(queue, fakeRedis()), validBody({ dkimDomain: undefined }));

		expect(res.status).toBe(400);
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('returns 400 on an out-of-enum ipPool', async () => {
		const queue = fakeQueue();
		const res = await post(buildApp(queue, fakeRedis()), validBody({ ipPool: 'bulk' }));

		expect(res.status).toBe(400);
		expect(queue.add).not.toHaveBeenCalled();
	});

	it.each([
		['a numeric recipient', { to: 42 }],
		['a null subject', { subject: null }],
		['a header map holding a number', { headers: { 'X-Campaign': 7 } }],
		['an allowed-from list holding a number', { allowedFromAddresses: ['alice@example.com', 1] }],
		[
			'a re-entry clock sent as a string',
			{
				routingReentry: {
					envelopeInput: {},
					retryState: { attempt: 1, startedAt: String(Date.now()), idempotencyKey: 'msg-1' },
				},
			},
		],
		['an unknown governed messageType', { messageType: 'bulk' }],
	])('returns 400 for %s before touching Redis or the queue', async (_name, overrides) => {
		const queue = fakeQueue();
		const redis = fakeRedis();
		const res = await post(buildApp(queue, redis), validBody(overrides));

		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toMatch(/^Invalid request body: \$\./);
		expect(redis.set).not.toHaveBeenCalled();
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('returns 400, not 500, for a body that is not JSON or not an object', async () => {
		for (const body of ['{"messageId":', 'null', '[]']) {
			const queue = fakeQueue();
			const res = await post(buildApp(queue, fakeRedis()), body);
			expect(res.status, body).toBe(400);
			expect(queue.add).not.toHaveBeenCalled();
		}
	});

	it('answers 413 for a body declared past the intake cap, before reading it', async () => {
		const queue = fakeQueue();
		const res = await buildApp(queue, fakeRedis()).request('/send', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Content-Length': String(64 * 1024 * 1024) },
			body: validBody(),
		});
		expect(res.status).toBe(413);
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('queues a body carrying a field this build does not know yet', async () => {
		const queue = fakeQueue();
		const res = await post(buildApp(queue, fakeRedis()), validBody({ addedNextRelease: { x: 1 } }));
		expect(res.status).toBe(200);
		expect(queue.add).toHaveBeenCalledOnce();
	});

	it('accepts a display-name "from" and queues it (Name <addr> form)', async () => {
		// Composers build From via formatFromAddress(defaultFromName), so the
		// real wire value is "Owlat <noreply@...>", not a bare address. Before
		// the angle-addr fix, isValidEmail(body.from) rejected this and /send
		// 400'd every display-name send.
		const queue = fakeQueue();
		const res = await post(
			buildApp(queue, fakeRedis()),
			validBody({ from: 'Owlat <noreply@mail.example.com>' })
		);

		expect(res.status).toBe(200);
		expect(queue.add).toHaveBeenCalledTimes(1);
		// The full display-name header is preserved on the job (the compose
		// path re-encodes the From header from this value downstream).
		const arg = queue.add.mock.calls[0]![0] as { data: Record<string, unknown> };
		expect(arg.data['from']).toBe('Owlat <noreply@mail.example.com>');
	});

	it('returns 400 on a malformed angle-addr "from" (no usable address)', async () => {
		const queue = fakeQueue();
		const res = await post(
			buildApp(queue, fakeRedis()),
			validBody({ from: 'Owlat <not-an-email>' })
		);

		expect(res.status).toBe(400);
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('rejects a "from" whose display name carries CRLF header injection', async () => {
		// RFC 5322 §3.4 — a crafted display name must not be able to smuggle
		// an extra "Bcc:" header line into the message. The CR/LF guard
		// hard-stops it before parsing/queueing.
		const queue = fakeQueue();
		const res = await post(
			buildApp(queue, fakeRedis()),
			validBody({ from: 'Evil\r\nBcc: x <a@b.com>' })
		);

		expect(res.status).toBe(400);
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('rejects a bare "from" with a trailing CRLF-injected header line', async () => {
		const queue = fakeQueue();
		const res = await post(
			buildApp(queue, fakeRedis()),
			validBody({ from: 'noreply@mail.example.com\r\nBcc: evil@x.com' })
		);

		expect(res.status).toBe(400);
		expect(queue.add).not.toHaveBeenCalled();
	});
});

describe('POST /send — per-org credential scoping', () => {
	it('returns 403 when a per-org credential targets a different organization', async () => {
		const queue = fakeQueue();
		const auth = {
			isMasterKey: false,
			orgCredential: { organizationId: 'orgA' },
		} as unknown as AuthContext;
		const res = await post(
			buildApp(queue, fakeRedis(), auth),
			validBody({ organizationId: 'orgB' })
		);

		expect(res.status).toBe(403);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/not authorized/i);
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('accepts when a per-org credential matches the target organization', async () => {
		const queue = fakeQueue();
		const auth = {
			isMasterKey: false,
			orgCredential: { organizationId: 'orgA' },
		} as unknown as AuthContext;
		const res = await post(
			buildApp(queue, fakeRedis(), auth),
			validBody({ organizationId: 'orgA' })
		);

		expect(res.status).toBe(200);
		expect(queue.add).toHaveBeenCalledTimes(1);
	});
});

describe('POST /send — dedup', () => {
	it('queues one real replacement for a fresh re-entry attempt with the same provider id', async () => {
		const redis = receiptRedis();
		const queue = fakeQueue();
		const app = buildApp(queue, redis);
		const first = await post(
			app,
			validBody({ messageId: 'send-stable', workAttemptId: 'attempt-1' })
		);
		const replacement = await post(
			app,
			validBody({ messageId: 'send-stable', workAttemptId: 'attempt-2' })
		);
		const duplicate = await post(
			app,
			validBody({ messageId: 'send-stable', workAttemptId: 'attempt-2' })
		);

		expect([first.status, replacement.status, duplicate.status]).toEqual([200, 200, 200]);
		expect(queue.add).toHaveBeenCalledTimes(2);
		expect(queue.add.mock.calls.map((call) => call[0].jobId)).toEqual(['attempt-1', 'attempt-2']);
		expect(await replacement.json()).toMatchObject({ success: true, id: 'send-stable' });
		expect(await duplicate.json()).toMatchObject({
			success: true,
			id: 'send-stable',
			deduplicated: true,
		});
	});

	it('returns a deduplicated response without enqueuing when messageId was already seen', async () => {
		const queue = fakeQueue();
		// SET NX miss → key already exists → duplicate.
		const redis = fakeRedis({
			set: vi.fn().mockResolvedValue(null),
			get: vi
				.fn()
				.mockResolvedValue(
					JSON.stringify({ state: 'accepted', messageId: 'send_abc123', acceptedAt: Date.now() })
				),
		});
		const res = await post(buildApp(queue, redis), validBody({ messageId: 'send_abc123' }));

		expect(res.status).toBe(200);
		const body = (await res.json()) as { id: string; deduplicated?: boolean };
		// The dedup response MUST echo the submitted messageId (the VERP token),
		// NOT a literal "duplicate". The Convex worker stores this `id` as
		// providerMessageId and later bounce/complaint DSNs resolve on it via the
		// VERP Return-Path; a "duplicate" sentinel would make every post-acceptance
		// bounce resolve to send_not_found so the recipient is never suppressed.
		expect(body).toMatchObject({ success: true, id: 'send_abc123', deduplicated: true });
		expect(body.id).not.toBe('duplicate');
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('writes the work-attempt dedup key for the full four-day lifetime', async () => {
		const queue = fakeQueue();
		const redis = fakeRedis();
		await post(buildApp(queue, redis), validBody({ messageId: 'fresh-1' }));

		expect(redis.set).toHaveBeenNthCalledWith(
			1,
			'mta:work-attempts:work-attempt-1',
			expect.stringContaining('"state":"reserved"'),
			'PX',
			345_600_000,
			'NX'
		);
		expect(redis.set).toHaveBeenNthCalledWith(
			2,
			'mta:work-attempts:work-attempt-1',
			expect.stringContaining('"state":"accepted"'),
			'PX',
			345_600_000
		);
	});

	it('takes over a stale crash-before-add reservation with the same work identity', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-01T00:01:00Z'));
		const stale = JSON.stringify({
			state: 'reserved',
			messageId: 'msg-1',
			reservedAt: Date.now() - 30_001,
		});
		const redis = fakeRedis({
			set: vi.fn().mockResolvedValue(null),
			get: vi.fn().mockResolvedValue(stale),
			eval: vi.fn().mockResolvedValue(1),
		});
		const queue = fakeQueue();
		const response = await post(buildApp(queue, redis), validBody());

		expect(response.status).toBe(200);
		expect(queue.add).toHaveBeenCalledTimes(1);
		expect(queue.add.mock.calls[0]![0].jobId).toBe('work-attempt-1');
	});

	it('records acceptance when queue.add committed before its response was lost', async () => {
		const committed = { id: 'work-attempt-1' };
		const queue: FakeQueue = {
			add: vi.fn().mockRejectedValue(new Error('queue client response lost')),
			getJob: vi.fn().mockResolvedValue(committed),
		};
		const redis = fakeRedis();
		const response = await post(buildApp(queue, redis), validBody({ messageId: 'send-stable' }));

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ success: true, id: 'send-stable' });
		expect(redis.set).toHaveBeenLastCalledWith(
			'mta:work-attempts:work-attempt-1',
			expect.stringContaining('"state":"accepted"'),
			'PX',
			GOVERNED_MTA_MAX_MESSAGE_AGE_MS
		);
	});

	it.each([
		{ mode: 'governed' as const, receiptId: 'work-attempt-1', body: {} },
		{
			mode: 'postbox' as const,
			receiptId: 'msg-1',
			body: {
				organizationId: 'postbox',
				messageType: undefined,
				routingLease: undefined,
				routingReentry: undefined,
				routingReentryToken: undefined,
				workAttemptId: undefined,
				allowedFromAddresses: ['alice@example.com'],
			},
		},
		{
			mode: 'system' as const,
			receiptId: 'msg-1',
			body: {
				organizationId: 'system',
				messageType: undefined,
				routingLease: undefined,
				routingReentry: undefined,
				routingReentryToken: undefined,
				workAttemptId: undefined,
			},
		},
	])(
		'trusts worker-promoted $mode acceptance after completion trim and deduplicates replay',
		async ({ mode, receiptId, body }) => {
			const values = new Map<string, string>();
			const redis = fakeRedis({
				set: vi.fn(async (key: string, value: string, ...args: unknown[]) => {
					if (args.includes('NX') && values.has(key)) return null;
					values.set(key, value);
					return 'OK';
				}),
				get: vi.fn(async (key: string) => values.get(key) ?? null),
				eval: vi.fn().mockResolvedValue(0),
			});
			const queue: FakeQueue = {
				add: vi.fn(async (options) => {
					expect(options.jobId).toBe(options.data.intakeReceiptId);
					// Simulate the worker's pre-processing CAS and immediate GroupMQ trim,
					// followed by loss of queue.add's client response.
					values.set(
						`mta:work-attempts:${options.data.intakeReceiptId}`,
						JSON.stringify({
							state: 'accepted',
							messageId: options.data.messageId,
							acceptedAt: Date.now(),
						})
					);
					throw new Error('add response lost after completion');
				}),
				getJob: vi.fn().mockResolvedValue(null),
			};
			const app = buildApp(queue, redis, { isMasterKey: true }, mode);
			const requestBody = validBody(body);
			const response = await post(app, requestBody);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ success: true, id: 'msg-1' });
			expect(values.get(`mta:work-attempts:${receiptId}`)).toContain('"state":"accepted"');
			const replay = await post(app, requestBody);
			expect(replay.status).toBe(200);
			expect(await replay.json()).toMatchObject({ success: true, deduplicated: true });
			expect(queue.add).toHaveBeenCalledOnce();
		}
	);

	it('promotes only the same work-attempt/message reservation by CAS', async () => {
		const redis = new RedisMock();
		await redis.set(
			'mta:work-attempts:work-cas',
			JSON.stringify({ state: 'reserved', messageId: 'bound-message', reservedAt: Date.now() })
		);
		await expect(
			promoteIntakeReceipt(redis, {
				messageId: 'other-message',
				intakeReceiptId: 'work-cas',
			} as never)
		).rejects.toThrow('bound to another message');
		await promoteIntakeReceipt(redis, {
			messageId: 'bound-message',
			intakeReceiptId: 'work-cas',
		} as never);
		expect(await redis.get('mta:work-attempts:work-cas')).toContain('"state":"accepted"');
		expect(await redis.pttl('mta:work-attempts:work-cas')).toBeGreaterThan(
			GOVERNED_MTA_MAX_MESSAGE_AGE_MS - 1_000
		);
	});

	it('re-arms an accepted receipt so a message can survive to its expiry', async () => {
		// A message may be deferred right up to the four-day max age, and the
		// give-up bounce is emitted by a worker run at that age. If the receipt
		// expired at the first run's horizon, that final run would throw here,
		// the job would dead-letter, and the Convex Send would never terminalize.
		const redis = new RedisMock();
		const job = { messageId: 'long-lived', intakeReceiptId: 'work-long' } as never;
		await redis.set(
			'mta:work-attempts:work-long',
			JSON.stringify({ state: 'reserved', messageId: 'long-lived', reservedAt: Date.now() })
		);
		await promoteIntakeReceipt(redis, job);
		await redis.pexpire('mta:work-attempts:work-long', 5_000);

		await promoteIntakeReceipt(redis, job);

		expect(await redis.pttl('mta:work-attempts:work-long')).toBeGreaterThan(
			GOVERNED_MTA_MAX_MESSAGE_AGE_MS - 1_000
		);
		expect(await redis.get('mta:work-attempts:work-long')).toContain('"state":"accepted"');
	});

	it('does not re-arm a receipt bound to a different message', async () => {
		const redis = new RedisMock();
		await redis.set(
			'mta:work-attempts:work-foreign',
			JSON.stringify({ state: 'accepted', messageId: 'owner', acceptedAt: Date.now() }),
			'PX',
			5_000
		);
		await expect(
			promoteIntakeReceipt(redis, {
				messageId: 'intruder',
				intakeReceiptId: 'work-foreign',
			} as never)
		).rejects.toThrow('bound to another message');
		expect(await redis.pttl('mta:work-attempts:work-foreign')).toBeLessThanOrEqual(5_000);
	});
});

describe('GET /send/receipt/:workAttemptId', () => {
	function receiptApp(redis: Redis, auth: AuthContext): Hono<AuthEnv> {
		const app = new Hono<AuthEnv>();
		app.use('/send/*', async (c, next) => {
			c.set('auth', auth);
			await next();
		});
		app.get('/send/receipt/:workAttemptId', createSendReceiptHandler(redis));
		return app;
	}

	it('is master-only and does not disclose provider identity cross-org', async () => {
		const redis = fakeRedis({
			get: vi
				.fn()
				.mockResolvedValue(
					JSON.stringify({ state: 'accepted', messageId: 'send-secret', acceptedAt: Date.now() })
				),
		});
		const response = await receiptApp(redis, {
			isMasterKey: false,
			orgCredential: { organizationId: 'other-org', name: 'credential', createdAt: 0 },
		}).request('/send/receipt/guessed-work-id');
		expect(response.status).toBe(403);
		expect(await response.text()).not.toContain('send-secret');
	});

	it('returns durable accepted evidence to the master reconciler', async () => {
		const redis = fakeRedis({
			get: vi
				.fn()
				.mockResolvedValue(
					JSON.stringify({ state: 'accepted', messageId: 'send-stable', acceptedAt: Date.now() })
				),
		});
		const response = await receiptApp(redis, { isMasterKey: true }).request('/send/receipt/work-1');
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ state: 'accepted', messageId: 'send-stable' });
	});

	it.each([
		['the legacy literal 1', '1'],
		['null', 'null'],
		['an array', JSON.stringify([{ state: 'accepted', messageId: 'm', acceptedAt: 1 }])],
		[
			'an accepted receipt without acceptedAt',
			JSON.stringify({ state: 'accepted', messageId: 'm' }),
		],
		['a non-string messageId', JSON.stringify({ state: 'accepted', messageId: 7, acceptedAt: 1 })],
		[
			'a reserved receipt timed as accepted',
			JSON.stringify({ state: 'reserved', messageId: 'm', acceptedAt: 1 }),
		],
	])('answers absent for %s', async (_label, stored) => {
		const redis = fakeRedis({ get: vi.fn().mockResolvedValue(stored) });
		const response = await receiptApp(redis, { isMasterKey: true }).request('/send/receipt/work-1');
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ state: 'absent' });
	});

	it('enforces master-only access through the real /send/* authentication middleware', async () => {
		const receipt = JSON.stringify({
			state: 'accepted',
			messageId: 'send-secret',
			acceptedAt: Date.now(),
		});
		const redis = fakeRedis({
			get: vi.fn(async (key: string) => {
				if (key === 'mta:cred:org-key') {
					return JSON.stringify({ organizationId: 'other-org', name: 'other', createdAt: 1 });
				}
				if (key === 'mta:work-attempts:work-1') return receipt;
				return null;
			}),
		});
		const app = createApp(
			fakeQueue() as unknown as Queue<never>,
			redis,
			createTestConfig({ apiKey: 'master-key' })
		);
		const request = (token?: string) =>
			app.request('/send/receipt/work-1', {
				headers: token ? { Authorization: `Bearer ${token}` } : {},
			});

		expect((await request()).status).toBe(401);
		const crossOrg = await request('org-key');
		expect(crossOrg.status).toBe(403);
		expect(await crossOrg.text()).not.toContain('send-secret');
		const master = await request('master-key');
		expect(master.status).toBe(200);
		expect(await master.json()).toMatchObject({ state: 'accepted', messageId: 'send-secret' });
	});
});

describe('POST /send — job construction and routing', () => {
	it('builds the EmailJob and routes it by ipPool + recipient domain', async () => {
		const queue = fakeQueue();
		const res = await post(
			buildApp(queue, fakeRedis()),
			validBody({ to: 'bob@acme.com', ipPool: 'campaign', engagementScore: 90 })
		);

		expect(res.status).toBe(200);
		expect(queue.add).toHaveBeenCalledTimes(1);

		const arg = queue.add.mock.calls[0]![0] as {
			groupId: string;
			data: Record<string, unknown>;
			orderMs: number;
		};
		expect(arg.data).toMatchObject({
			messageId: 'msg-1',
			to: 'bob@acme.com',
			from: 'alice@example.com',
			subject: 'Hi',
			html: '<p>x</p>',
			ipPool: 'campaign',
			organizationId: 'crm-orgA',
			dkimDomain: 'example.com',
		});
		expect(arg.groupId).toBe(buildGroupKey('campaign', extractDomain('bob@acme.com')));
		expect(typeof arg.orderMs).toBe('number');
	});

	it('puts Postbox intake on its own per-domain lane (plan 2.13)', async () => {
		const queue = fakeQueue();
		const res = await post(
			buildApp(queue, fakeRedis(), { isMasterKey: true }, 'postbox'),
			validBody({
				to: 'bob@Gmail.com',
				organizationId: 'postbox',
				messageType: undefined,
				allowedFromAddresses: ['alice@example.com'],
				routingLease: undefined,
				routingReentry: undefined,
				routingReentryToken: undefined,
				workAttemptId: undefined,
			})
		);

		expect(res.status).toBe(200);
		const arg = queue.add.mock.calls[0]![0] as {
			groupId: string;
			data: { ipPool: string; queueLane?: string };
		};
		// Same IP pool, different FIFO: only the queue group changes.
		expect(arg.data.ipPool).toBe('transactional');
		expect(arg.data.queueLane).toBe('postbox');
		expect(arg.groupId).toBe('postbox:transactional:gmail.com');
	});

	it('keeps a governed request for the mailto unsubscribe target on the job', async () => {
		const queue = fakeQueue();
		const res = await post(
			buildApp(queue, fakeRedis()),
			validBody({ messageType: 'campaign', listUnsubscribeMailto: true })
		);

		expect(res.status).toBe(200);
		const arg = queue.add.mock.calls[0]![0] as { data: { listUnsubscribeMailto?: boolean } };
		expect(arg.data.listUnsubscribeMailto).toBe(true);
	});

	it('ignores a mailto unsubscribe request on Postbox mail', async () => {
		const queue = fakeQueue();
		const res = await post(
			buildApp(queue, fakeRedis(), { isMasterKey: true }, 'postbox'),
			validBody({
				organizationId: 'postbox',
				messageType: undefined,
				allowedFromAddresses: ['alice@example.com'],
				routingLease: undefined,
				routingReentry: undefined,
				routingReentryToken: undefined,
				workAttemptId: undefined,
				listUnsubscribeMailto: true,
			})
		);

		expect(res.status).toBe(200);
		const arg = queue.add.mock.calls[0]![0] as { data: { listUnsubscribeMailto?: boolean } };
		expect(arg.data.listUnsubscribeMailto).toBeUndefined();
	});

	it('keeps the governed message stream on the job', async () => {
		const queue = fakeQueue();
		const res = await post(buildApp(queue, fakeRedis()), validBody({ messageType: 'campaign' }));

		expect(res.status).toBe(200);
		const arg = queue.add.mock.calls[0]![0] as { data: { messageType?: string } };
		expect(arg.data.messageType).toBe('campaign');
	});

	it('ignores a queueLane a governed caller puts in the request body', async () => {
		const queue = fakeQueue();
		const res = await post(buildApp(queue, fakeRedis()), validBody({ queueLane: 'postbox' }));

		expect(res.status).toBe(200);
		const arg = queue.add.mock.calls[0]![0] as {
			groupId: string;
			data: { queueLane?: string };
		};
		expect(arg.data.queueLane).toBeUndefined();
		expect(arg.groupId).toBe('transactional:example.com');
	});

	it('accepts an authorized Postbox PGP/MIME message without rewriting it', async () => {
		const queue = fakeQueue();
		const sealedMime = [
			'From: alice@example.com',
			'To: bob@example.com',
			'Subject: ...',
			'MIME-Version: 1.0',
			'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="sealed"',
			'',
			'--sealed--',
			'',
		].join('\r\n');
		const sealedMimeBase64 = Buffer.from(sealedMime).toString('base64');
		const res = await post(
			buildApp(queue, fakeRedis(), { isMasterKey: true }, 'postbox'),
			validBody({
				organizationId: 'postbox',
				messageType: undefined,
				subject: '...',
				sealedMimeBase64,
				allowedFromAddresses: ['alice@example.com'],
				routingLease: undefined,
				routingReentry: undefined,
				routingReentryToken: undefined,
				workAttemptId: undefined,
			})
		);

		expect(res.status).toBe(200);
		const arg = queue.add.mock.calls[0]![0] as { data: { sealedMimeBase64?: string } };
		expect(arg.data.sealedMimeBase64).toBe(sealedMimeBase64);
	});

	it('rejects sealed MIME whose From does not match the authorized envelope', async () => {
		const queue = fakeQueue();
		const forged = [
			'From: mallory@example.com',
			'Subject: ...',
			'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="x"',
			'',
			'--x--',
		].join('\r\n');
		const res = await post(
			buildApp(queue, fakeRedis(), { isMasterKey: true }, 'postbox'),
			validBody({
				organizationId: 'postbox',
				messageType: undefined,
				subject: '...',
				sealedMimeBase64: Buffer.from(forged).toString('base64'),
				allowedFromAddresses: ['alice@example.com'],
				routingLease: undefined,
				routingReentry: undefined,
			})
		);
		expect(res.status).toBe(400);
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('copies anti-loop headers (vacation auto-reply) onto the enqueued job', async () => {
		// RFC 3834 §5: a vacation auto-reply MUST be stamped Auto-Submitted:
		// auto-replied (so a receiving auto-responder won't reply back) and
		// X-Auto-Response-Suppress: All (so Exchange/Outlook won't pile on). The
		// /send intake must carry these through to the job so the SMTP sender can
		// put them on the wire — dropping them here would silently un-loop-protect
		// every auto-reply.
		const queue = fakeQueue();
		const headers = {
			'Auto-Submitted': 'auto-replied',
			'X-Auto-Response-Suppress': 'All',
			Precedence: 'auto_reply',
		};
		const res = await post(buildApp(queue, fakeRedis()), validBody({ headers }));

		expect(res.status).toBe(200);
		const arg = queue.add.mock.calls[0]![0] as { data: { headers?: Record<string, string> } };
		expect(arg.data.headers).toEqual(headers);
	});

	it('leaves headers undefined on the job when the request omits them', async () => {
		const queue = fakeQueue();
		await post(buildApp(queue, fakeRedis()), validBody());
		const arg = queue.add.mock.calls[0]![0] as { data: { headers?: Record<string, string> } };
		expect(arg.data.headers).toBeUndefined();
	});

	it('returns the stable provider message id on success', async () => {
		const queue = fakeQueue();
		const res = await post(buildApp(queue, fakeRedis()), validBody());

		expect(res.status).toBe(200);
		const body = (await res.json()) as { success: boolean; id: string };
		expect(body).toMatchObject({ success: true, id: 'msg-1' });
	});

	// ── async-DSN attribution regression (audit PR-01) ────────────────────────
	// Queue identity is per attempt, while provider/VERP identity is stable for
	// the Send. A fresh routing re-entry can therefore queue without duplicating
	// provider attribution.
	it('uses workAttemptId as jobId while returning the stable provider id', async () => {
		// A queue double that honours the supplied jobId, exactly like groupmq's
		// `AddOptions.jobId` does — the returned Job.id is the jobId we passed.
		const queue: FakeQueue = {
			add: vi
				.fn()
				.mockImplementation((opts: { jobId?: string }) =>
					Promise.resolve({ id: opts.jobId ?? 'random-uuid' })
				),
			getJob: vi.fn().mockResolvedValue(null),
		};
		const res = await post(buildApp(queue, fakeRedis()), validBody({ messageId: 'send_abc123' }));

		expect(res.status).toBe(200);
		// queue.add uses the unique attempt identity.
		const arg = queue.add.mock.calls[0]![0] as { jobId?: string };
		expect(arg.jobId).toBe('work-attempt-1');
		// The response still echoes the stable provider/VERP identity.
		const body = (await res.json()) as { success: boolean; id: string };
		expect(body).toMatchObject({ success: true, id: 'send_abc123' });
	});

	it('returns 500 when the enqueue fails', async () => {
		const queue: FakeQueue = {
			add: vi.fn().mockRejectedValue(new Error('queue down')),
			getJob: vi.fn().mockResolvedValue(null),
		};
		const res = await post(buildApp(queue, fakeRedis()), validBody());

		expect(res.status).toBe(500);
	});
});

describe('POST /send — engagement score is validated, never cast', () => {
	const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

	beforeEach(() => warn.mockClear());

	/** Enqueue one message and report the banding inputs it produced. */
	async function enqueue(body: string) {
		const queue = fakeQueue();
		const res = await post(buildApp(queue, fakeRedis()), body);
		expect(res.status).toBe(200);
		const arg = queue.add.mock.calls[0]![0] as {
			data: Record<string, unknown>;
			orderMs: number;
		};
		return { score: arg.data['engagementScore'], orderMs: arg.orderMs };
	}

	it('bands a genuine score and carries it onto the job', async () => {
		// Through `priorityToOrderMs`, not the band constant: the two are equal only
		// because that encoding currently returns the priority verbatim above LOW.
		expect(await enqueue(validBody({ engagementScore: 90 }))).toEqual({
			score: 90,
			orderMs: priorityToOrderMs(PRIORITY_BANDS.HIGH),
		});
		expect(warn).not.toHaveBeenCalled();
	});

	it('logs the drop so a producer that regresses to a cast is findable', async () => {
		await enqueue(validBody({ engagementScore: '90' }));

		// Rendered, so the quotes that identify the regression survive the log line.
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({ messageId: 'msg-1', engagementScore: '"90"' }),
			expect.stringContaining('engagement score')
		);
	});

	it('bounds the rendering of an oversized score rather than logging it whole', async () => {
		await enqueue(validBody({ engagementScore: { note: 'x'.repeat(4096) } }));

		const logged = warn.mock.calls[0]?.[0] as { engagementScore?: string };
		expect(logged.engagementScore?.length).toBeLessThanOrEqual(64);
	});

	it.each([
		['a numeric string', validBody({ engagementScore: '90' })],
		['a boolean', validBody({ engagementScore: true })],
		['an object', validBody({ engagementScore: { valueOf: 90 } })],
		['above the producer range', validBody({ engagementScore: 150 })],
		['below the producer range', validBody({ engagementScore: -5 })],
		// JSON has no NaN/Infinity literal, but an overflowing exponent parses to
		// Infinity — which compares `>=` against every cut.
		[
			'an overflowing exponent',
			validBody({ engagementScore: 0 }).replace('"engagementScore":0', '"engagementScore":1e999'),
		],
	])('drops %s and bands DEFAULT', async (_label, body) => {
		expect(await enqueue(body)).toEqual({
			score: undefined,
			orderMs: priorityToOrderMs(PRIORITY_BANDS.DEFAULT),
		});
	});
});

describe('POST /send — attachments', () => {
	const ICS = Buffer.from('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n').toString('base64');
	const systemOverrides = {
		organizationId: 'system',
		messageType: undefined,
		routingLease: undefined,
		routingReentry: undefined,
		routingReentryToken: undefined,
		workAttemptId: undefined,
	};
	const invite = {
		filename: 'invite.ics',
		contentType: 'text/calendar; method=REQUEST; charset=utf-8',
		contentBase64: ICS,
	};

	async function send(mode: 'governed' | 'postbox' | 'system', overrides: Record<string, unknown>) {
		const queue = fakeQueue();
		const res = await post(
			buildApp(queue, fakeRedis(), { isMasterKey: true }, mode),
			validBody(overrides)
		);
		return { res, queue };
	}

	it('carries a system message attachment onto the job', async () => {
		const { res, queue } = await send('system', { ...systemOverrides, attachments: [invite] });
		expect(res.status).toBe(200);
		const arg = queue.add.mock.calls[0]![0] as { data: Record<string, unknown> };
		expect(arg.data['attachments']).toEqual([invite]);
	});

	it('leaves a job without attachments unchanged', async () => {
		const { res, queue } = await send('system', systemOverrides);
		expect(res.status).toBe(200);
		const arg = queue.add.mock.calls[0]![0] as { data: Record<string, unknown> };
		expect(arg.data).not.toHaveProperty('attachments');
	});

	describe('of tenant mail', () => {
		const store = new RedisMock() as unknown as Redis;
		const contentKeys = () => store.keys('mta:{content}:data:*');
		const sendFiles = async (attachments: unknown[], queue = fakeQueue()) => ({
			res: await post(buildApp(queue, store), validBody({ attachments })),
			queue,
		});

		beforeEach(async () => {
			await store.flushall();
		});

		it('are stored outside the job, which holds them for its delivery', async () => {
			const { res, queue } = await sendFiles([invite]);
			expect(res.status).toBe(200);
			const { data } = queue.add.mock.calls[0]![0] as { data: EmailJob };
			expect(data).not.toHaveProperty('attachments');
			expect(data.storedAttachments).toMatchObject({ count: 1, bytes: 32 });
			const stored = await readContent(store, data.storedAttachments!.contentId);
			expect(JSON.parse(stored.toString())).toEqual([invite]);
			await releaseJobContent(store, data);
			expect(await contentKeys()).toEqual([]);
		});

		it('keep going when their name or type cannot be a MIME header', async () => {
			const { res, queue } = await sendFiles([
				{ filename: 'a "b"\r\n.pdf', contentType: 'pdf\r\nBcc: x@example.com', contentBase64: ICS },
			]);
			expect(res.status).toBe(200);
			const { data } = queue.add.mock.calls[0]![0] as { data: EmailJob };
			const stored = await readContent(store, data.storedAttachments!.contentId);
			expect(JSON.parse(stored.toString())).toEqual([
				{ filename: 'a _b___.pdf', contentType: 'application/octet-stream', contentBase64: ICS },
			]);
		});

		it('are refused with the limit they exceed', async () => {
			const { res } = await sendFiles([
				{ ...invite, contentBase64: Buffer.alloc(25 * 1024 * 1024 + 1).toString('base64') },
			]);
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({ error: 'attachments exceed the 25 MiB limit' });
		});

		it('leave nothing behind when the job is not queued', async () => {
			const queue = fakeQueue();
			queue.add.mockRejectedValue(new Error('queue down'));
			expect((await sendFiles([invite], queue)).res.status).toBe(500);
			expect(await contentKeys()).toEqual([]);
		});

		it('wait at the backend while the message store is full', async () => {
			await store.set('mta:{content}:total', String(CONTENT_STORE_MAX_BYTES));
			const { res, queue } = await sendFiles([invite]);
			expect(res.status).toBe(503);
			expect(await res.json()).toMatchObject({ code: 'CONTENT_STORE_FULL' });
			expect(queue.add).not.toHaveBeenCalled();
			await store.del('mta:{content}:total');
			expect((await sendFiles([invite])).res.status).toBe(200);
		});
	});

	it('are refused on the Postbox intake', async () => {
		const { res, queue } = await send('postbox', {
			...systemOverrides,
			organizationId: 'postbox',
			allowedFromAddresses: ['alice@example.com'],
			attachments: [invite],
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: ATTACHMENTS_UNSUPPORTED_ERROR });
		expect(queue.add).not.toHaveBeenCalled();
	});

	it.each([
		[
			'a header break in the type',
			{ ...invite, contentType: 'text/calendar\r\nBcc: x@example.com' },
		],
		['a quote in the filename', { ...invite, filename: 'in"vite.ics' }],
		['a path in the filename', { ...invite, filename: '../invite.ics' }],
		['bytes that are not base64', { ...invite, contentBase64: 'not base64!' }],
		['a missing field', { filename: 'invite.ics', contentBase64: ICS }],
	])('refuses %s', async (_label, entry) => {
		const { res, queue } = await send('system', { ...systemOverrides, attachments: [entry] });
		expect(res.status).toBe(400);
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('refuses more files or bytes than a system message carries', async () => {
		const many = await send('system', {
			...systemOverrides,
			attachments: Array.from({ length: 5 }, () => invite),
		});
		expect(many.res.status).toBe(400);
		const large = await send('system', {
			...systemOverrides,
			attachments: [{ ...invite, contentBase64: Buffer.alloc(600 * 1024).toString('base64') }],
		});
		expect(large.res.status).toBe(400);
	});
});

describe('POST /send — correlation header', () => {
	function postWith(app: Hono<AuthEnv>, correlation: string) {
		return app.request('/send', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'x-owlat-correlation': correlation },
			body: validBody(),
		});
	}

	it('stores a valid header on the queued job, outside the body contract', async () => {
		const queue = fakeQueue();
		const res = await postWith(buildApp(queue, fakeRedis()), 'txn_V1StGXR8_Z5jdHi6');

		expect(res.status).toBe(200);
		const arg = queue.add.mock.calls[0]![0] as { data: Record<string, unknown> };
		expect(arg.data['correlationId']).toBe('txn_V1StGXR8_Z5jdHi6');
		// It is not a work identity: the queue identity is untouched.
		expect(arg).toMatchObject({ jobId: 'work-attempt-1' });
	});

	it('drops a malformed header instead of refusing the send', async () => {
		const queue = fakeQueue();
		const res = await postWith(buildApp(queue, fakeRedis()), 'not a valid id');

		expect(res.status).toBe(200);
		const arg = queue.add.mock.calls[0]![0] as { data: Record<string, unknown> };
		expect(arg.data).not.toHaveProperty('correlationId');
	});

	it('queues a job without one when the producer sent no header', async () => {
		const queue = fakeQueue();
		const res = await post(buildApp(queue, fakeRedis()), validBody());

		expect(res.status).toBe(200);
		const arg = queue.add.mock.calls[0]![0] as { data: Record<string, unknown> };
		expect(arg.data).not.toHaveProperty('correlationId');
	});
});
