import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Redis from 'ioredis-mock';
import type RealRedis from 'ioredis';

vi.mock('../../monitoring/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { claimMailboxAllowance } from '../mailboxAllowance.js';

const config = { convexSiteUrl: 'https://api.example.com', webhookSecret: 'secret' };
const fetchMock = vi.fn<typeof fetch>();
let redis: RealRedis;

beforeEach(async () => {
	redis = new Redis() as unknown as RealRedis;
	await redis.flushall();
	fetchMock.mockReset();
	vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
	vi.unstubAllGlobals();
});

const answer = (body: unknown, status = 200) =>
	fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));

const claim = (recipients: string[], fingerprint = 'f1') =>
	claimMailboxAllowance({ redis, config }, 'mb1', fingerprint, recipients);

/** The recipient counts the backend was asked for, in order. */
const asked = () =>
	fetchMock.mock.calls.map(
		([, init]) => (JSON.parse(String(init?.body)) as { recipientCount: number }).recipientCount
	);

describe('claimMailboxAllowance', () => {
	it('asks the backend with a signed request for the mailbox and its recipients', async () => {
		answer({ allowed: true });
		expect(await claim(['a@example.com', 'b@example.com'])).toBeNull();
		const [url, init] = fetchMock.mock.calls[0]!;
		expect(url).toBe('https://api.example.com/webhooks/mta-mailbox-allowance');
		expect(JSON.parse(String(init?.body))).toEqual({ mailboxId: 'mb1', recipientCount: 2 });
		expect(new Headers(init?.headers).get('x-mta-signature')).toMatch(/^[0-9a-f]{64}$/);
	});

	it('does not count the recipients of a retried submission again', async () => {
		answer({ allowed: true });
		await claim(['a@example.com', 'b@example.com']);
		expect(await claim(['b@example.com', 'a@example.com'])).toBeNull();
		answer({ allowed: true });
		await claim(['a@example.com', 'c@example.com']);
		answer({ allowed: true });
		await claim(['a@example.com'], 'f2');
		expect(asked()).toEqual([2, 1, 1]);
	});

	it('forgets the counted recipients again, also when the key expired meanwhile', async () => {
		answer({ allowed: true });
		await claim(['a@example.com']);
		const [key] = await redis.keys('mta:mailbox-allowance:*');
		fetchMock.mockImplementationOnce(async () => {
			await redis.del(key!);
			return new Response(JSON.stringify({ allowed: true }));
		});
		await claim(['b@example.com']);
		expect(await redis.pttl(key!)).toBeGreaterThan(0);
	});

	it.each([
		['hour', 500, 40 * 60_000 - 1, 'an hour. Try again in 40 minutes'],
		['hour', 500, 1_000, 'an hour. Try again in 1 minute'],
		['day', 2000, 14.5 * 60 * 60_000, 'a day. Try again in 15 hours'],
	] as const)(
		'refuses for now when the %s is used up (%i, %i ms)',
		async (window, limit, retryAfterMs, ending) => {
			answer({ allowed: false, window, limit, retryAfterMs });
			expect(await claim(['a@example.com'])).toEqual({
				code: 451,
				enhanced: '4.7.1',
				text: `This mailbox has reached its sending limit of ${limit} recipients ${ending}`,
			});
			// Nothing was counted, so the retry asks again.
			answer({ allowed: true });
			expect(await claim(['a@example.com'])).toBeNull();
			expect(asked()).toEqual([1, 1]);
		}
	);

	it('refuses for good a message with more recipients than the limit', async () => {
		answer({ allowed: false, window: 'hour', limit: 1, retryAfterMs: null });
		expect(await claim(['a@example.com', 'b@example.com'])).toMatchObject({
			code: 554,
			enhanced: '5.5.3',
		});
	});

	it('asks the client to try later when the backend does not answer properly', async () => {
		const later = expect.objectContaining({ code: 451, enhanced: '4.3.0' });
		fetchMock.mockRejectedValueOnce(new Error('offline'));
		expect(await claim(['a@example.com'])).toEqual(later);
		answer({}, 500);
		expect(await claim(['a@example.com'])).toEqual(later);
		answer({ allowed: 'yes' });
		expect(await claim(['a@example.com'])).toEqual(later);
	});

	it('accepts without a limit when the backend is older than the route', async () => {
		fetchMock.mockResolvedValueOnce(new Response('No matching routes found', { status: 404 }));
		expect(await claim(['a@example.com'])).toBeNull();
	});
});
