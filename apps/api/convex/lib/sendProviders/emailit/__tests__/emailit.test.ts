import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emailitSendProvider, EMAILIT_SEND_URL } from '..';
import { EmailErrorCode } from '../../types';
import type { SendTransportRecord } from '../../transports';

const transport: SendTransportRecord = Object.freeze({
	id: 'emailit',
	kind: 'emailit',
	instanceKey: null,
	label: 'Emailit',
	requiredEnvVars: ['EMAILIT_API_KEY'],
});

const params = {
	to: 'recipient@example.com',
	from: 'Sender <sender@example.com>',
	subject: 'Subject',
	html: '<p>Hello</p>',
	text: 'Hello',
	replyTo: 'reply@example.com',
	headers: { 'List-Id': 'news.example.com' },
	attachments: [
		{ filename: 'hello.txt', content: Buffer.from('hello'), contentType: 'text/plain' },
	],
};

const originalFetch = global.fetch;

beforeEach(() => vi.stubEnv('EMAILIT_API_KEY', 'emailit-secret'));
afterEach(() => {
	global.fetch = originalFetch;
	vi.unstubAllEnvs();
});

describe('Emailit transport', () => {
	it('preserves message capabilities and disables provider tracking', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValue(new Response(JSON.stringify({ id: 'em_123' }), { status: 200 }));
		global.fetch = fetchMock as unknown as typeof fetch;

		await expect(
			emailitSendProvider.sendEmail(transport, params, { idempotencyKey: 'send_123' })
		).resolves.toEqual({ success: true, id: 'em_123' });

		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(EMAILIT_SEND_URL);
		expect(init.headers).toEqual({
			Authorization: 'Bearer emailit-secret',
			'Content-Type': 'application/json',
			'Idempotency-Key': 'send_123',
		});
		expect(JSON.parse(init.body as string)).toEqual({
			from: params.from,
			to: [params.to],
			subject: params.subject,
			html: params.html,
			text: params.text,
			reply_to: [params.replyTo],
			headers: params.headers,
			attachments: [
				{
					filename: 'hello.txt',
					content: 'aGVsbG8=',
					content_type: 'text/plain',
					encoding: 'base64',
				},
			],
			tracking: { loads: false, clicks: false },
		});
	});

	it('writes internationalized domains in punycode', async () => {
		const fetchMock = vi.fn().mockResolvedValue(Response.json({ id: 'em_123' }));
		global.fetch = fetchMock as unknown as typeof fetch;
		await emailitSendProvider.sendEmail(transport, {
			...params,
			from: 'Jörg <a@bücher.example>',
			to: 'info@müller.example',
			replyTo: 'b@bücher.example',
		});
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(JSON.parse(init.body as string)).toMatchObject({
			from: 'Jörg <a@xn--bcher-kva.example>',
			to: ['info@xn--mller-kva.example'],
			reply_to: ['b@xn--bcher-kva.example'],
		});
	});

	it('quotes a display name that would otherwise read as two addresses', async () => {
		const fetchMock = vi.fn().mockResolvedValue(Response.json({ id: 'em_123' }));
		global.fetch = fetchMock as unknown as typeof fetch;
		await emailitSendProvider.sendEmail(transport, {
			...params,
			from: 'Müller, Jörg <sender@example.com>',
			to: 'Doe, Jane <jane@example.com>',
			replyTo: 'The "Acme" Team <reply@example.com>',
		});
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(JSON.parse(init.body as string)).toMatchObject({
			from: '"Müller, Jörg" <sender@example.com>',
			to: ['"Doe, Jane" <jane@example.com>'],
			reply_to: ['"The \\"Acme\\" Team" <reply@example.com>'],
		});
	});

	it('rejects an untrackable success', async () => {
		global.fetch = vi
			.fn()
			.mockResolvedValue(new Response(JSON.stringify({ id: '' }), { status: 200 })) as typeof fetch;
		const result = await emailitSendProvider.sendEmail(transport, params);
		expect(result).toMatchObject({ success: false, errorCode: EmailErrorCode.AMBIGUOUS_TIMEOUT });
	});

	it('classifies status, honors Retry-After, and never leaks the API key', async () => {
		global.fetch = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ message: 'slow emailit-secret down' }), {
				status: 429,
				headers: { 'Retry-After': '3' },
			})
		) as typeof fetch;
		const result = await emailitSendProvider.sendEmail(transport, params);
		expect(result).toMatchObject({
			success: false,
			errorCode: EmailErrorCode.RATE_LIMIT,
			retryAfterMs: 3_000,
		});
		expect(JSON.stringify(result)).not.toContain('emailit-secret');
	});

	it('fails before the network when the instance credential is absent', async () => {
		vi.stubEnv('EMAILIT_API_KEY', '');
		const fetchMock = vi.fn();
		global.fetch = fetchMock as unknown as typeof fetch;
		const result = await emailitSendProvider.sendEmail(transport, params);
		expect(result).toMatchObject({ success: false, errorCode: EmailErrorCode.AUTH_FAILED });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('keeps a timed-out idempotent request retryable', () => {
		expect(emailitSendProvider.categorizeError('Emailit API call timed out')).toBe(
			EmailErrorCode.SERVER_ERROR
		);
		expect(emailitSendProvider.categorizeError('Domain example.com is not verified', 422)).toBe(
			EmailErrorCode.INVALID_SENDER
		);
	});
});
