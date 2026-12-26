/**
 * Mail a person waits for, while a campaign fills the queue: which mail the
 * intake still takes, what a repeat of an accepted message is told, and what
 * runs next. The queue is the real GroupMQ with its Lua scripts, because the
 * order is theirs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import RedisMock from 'ioredis-mock';
import type { Queue } from 'groupmq';
import type Redis from 'ioredis';
import type { AuthEnv } from '../../__tests__/helpers/honoAuth.js';
import { withLuaScripting } from '../../__tests__/helpers/luaScriptedRedisMock.js';
import { handoffDeferredJob } from '../../queue/deferHandoff.js';
import { buildGroupKey, extractDomain } from '../../queue/groups.js';
import { QUEUE_KEY_NAMESPACE } from '../../queue/namespace.js';
import { createEmailQueue } from '../../queue/setup.js';
import type { EmailJob } from '../../types.js';
import { createSendHandler } from '../send.js';
import { createSendContentHandler } from '../sendContent.js';
import { intakeReceiptKey } from '../sendReceipt.js';

vi.mock('../../redis.js', () => ({
	isRedisHealthy: vi.fn().mockResolvedValue(true),
	getRedis: vi.fn(),
}));
const { revalidate } = vi.hoisted(() => ({ revalidate: vi.fn() }));
vi.mock('../sendRoutingLease.js', () => ({ revalidateRoutingLease: revalidate }));

type Kind = 'campaign' | 'automation' | 'transactional' | 'postbox' | 'system';
const PATHS: Partial<Record<Kind, string>> = { postbox: '/send/postbox', system: '/send/system' };

let redis: Redis;
let queue: Queue<EmailJob>;
let app: Hono<AuthEnv>;
let sent: number;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date', 'performance'] });
	revalidate.mockResolvedValue({ ok: true, routingLease: { token: 'lease' } });
	redis = new RedisMock() as unknown as Redis;
	await redis.flushall();
	withLuaScripting(redis);
	queue = createEmailQueue(redis);
	sent = 0;
	app = new Hono<AuthEnv>();
	app.use('/send/*', async (c, next) => {
		c.set('auth', { isMasterKey: true });
		await next();
	});
	app.post('/send/tenant', createSendHandler(queue, redis));
	app.post('/send/postbox', createSendHandler(queue, redis, 'postbox'));
	app.post('/send/system', createSendHandler(queue, redis, 'system'));
	app.post('/send/content', createSendContentHandler(queue, redis));
});

afterEach(() => vi.useRealTimers());

const postJson = (path: string, body: unknown) =>
	app.request(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});

function send(kind: Kind, overrides: Record<string, unknown> = {}) {
	const messageId = (overrides['messageId'] as string | undefined) ?? `${kind}-${++sent}`;
	const isBulk = kind === 'campaign' || kind === 'automation';
	const isGoverned = isBulk || kind === 'transactional';
	return postJson(PATHS[kind] ?? '/send/tenant', {
		messageId,
		to: 'bob@example.com',
		from: 'alice@example.com',
		subject: 'Hi',
		html: '<p>x</p>',
		dkimDomain: 'example.com',
		ipPool: isBulk ? 'campaign' : 'transactional',
		organizationId: isGoverned ? 'org-1' : kind,
		...(kind === 'postbox' ? { allowedFromAddresses: ['alice@example.com'] } : {}),
		...(isGoverned
			? {
					messageType: kind,
					deliveryDomain: 'production',
					routingLease: 'lease',
					workAttemptId: messageId,
					routingReentryToken: 'token',
					routingReentry: {
						envelopeInput: {},
						retryState: { attempt: 1, startedAt: Date.now(), idempotencyKey: messageId },
					},
				}
			: {}),
		...overrides,
	});
}

/** From now on `depth` messages wait. The intake reads the depth once a second. */
function holdDepthAt(depth: number) {
	vi.spyOn(queue, 'getWaitingCount').mockResolvedValue(depth);
	vi.advanceTimersByTime(1_000);
}

