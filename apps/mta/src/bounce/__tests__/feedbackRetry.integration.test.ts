import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Redis from 'ioredis-mock';
import type * as ConvexNotifierModule from '../../webhooks/convexNotifier.js';

const mocks = vi.hoisted(() => ({
	queueConvexWebhook: vi.fn(),
}));

vi.mock('../../webhooks/convexNotifier.js', async (importOriginal) => ({
	...(await importOriginal<typeof ConvexNotifierModule>()),
	queueConvexWebhook: mocks.queueConvexWebhook,
}));
vi.mock('../../monitoring/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import type RealRedis from 'ioredis';
import type { MtaConfig } from '../../config.js';
import type { EmailJob } from '../../types.js';
import { buildOnData } from '../server.js';
import { recordFeedbackProvenance } from '../feedbackProvenance.js';
import { buildVerpAddress } from '../verp.js';
import {
	buildUnsubscribeAddress,
	buildVerpAddress as buildLongVerpAddress,
	VERP_WINDOW_MS,
} from '@owlat/shared/verp';
import { unattributedBouncesTotal, unsubscribeMailTotal } from '../../monitoring/collector.js';

const VERP_KEY = 'feedback-retry-verp-key-012345678901';
const MESSAGE_ID = 'feedback-retry-message';
const RECIPIENT = 'complainer@example.net';
/** How long a signed return path verifies: the day it was made and six more. */
const VERP_ACCEPTED_MS = 7 * VERP_WINDOW_MS;

function config(): MtaConfig {
	return {
		returnPathDomain: 'owlat.test',
		inboundDkimEnabled: false,
		inboundDmarcEnabled: false,
		inboundArcEnabled: false,
	} as MtaConfig;
}

function session(rcptTo: string) {
	return {
		rcptTo: [{ address: rcptTo }],
		mailFrom: { address: '' },
		transaction: {},
	} as never;
}

function arfMessage(originalMailFrom: string): Buffer {
	return Buffer.from(
		[
			'From: feedbackloop@isp.example',
			'To: fbl@owlat.test',
			'Subject: Spam Feedback Report',
			'MIME-Version: 1.0',
			'Content-Type: multipart/report; report-type=feedback-report; boundary="arf"',
			'',
			'--arf',
			'Content-Type: text/plain',
			'',
			'An abuse complaint.',
			'--arf',
			'Content-Type: message/feedback-report',
			'',
			'Feedback-Type: abuse',
			'User-Agent: Example Feedback Loop/1.0',
			`Original-Mail-From: ${originalMailFrom}`,
			`Original-Rcpt-To: ${RECIPIENT}`,
			'--arf--',
			'',
		].join('\r\n')
	);
}

describe('feedback durability through the real bounce pipeline', () => {
	let redis: InstanceType<typeof Redis>;

	beforeEach(async () => {
		process.env['BOUNCE_VERP_KEY'] = VERP_KEY;
		redis = new Redis();
		await redis.flushall();
		vi.clearAllMocks();
	});

	afterEach(async () => {
		delete process.env['BOUNCE_VERP_KEY'];
		await redis.quit();
	});

	it('retries the same complaint after a 451 and deduplicates only after outbox persistence', async () => {
		await recordFeedbackProvenance(redis, {
			messageId: MESSAGE_ID,
			to: RECIPIENT,
			organizationId: 'org-feedback',
			deliveryDomain: 'production',
			headers: {},
		} as EmailJob);
		mocks.queueConvexWebhook
			.mockRejectedValueOnce(new Error('outbox unavailable'))
			.mockResolvedValueOnce('outbox-feedback');
		const handler = buildOnData(config(), redis as unknown as RealRedis, {} as never);
		const signedReturnPath = buildVerpAddress(MESSAGE_ID, 'bounces.owlat.test', VERP_KEY);
		const message = arfMessage(signedReturnPath);
		const smtpSession = session(signedReturnPath);

		expect(await handler(message, smtpSession)).toMatchObject({ code: 451, enhanced: '4.3.0' });
		const [ownedKey] = await redis.keys('mta:fbl:dedup:owned-v2:*');
		expect(await redis.hget(ownedKey!, 'status')).toBe('retryable');
		expect(await handler(message, smtpSession)).toBeUndefined();
		expect(await redis.hget(ownedKey!, 'status')).toBe('completed');
		expect(await handler(message, smtpSession)).toBeUndefined();
		expect(mocks.queueConvexWebhook).toHaveBeenCalledTimes(2);
	});

	it('returns 451 for signed attribution when provenance Redis is unavailable', async () => {
		const signedReturnPath = buildVerpAddress(MESSAGE_ID, 'bounces.owlat.test', VERP_KEY);
		const redisWithFailedProvenance = new Proxy(redis, {
			get(target, property, receiver) {
				if (property === 'get') {
					return async (key: string) => {
						if (key.startsWith('mta:{feedback}:message:')) throw new Error('Redis unavailable');
						return target.get(key);
					};
				}
				const value = Reflect.get(target, property, receiver) as unknown;
				return typeof value === 'function' ? value.bind(target) : value;
			},
		}) as unknown as RealRedis;
		const handler = buildOnData(config(), redisWithFailedProvenance, {} as never);

		expect(await handler(arfMessage(signedReturnPath), session(signedReturnPath))).toMatchObject({
			code: 451,
			enhanced: '4.3.0',
		});
		const [ownedKey] = await redis.keys('mta:fbl:dedup:owned-v2:*');
		expect(await redis.hget(ownedKey!, 'status')).toBe('retryable');
		expect(mocks.queueConvexWebhook).not.toHaveBeenCalled();
	});

	it('ACKs malformed and unattributed feedback during the same provenance get outage', async () => {
		const redisWithFailedReads = new Proxy(redis, {
			get(target, property, receiver) {
				if (property === 'get') return async () => Promise.reject(new Error('Redis unavailable'));
				const value = Reflect.get(target, property, receiver) as unknown;
				return typeof value === 'function' ? value.bind(target) : value;
			},
		}) as unknown as RealRedis;
		const handler = buildOnData(config(), redisWithFailedReads, {} as never);
		const malformed = Buffer.from(
			'From: attacker@example.test\r\nSubject: invalid\r\n\r\nnot a DSN'
		);
		const forgedUnsignedReturnPath = `bounce+${Buffer.from('forged-message').toString('base64url')}@bounces.owlat.test`;

		expect(await handler(malformed, session('bounce+invalid@bounces.owlat.test'))).toBeUndefined();
		expect(
			await handler(arfMessage(forgedUnsignedReturnPath), session(forgedUnsignedReturnPath))
		).toBeUndefined();
		expect(mocks.queueConvexWebhook).not.toHaveBeenCalled();
	});
});

describe('a late report about a message that is not a governed send', () => {
	const DOCUMENT_ID = 'k17abcdefghjkmnpqrstvwxyz0123456';
	const FORWARD_ID = `pb-fwd-${DOCUMENT_ID}-t0123456789abcdef`;
	const HASH = '0123456789abcdef'.repeat(4);
	/** The composer's Message-ID, which the API signs for a send through a relay. */
	const RELAY_ID = '<0b8f7c1e-2222-4333-8444-555566667777@example.com>';
	const DOMAIN = 'bounces.owlat.test';
	let redis: InstanceType<typeof Redis>;

	function bounceMessage(action = 'failed', status = '5.1.1'): Buffer {
		return Buffer.from(
			[
				'From: MAILER-DAEMON@mx.example.net',
				'Subject: Delivery Status Notification (Failure)',
				'MIME-Version: 1.0',
				'Content-Type: multipart/report; report-type=delivery-status; boundary="dsn"',
				'',
				'--dsn',
				'Content-Type: message/delivery-status',
				'',
				'Reporting-MTA: dns; mx.example.net',
				'',
				`Final-Recipient: rfc822; ${RECIPIENT}`,
				`Action: ${action}`,
				`Status: ${status}`,
				'--dsn--',
				'',
			].join('\r\n')
		);
	}

	/** One of our messages, forwarded as an attachment to a complaint mailbox. */
	function forwardedOriginal(returnPath: string): Buffer {
		return Buffer.from(
			[
				`From: ${RECIPIENT}`,
				'Subject: Fwd: spam',
				'MIME-Version: 1.0',
				'Content-Type: multipart/mixed; boundary="fwd"',
				'',
				'--fwd',
				'Content-Type: message/rfc822',
				'',
				`Return-Path: <${returnPath}>`,
				'Subject: Hello',
				'',
				'Hello',
				'--fwd--',
				'',
			].join('\r\n')
		);
	}

	/** What the worker stores before it hands the message to the receiving server. */
	const beforeSmtp = (messageId: string, deliveryDomain?: 'production') =>
		recordFeedbackProvenance(
			redis as unknown as RealRedis,
			{
				messageId,
				to: RECIPIENT,
				organizationId: 'org-feedback',
				...(deliveryDomain ? { deliveryDomain } : {}),
				headers: {},
			} as EmailJob
		);

	const receive = (report: Buffer, rcptTo: string, client: unknown = redis) =>
		buildOnData(config(), client as RealRedis, {} as never)(report, session(rcptTo));

	const events = () => mocks.queueConvexWebhook.mock.calls.map(([event]) => event as unknown);

	beforeEach(async () => {
		process.env['BOUNCE_VERP_KEY'] = VERP_KEY;
		redis = new Redis();
		await redis.flushall();
		vi.clearAllMocks();
		mocks.queueConvexWebhook.mockResolvedValue('outbox-late');
	});

	afterEach(async () => {
		delete process.env['BOUNCE_VERP_KEY'];
		await redis.quit();
	});

	it('reports the bounce of a forward under the full id it was posted with', async () => {
		await beforeSmtp(FORWARD_ID);
		const returnPath = buildVerpAddress(FORWARD_ID, DOMAIN, VERP_KEY);
		expect(returnPath.split('@')[0]!.length).toBeLessThanOrEqual(64);

		expect(await receive(bounceMessage(), returnPath)).toBeUndefined();

		expect(events()).toEqual([
			{
				event: 'bounced',
				messageId: FORWARD_ID,
				bounceType: 'hard',
				message: '5.1.1',
				timestamp: expect.any(Number),
			},
		]);
	});

	it.each([
		['5.1.1', { bounceType: 'hard' }],
		// The server gave up, but the address can work again: it must not be suppressed.
		['4.4.7', { bounceType: 'soft' }],
		['5.2.2', { bounceType: 'soft' }],
		// Our identity was refused, not the address.
		['5.7.26', { bounceType: 'hard', bounceCause: 'sender' }],
	])('says what a final %s means for the address', async (status, expected) => {
		const returnPath = buildLongVerpAddress(RELAY_ID, DOMAIN, VERP_KEY, Date.now());
		await receive(bounceMessage('failed', status), returnPath);

		expect(events()).toEqual([
			{
				event: 'bounced',
				messageId: RELAY_ID,
				...expected,
				message: status,
				timestamp: expect.any(Number),
			},
		]);
	});

	it('takes the status of the recipient that failed', async () => {
		await beforeSmtp(FORWARD_ID);
		const others = [
			`Final-Recipient: rfc822; first@example.net\r\nAction: relayed\r\nStatus: 2.0.0`,
			`Final-Recipient: rfc822; second@example.net\r\nAction: delayed\r\nStatus: 4.4.1`,
		];
		const report = bounceMessage()
			.toString()
			.replace('Final-Recipient:', `${others.join('\r\n\r\n')}\r\n\r\nFinal-Recipient:`);
		await receive(Buffer.from(report), buildVerpAddress(FORWARD_ID, DOMAIN, VERP_KEY));

		expect(events()).toEqual([expect.objectContaining({ bounceType: 'hard', message: '5.1.1' })]);
	});

	it('takes the status of the part that says the delivery failed', async () => {
		await beforeSmtp(FORWARD_ID);
		const report = bounceMessage('delayed', '4.4.1')
			.toString()
			.replace(
				'--dsn--',
				[
					'--dsn',
					'Content-Type: message/delivery-status',
					'',
					'Final-Recipient: rfc822; second@example.net',
					'Action: failed',
					'Status: 5.1.1',
					'--dsn--',
				].join('\r\n')
			);
		await receive(Buffer.from(report), buildVerpAddress(FORWARD_ID, DOMAIN, VERP_KEY));

		expect(events()).toEqual([expect.objectContaining({ bounceType: 'hard', message: '5.1.1' })]);
	});

	it('judges the recipient that failed, not the words or recipients around it', async () => {
		const returnPath = buildLongVerpAddress(RELAY_ID, DOMAIN, VERP_KEY, Date.now());
		const report = bounceMessage('failed', '4.4.7')
			.toString()
			.replace('(Failure)', 'about your spam complaint')
			.replace(
				'Final-Recipient:',
				'Final-Recipient: rfc822; first@example.net\r\nAction: relayed\r\nStatus: 5.1.1\r\n\r\nFinal-Recipient:'
			);
		await receive(Buffer.from(report), returnPath);

		expect(events()).toEqual([
			expect.objectContaining({ event: 'bounced', bounceType: 'soft', message: '4.4.7' }),
		]);
	});

	it('blames the sender for a refusal that mentions a spam complaint', async () => {
		const returnPath = buildLongVerpAddress(RELAY_ID, DOMAIN, VERP_KEY, Date.now());
		const report = bounceMessage('failed', '5.7.1')
			.toString()
			.replace(
				'Status: 5.7.1',
				'Status: 5.7.1\r\nDiagnostic-Code: smtp; 550 5.7.1 Blocked after a spam complaint'
			);
		await receive(Buffer.from(report), returnPath);

		expect(events()).toEqual([
			expect.objectContaining({ event: 'bounced', bounceCause: 'sender', message: '5.7.1' }),
		]);
	});

	it('reports one failure when its reports arrive together', async () => {
		const returnPath = buildLongVerpAddress(RELAY_ID, DOMAIN, VERP_KEY, Date.now());
		const reports = [bounceMessage(), bounceMessage('failed', '4.4.7')];
		const answers = await Promise.all(reports.map((report) => receive(report, returnPath)));

		expect(events()).toHaveLength(1);
		// The other server is asked to try again, and its report is dropped then.
		expect(answers.filter((answer) => answer !== undefined)).toEqual([
			expect.objectContaining({ code: 451 }),
		]);
		for (const report of reports) expect(await receive(report, returnPath)).toBeUndefined();
		expect(events()).toHaveLength(1);
	});

	it('leaves a governed send with such an id to its delivery record', async () => {
		await beforeSmtp(FORWARD_ID, 'production');
		const returnPath = buildVerpAddress(FORWARD_ID, DOMAIN, VERP_KEY);
		await receive(bounceMessage(), returnPath);

		expect(events()).toEqual([
			expect.objectContaining({
				messageId: FORWARD_ID,
				deliveryDomain: 'production',
				organizationId: 'org-feedback',
			}),
		]);
	});

	it('reports a forward once, after it failed for good', async () => {
		await beforeSmtp(FORWARD_ID);
		const returnPath = buildVerpAddress(FORWARD_ID, DOMAIN, VERP_KEY);
		const outOfOffice = Buffer.from(
			`From: ${RECIPIENT}\r\nSubject: Out of office\r\nAuto-Submitted: auto-replied\r\n\r\nBack on 5.5.26.\r\n`
		);

		for (const report of [bounceMessage('delayed', '4.4.1'), outOfOffice]) {
			expect(await receive(report, returnPath)).toBeUndefined();
		}
		expect(events()).toEqual([]);

		mocks.queueConvexWebhook.mockRejectedValueOnce(new Error('outbox unavailable'));
		expect(await receive(bounceMessage(), returnPath)).toMatchObject({ code: 451 });
		expect(await receive(bounceMessage(), returnPath)).toBeUndefined();
		expect(await receive(bounceMessage(), returnPath)).toBeUndefined();
		expect(await receive(bounceMessage('failed', '5.7.1'), returnPath)).toBeUndefined();
		// The refused try and the one that was kept.
		expect(events()).toHaveLength(2);
	});

	it('reports the bounce of a forward that left with the long form', async () => {
		const returnPath = buildLongVerpAddress(FORWARD_ID, DOMAIN, VERP_KEY, Date.now());

		expect(await receive(bounceMessage(), returnPath)).toBeUndefined();

		expect(events()).toEqual([
			expect.objectContaining({ event: 'bounced', messageId: FORWARD_ID }),
		]);
	});

	it.each([
		['a bounce', 'bounced', bounceMessage, undefined],
		['a complaint', 'complained', arfMessage, 'fbl@owlat.test'],
		['a forward to abuse@', 'complained', forwardedOriginal, 'abuse@owlat.test'],
	] as const)('finds the send behind a digest for %s', async (_kind, event, report, rcptTo) => {
		const messageId = `probe_${HASH}`;
		await beforeSmtp(messageId, 'production');
		const returnPath = buildVerpAddress(messageId, DOMAIN, VERP_KEY);

		await receive(report(returnPath as never), rcptTo ?? returnPath);

		expect(events()).toEqual([expect.objectContaining({ event, messageId })]);
	});

	it('gives an id that looks like a digest a digest of its own', async () => {
		const messageId = 'digest-0123456789abcdefghijkl';
		await beforeSmtp(messageId, 'production');
		await receive(bounceMessage(), buildVerpAddress(messageId, DOMAIN, VERP_KEY));

		expect(events()).toEqual([expect.objectContaining({ event: 'bounced', messageId })]);
	});

	it.each([
		['personal mail', `pb-${DOCUMENT_ID}-0`],
		['a vacation reply', `pb-vac-${DOCUMENT_ID}-r`],
		['a submission with a credential', `smtp-${HASH}`],
	])('reports the bounce of %s once, and no complaint', async (_kind, messageId) => {
		await beforeSmtp(messageId);
		const returnPath = buildVerpAddress(messageId, DOMAIN, VERP_KEY);

		expect(await receive(bounceMessage('delayed', '4.4.1'), returnPath)).toBeUndefined();
		expect(await receive(arfMessage(returnPath), 'fbl@owlat.test')).toBeUndefined();
		expect(events()).toEqual([]);

		expect(await receive(bounceMessage(), returnPath)).toBeUndefined();
		expect(await receive(bounceMessage(), returnPath)).toBeUndefined();
		expect(events()).toEqual([
			{
				event: 'bounced',
				messageId,
				bounceType: 'hard',
				message: '5.1.1',
				timestamp: expect.any(Number),
			},
		]);
	});

	it('names the recipient of mail from a mail app, whom only the MTA knows', async () => {
		const messageId = `pb-smtp-${DOCUMENT_ID}-${HASH}`;
		await beforeSmtp(messageId);
		const report = bounceMessage().toString().replaceAll(RECIPIENT, 'someone-else@example.org');
		await receive(Buffer.from(report), buildVerpAddress(messageId, DOMAIN, VERP_KEY));

		expect(events()).toEqual([expect.objectContaining({ messageId, recipient: RECIPIENT })]);
	});

	it.each([
		['a send', RELAY_ID],
		['a return-path probe', 'rp-probe.0b8f7c1e-2222-4333-8444-555566667777'],
	])('reports the bounce of %s that left through a relay', async (_kind, messageId) => {
		// The API signed the address, so nothing about the message is stored here.
		const returnPath = buildLongVerpAddress(messageId, DOMAIN, VERP_KEY, Date.now());
		const forged = returnPath.replace(/.{14}@/, 'AAAAAAAAAAAAAA@');

		expect(await receive(bounceMessage(), forged)).toBeUndefined();
		expect(events()).toEqual([]);

		expect(await receive(bounceMessage(), returnPath)).toBeUndefined();
		expect(events()).toEqual([expect.objectContaining({ event: 'bounced', messageId })]);
	});

	it('counts the bounce as unattributed when nothing is stored for the digest', async () => {
		const counted = async () => (await unattributedBouncesTotal.get()).values[0]?.value ?? 0;
		const before = await counted();
		// The complainer is known from another send, which must not count for this one.
		await beforeSmtp(`send_${DOCUMENT_ID}`, 'production');
		const returnPath = buildVerpAddress(FORWARD_ID, DOMAIN, VERP_KEY);

		expect(await receive(bounceMessage(), returnPath)).toBeUndefined();
		expect(await receive(arfMessage(returnPath), 'fbl@owlat.test')).toBeUndefined();

		expect(events()).toEqual([]);
		expect(await counted()).toBe(before + 1);
	});

	it('asks for a retry while the id behind the digest cannot be read', async () => {
		const messageId = `probe_${HASH}`;
		await beforeSmtp(messageId, 'production');
		const returnPath = buildVerpAddress(messageId, DOMAIN, VERP_KEY);
		const unreadable = new Proxy(redis, {
			get(target, property, receiver) {
				if (property === 'get') return async () => Promise.reject(new Error('Redis unavailable'));
				const value = Reflect.get(target, property, receiver) as unknown;
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});

		expect(await receive(bounceMessage(), returnPath, unreadable)).toMatchObject({ code: 451 });
		expect(await receive(arfMessage(returnPath), 'fbl@owlat.test', unreadable)).toMatchObject({
			code: 451,
		});
		expect(events()).toEqual([]);

		// The same reports go through once Redis answers again, the complaint once.
		expect(await receive(bounceMessage(), returnPath)).toBeUndefined();
		expect(await receive(arfMessage(returnPath), 'fbl@owlat.test')).toBeUndefined();
		expect(await receive(arfMessage(returnPath), 'fbl@owlat.test')).toBeUndefined();
		expect(events()).toEqual([
			expect.objectContaining({ event: 'bounced', messageId }),
			expect.objectContaining({ event: 'complained', messageId }),
		]);
	});

	it('keeps the id behind the digest longer than the address verifies', async () => {
		await beforeSmtp(FORWARD_ID);
		const [key] = await redis.keys('mta:{feedback}:verp:*');
		expect(await redis.ttl(key!)).toBeGreaterThan((VERP_ACCEPTED_MS + VERP_WINDOW_MS) / 1000);
	});

	it('stores nothing extra for an id the address holds itself', async () => {
		await beforeSmtp(`pb-${DOCUMENT_ID}-0`);
		expect(await redis.keys('*')).toEqual([]);
	});
});

describe('a mailed unsubscribe through the real bounce listener', () => {
	let redis: InstanceType<typeof Redis>;
	const now = Date.now();
	// A governed send's message id, the only shape that gets an unsubscribe address.
	const SEND_MESSAGE_ID = 'send_k17abcdefghjkmnpqrstvwxyz0123456';

	function unsubscribeMail(): Buffer {
		return Buffer.from(
			'From: reader@example.net\r\nTo: unsubscribe@owlat.test\r\nSubject: unsubscribe\r\n\r\nPlease remove me.\r\n'
		);
	}

	async function outcomeCount(outcome: string): Promise<number> {
		const metric = await unsubscribeMailTotal.get();
		return metric.values.find((value) => value.labels['outcome'] === outcome)?.value ?? 0;
	}

	beforeEach(async () => {
		process.env['BOUNCE_VERP_KEY'] = VERP_KEY;
		redis = new Redis();
		await redis.flushall();
		vi.clearAllMocks();
		mocks.queueConvexWebhook.mockResolvedValue('outbox-unsubscribe');
	});

	afterEach(async () => {
		delete process.env['BOUNCE_VERP_KEY'];
		await redis.quit();
	});

	it('reports a valid address to Convex as one unsubscribe for the message it was minted for', async () => {
		const handler = buildOnData(config(), redis as unknown as RealRedis, {} as never);
		const address = buildUnsubscribeAddress(SEND_MESSAGE_ID, 'bounces.owlat.test', VERP_KEY, now)!;

		expect(await handler(unsubscribeMail(), session(address))).toBeUndefined();
		expect(await handler(unsubscribeMail(), session(address))).toBeUndefined();

		expect(mocks.queueConvexWebhook).toHaveBeenCalledTimes(2);
		const [event, , , idempotencyKey] = mocks.queueConvexWebhook.mock.calls[0]!;
		expect(event).toMatchObject({ event: 'unsubscribed', messageId: SEND_MESSAGE_ID });
		// The outbox slot is keyed by the message, so repeats collapse into one.
		expect(mocks.queueConvexWebhook.mock.calls[1]![3]).toBe(idempotencyKey);
		expect((event as { eventId: string }).eventId).toBe(
			(mocks.queueConvexWebhook.mock.calls[1]![0] as { eventId: string }).eventId
		);
	});

	it('accepts and drops a forged or expired address: no DSN, nothing told to Convex, counted', async () => {
		const handler = buildOnData(config(), redis as unknown as RealRedis, {} as never);
		const valid = buildUnsubscribeAddress(SEND_MESSAGE_ID, 'bounces.owlat.test', VERP_KEY, now)!;
		const forged = valid.replace(/\+[A-Za-z0-9_-]{12}@/, '+AAAAAAAAAAAA@');
		const expired = buildUnsubscribeAddress(
			SEND_MESSAGE_ID,
			'bounces.owlat.test',
			VERP_KEY,
			now - 100 * 24 * 60 * 60 * 1000
		)!;
		const invalidBefore = await outcomeCount('invalid');
		const expiredBefore = await outcomeCount('expired');

		expect(await handler(unsubscribeMail(), session(forged))).toBeUndefined();
		expect(await handler(unsubscribeMail(), session(expired))).toBeUndefined();

		expect(mocks.queueConvexWebhook).not.toHaveBeenCalled();
		expect(await outcomeCount('invalid')).toBe(invalidBefore + 1);
		expect(await outcomeCount('expired')).toBe(expiredBefore + 1);
	});

	it('asks the sender to retry when the outbox cannot take the request', async () => {
		mocks.queueConvexWebhook.mockRejectedValueOnce(new Error('outbox unavailable'));
		const handler = buildOnData(config(), redis as unknown as RealRedis, {} as never);
		const address = buildUnsubscribeAddress(SEND_MESSAGE_ID, 'bounces.owlat.test', VERP_KEY, now)!;

		expect(await handler(unsubscribeMail(), session(address))).toMatchObject({
			code: 451,
			enhanced: '4.3.0',
		});
	});
});
