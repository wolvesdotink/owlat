/**
 * A finished Postbox message is uploaded once and claimed by each recipient's
 * post. The claims are what keeps a stored message from leaving under another
 * mailbox's name or for a recipient it was not stored for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import RedisMock from 'ioredis-mock';
import type { Queue } from 'groupmq';
import type Redis from 'ioredis';
import { MAX_SEND_CONTENT_BYTES, type MtaSendContentAccepted } from '@owlat/mta-protocol';
import {
	POSTBOX_CONTENT_SEND_REQUEST_BYTES,
	SEND_CONTENT_ACCEPTED_BYTES,
	SEND_CONTENT_REQUEST_BYTES,
} from '@owlat/mta-protocol/wireFixtures';
import type { AuthEnv } from '../../__tests__/helpers/honoAuth.js';
import type { EmailJob } from '../../types.js';
import { CONTENT_STORE_LIMITS, putContent, UPLOAD_HOLD_MS } from '../../queue/contentStore.js';
import { createSendHandler } from '../send.js';
import { createSendContentHandler } from '../sendContent.js';

vi.mock('../../scaling/degradation.js', () => ({
	checkSystemHealth: vi.fn(async () => ({ redisHealthy: true, allIpsBlocked: false })),
}));

let redis: Redis;
let add: ReturnType<typeof vi.fn>;
let app: Hono<AuthEnv>;
let isMasterKey: boolean;

afterEach(() => vi.useRealTimers());

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	redis = new RedisMock() as unknown as Redis;
	await redis.flushall();
	add = vi.fn(async () => ({ id: 'job-1' }));
	isMasterKey = true;
	const queue = {
		add,
		getJob: vi.fn(async () => null),
		getWaitingCount: async () => 0,
	} as unknown as Queue<EmailJob>;
	app = new Hono<AuthEnv>();
	app.use('/send/*', async (c, next) => {
		c.set('auth', { isMasterKey });
		await next();
	});
	app.post('/send/content', createSendContentHandler(queue, redis));
	app.post('/send/postbox', createSendHandler(queue, redis, 'postbox'));
	app.post('/send/system', createSendHandler(queue, redis, 'system'));
});

const post = (path: string, body: string) =>
	app.request(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body,
	});
const upload = (message: string | Buffer, messageIds = ['pb-fixture-3']) =>
	post(
		'/send/content',
		JSON.stringify({ messageIds, mimeBase64: Buffer.from(message).toString('base64') })
	);
const uploaded = async (message: string, messageIds?: string[]) =>
	((await (await upload(message, messageIds)).json()) as MtaSendContentAccepted).contentId;
const send = (overrides: Record<string, unknown> = {}, path = '/send/postbox') =>
	post(path, JSON.stringify({ ...JSON.parse(POSTBOX_CONTENT_SEND_REQUEST_BYTES), ...overrides }));

const FROM = 'From: Owlat <postbox@mail.example.org>\r\n';

describe('POST /send/content', () => {
	it('stores the frozen bytes and queues a post that names them', async () => {
		const answer = await post('/send/content', SEND_CONTENT_REQUEST_BYTES);
		expect(answer.status).toBe(200);
		expect(await answer.text()).toBe(SEND_CONTENT_ACCEPTED_BYTES);

		expect((await send()).status).toBe(200);
		const { contentId } = JSON.parse(SEND_CONTENT_ACCEPTED_BYTES) as MtaSendContentAccepted;
		expect(add.mock.calls[0]![0].data).toMatchObject({ contentId, html: '<p>hi</p>' });
	});

	it('is for the master credential only', async () => {
		isMasterKey = false;
		expect((await upload(`${FROM}\r\nhi`)).status).toBe(403);
	});

	it.each([
		['names a Bcc recipient', `${FROM}Bcc: secret@example.com\r\n\r\nhi`],
		['names a resent Bcc recipient', `${FROM}Resent-Bcc: secret@example.com\r\n\r\nhi`],
		['has two From fields', `${FROM}From: other@example.com\r\n\r\nhi`],
		['has two From mailboxes', 'From: a@example.com, b@example.com\r\n\r\nhi'],
		['has no From', 'Subject: x\r\n\r\nhi'],
		['has no end of its header', FROM],
	])('refuses a message that %s', async (_label, message) => {
		expect((await upload(message)).status).toBe(400);
		expect(await redis.keys('mta:{content}:*')).toEqual([]);
	});

	it('refuses a message over the size limit', async () => {
		const message = Buffer.concat([
			Buffer.from(`${FROM}\r\n`),
			Buffer.alloc(MAX_SEND_CONTENT_BYTES, 'a'),
		]);
		const answer = await upload(message);
		expect(answer.status).toBe(413);
		expect(await answer.json()).toEqual({
			error: 'The message is too large: the limit is 25 MiB',
		});
	});

	it('asks to try again while the store is full', async () => {
		await putContent(
			redis,
			Buffer.alloc(CONTENT_STORE_LIMITS.personal),
			['other'],
			UPLOAD_HOLD_MS,
			'personal'
		);
		expect((await upload(`${FROM}\r\nhi`)).status).toBe(503);
	});
});

describe('POST /send/postbox with a contentId', () => {
	it('refuses content whose From is not the authorized address', async () => {
		const contentId = await uploaded('From: ceo@mail.example.org\r\n\r\nhi');
		expect((await send({ contentId })).status).toBe(403);
		expect(add).not.toHaveBeenCalled();
	});

	it('matches an internationalized From domain in either form', async () => {
		const contentId = await uploaded('From: a@xn--bcher-kva.example\r\n\r\nhi');
		const from = 'a@bücher.example';
		expect((await send({ contentId, from, allowedFromAddresses: [from] })).status).toBe(200);
	});

	it('takes a mailbox with a non-ASCII local part', async () => {
		const from = 'jörg@example.com';
		const contentId = await uploaded(`From: ${from}\r\n\r\nhi`);
		expect((await send({ contentId, from, allowedFromAddresses: [from] })).status).toBe(200);
	});

	it.each([
		['cannot be queued', {}, 500],
		['is refused for another reason', { ipPool: 'nope' }, 400],
	])('does not hold content for a post that %s', async (_label, overrides, status) => {
		vi.setSystemTime(1_800_000_000_000);
		const contentId = await uploaded(`${FROM}\r\nhi`);
		add.mockRejectedValue(new Error('queue down'));
		expect((await send({ contentId, ...overrides })).status).toBe(status);
		const deadline = Number((await redis.zscore('mta:{content}:index', contentId)) ?? 0);
		expect(deadline).toBeLessThanOrEqual(Date.now() + UPLOAD_HOLD_MS);
	});

	it('refuses content stored for another message, or none at all', async () => {
		const contentId = await uploaded(`${FROM}\r\nhi`, ['pb-other']);
		expect((await send({ contentId })).status).toBe(409);
		// Redis answers a range of a missing key with nothing; the mock throws.
		vi.spyOn(redis, 'getrangeBuffer').mockResolvedValueOnce(Buffer.alloc(0));
		expect((await send({ contentId: 'f'.repeat(64) })).status).toBe(409);
		expect((await send({ contentId: 'nope' })).status).toBe(400);
		expect(add).not.toHaveBeenCalled();
	});

	it('answers a repeated post as accepted after its content was delivered', async () => {
		const contentId = await uploaded(`${FROM}\r\nhi`);
		expect((await send({ contentId })).status).toBe(200);
		await redis.del(...(await redis.keys('mta:{content}:*')));

		const repeat = await send({ contentId });
		expect(await repeat.json()).toMatchObject({ success: true, deduplicated: true });
		expect(add).toHaveBeenCalledTimes(1);
	});

	it('is refused on the other intakes', async () => {
		const contentId = await uploaded(`${FROM}\r\nhi`);
		const answer = await send({ contentId, organizationId: 'system' }, '/send/system');
		expect(answer.status).toBe(400);
	});
});