describe('what the intake takes while the queue fills up', () => {
	const KINDS: Kind[] = ['campaign', 'automation', 'transactional', 'postbox', 'system'];

	it.each([
		{ depth: 8_000, refused: [] },
		{ depth: 8_001, refused: ['campaign', 'automation'] },
		{ depth: 9_001, refused: ['campaign', 'automation', 'transactional'] },
		{ depth: 10_001, refused: KINDS },
	])('refuses $refused with $depth messages waiting', async ({ depth, refused }) => {
		holdDepthAt(depth);
		const answers = await Promise.all(KINDS.map(async (kind) => (await send(kind)).status));
		expect(KINDS.filter((_, i) => answers[i] === 429)).toEqual(refused);
		expect(answers.filter((status) => status === 200)).toHaveLength(KINDS.length - refused.length);
	});

	it('goes by the message type and not by the pool a route picked', async () => {
		holdDepthAt(8_001);
		expect((await send('campaign', { ipPool: 'transactional' })).status).toBe(429);
		expect((await send('transactional', { ipPool: 'campaign' })).status).toBe(200);
	});

	it('does not let a request body claim the reserve', async () => {
		holdDepthAt(9_001);
		const claimed = { queueLane: 'postbox', mailClass: 'personal' };
		expect((await send('transactional', claimed)).status).toBe(429);
		expect((await send('campaign', claimed)).status).toBe(429);
	});
});

describe('a repeat of an accepted message while the queue is full', () => {
	it.each(['campaign', 'transactional', 'postbox', 'system'] as const)(
		'is answered as accepted for %s mail',
		async (kind) => {
			expect((await send(kind, { messageId: 'm-1' })).status).toBe(200);
			holdDepthAt(10_001);

			const repeat = await send(kind, { messageId: 'm-1' });
			expect(await repeat.json()).toEqual({ success: true, id: 'm-1', deduplicated: true });
			expect((await send(kind, { messageId: 'm-2' })).status).toBe(429);
		}
	);

	it('is recognised by its queued job when its receipt was never completed', async () => {
		await send('postbox', { messageId: 'm-1' });
		await redis.set(
			intakeReceiptKey('m-1'),
			JSON.stringify({ state: 'reserved', messageId: 'm-1', reservedAt: Date.now() })
		);
		holdDepthAt(10_001);

		const repeat = await send('postbox', { messageId: 'm-1' });
		expect(await repeat.json()).toMatchObject({ success: true, deduplicated: true });
	});

	it('does not ask for the routing lease again', async () => {
		await send('campaign', { messageId: 'm-1' });
		revalidate.mockResolvedValue({ ok: false, error: 'expired', code: 'ROUTING_DECISION_EXPIRED' });

		const repeat = await send('campaign', { messageId: 'm-1' });
		expect(await repeat.json()).toMatchObject({ success: true, deduplicated: true });
	});

	it('may upload its content again, so that its post can be answered', async () => {
		await send('postbox', { messageId: 'm-1' });
		holdDepthAt(10_001);
		const mimeBase64 = Buffer.from('From: alice@example.com\r\n\r\nhi').toString('base64');

		const upload = async (messageIds: string[]) =>
			(await postJson('/send/content', { messageIds, mimeBase64 })).status;
		expect(await upload(['m-1', 'm-2'])).toBe(200);
		expect(await upload(['m-2'])).toBe(429);
	});
});

describe('what runs next', () => {
	/** A campaign to more domains than the workers have slots. */
	async function queueCampaign(domains: number, perDomain = 2) {
		for (let n = 0; n < perDomain; n++) {
			for (let d = 0; d < domains; d++) {
				await send('campaign', { to: `r${n}@d${d}.example`, engagementScore: 95 });
			}
		}
	}

	/** The next `count` jobs a worker with free slots would take. */
	async function reserveNext(count: number): Promise<string[]> {
		const ids: string[] = [];
		for (let i = 0; i < count; i++) ids.push((await queue.reserve())?.id ?? 'none');
		return ids;
	}

	it('takes personal and system mail first, then transactional, then the campaign', async () => {
		await queueCampaign(30);
		await send('transactional', { messageId: 'receipt', to: 'a@one.example' });
		await send('system', { messageId: 'reset', to: 'a@two.example' });
		await send('postbox', { messageId: 'reply', to: 'a@three.example' });

		expect(await reserveNext(3)).toEqual(['reset', 'reply', 'receipt']);
		expect((await reserveNext(1))[0]).toMatch(/^campaign-/);
	});

	it('gives system mail its own turn at a domain with a transactional burst', async () => {
		for (let i = 1; i <= 3; i++) await send('transactional', { messageId: `burst-${i}` });
		expect(await reserveNext(1)).toEqual(['burst-1']);
		await send('system', { messageId: 'reset' });
		expect(await reserveNext(1)).toEqual(['reset']);
	});

	/** Finish a job the way the worker does; returns the job it runs in the same slot. */
	async function finish(id: string, groupId: string): Promise<string | null> {
		const now = Date.now();
		const next = await queue.completeAndReserveNextWithMetadata(id, groupId, null, {
			processedOn: now,
			finishedOn: now,
			attempts: 0,
			maxAttempts: 5,
		});
		return next?.id ?? null;
	}

	it('gives up a campaign slot to waiting personal mail after one message', async () => {
		await queueCampaign(1, 3);
		const [first] = await reserveNext(1);
		const group = 'campaign:d0.example';
		// With nothing more urgent, the slot stays with the domain.
		const second = await finish(first!, group);
		expect(second).toMatch(/^campaign-/);

		await send('postbox', { messageId: 'reply' });
		expect(await finish(second!, group)).toBeNull();
		const [reply, third] = await reserveNext(2);
		expect(reply).toBe('reply');
		expect(third).toMatch(/^campaign-/);
	});

	/** The job a deferred message comes back as. */
	async function defer(id: string, delayMs: number) {
		const job = await queue.getJob(id);
		const data = job.data;
		const group = buildGroupKey(data.ipPool, extractDomain(data.to), data.queueLane);
		await handoffDeferredJob(redis, queue, id, data, group, delayMs);
		return finish(id, group);
	}

	it('runs a retry of personal mail before the campaign once it is due', async () => {
		await send('postbox', { messageId: 'reply' });
		await reserveNext(1);
		await defer('reply', 60_000);
		await queueCampaign(2);
		expect((await reserveNext(1))[0]).toMatch(/^campaign-/);

		vi.advanceTimersByTime(61_000);
		await queue.promoteDelayedJobsBounded();
		expect((await queue.reserve())?.data.messageId).toBe('reply');
	});

	it('does not hold new mail to a domain behind a retry that is not due', async () => {
		await send('postbox', { messageId: 'reply' });
		await reserveNext(1);
		await defer('reply', 60_000);
		await send('postbox', { messageId: 'second' });
		expect(await reserveNext(1)).toEqual(['second']);
	});

	it('reaches the campaign past many domains that wait for a retry', async () => {
		for (let d = 0; d < 60; d++) {
			const to = `a@t${d}.example`;
			await send('transactional', { messageId: `first-${d}`, to });
			await reserveNext(1);
			await defer(`first-${d}`, 60_000);
			await send('transactional', { messageId: `second-${d}`, to });
			await reserveNext(1);
			await finish(`second-${d}`, `transactional:t${d}.example`);
		}
		// A reserve looks through a bounded number of ready domains, so these must
		// not be among them.
		expect(await redis.zcard(`${QUEUE_KEY_NAMESPACE}:ready`)).toBe(0);
		await queueCampaign(1);
		expect((await reserveNext(1))[0]).toMatch(/^campaign-/);
	});

	it('runs mail queued by an MTA without classes past a retry that is not due', async () => {
		await send('transactional', { messageId: 'deferred' });
		await reserveNext(1);
		const old = { messageId: 'old', ipPool: 'transactional', to: 'bob@example.com' } as EmailJob;
		await queue.add({ groupId: 'transactional:example.com', data: old, orderMs: 3, jobId: 'old' });
		// The worker takes it in the slot the deferred message leaves.
		expect(await defer('deferred', 7_200_000)).toBe('old');
	});
});
