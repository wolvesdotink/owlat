/**
 * A post-dispatch timeout is AMBIGUOUS, and every adapter reports it the same way.
 *
 * Once a request is on the wire, a lost response may sit on top of a message the
 * provider already accepted and delivered. So may a bare 500 and a 200 nobody can
 * read. The adapters only REPORT that fact as `AMBIGUOUS_TIMEOUT`, and what a
 * request without an answer proves is read in one place (`requestFailureOf`).
 * What it means (retry, or terminal with
 * `acceptanceUnknown`) is decided once, in `sendProviderDispatch`, from the
 * catalog. See `./ambiguousTimeoutPolicy.test.ts` for that half.
 *
 * The load-bearing assertion for Mandrill is the attempt COUNT: exactly one
 * network call, even through the full dispatch loop.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Readable } from 'node:stream';
import { SESClient } from '@aws-sdk/client-ses';
import { mandrillSendProvider, _resetMandrillConfigCacheForTests } from '../mandrill';
import { MANDRILL_SEND_TIMEOUT_MESSAGE } from '../mandrill/errors';
import { emailitSendProvider } from '../emailit';
import { sesSendProvider, _resetSesClientCacheForTests } from '../ses';
import { resendSendProvider, _resetResendClientCacheForTests } from '../resend';
import { sendProviderDispatch } from '../dispatch';
import { fakeDispatchCtx, scriptSesWire } from './dispatchFixtures';
import { requestFailureOf } from '../errors';
import { EmailErrorCode, isRetryableErrorCode, type EmailitExtras } from '../types';
import { resolveSendTransport, _resetSendTransportCacheForTests } from '../transports';

const { resendSendMock } = vi.hoisted(() => ({ resendSendMock: vi.fn() }));
vi.mock('resend', () => ({
	Resend: class {
		emails = { send: resendSendMock };
	},
}));

const originalFetch = global.fetch;

const params = {
	to: 'to@example.com',
	from: 'from@acme.com',
	subject: 'hi',
	html: '<p>hi</p>',
};

beforeEach(() => {
	_resetSendTransportCacheForTests();
	_resetMandrillConfigCacheForTests();
	_resetSesClientCacheForTests();
	_resetResendClientCacheForTests();
	vi.stubEnv('MANDRILL_API_KEY', 'md-test-key');
	vi.stubEnv('EMAILIT_API_KEY', 'emailit-test-key');
	vi.stubEnv('RESEND_API_KEY', 're_test_key');
	vi.stubEnv('AWS_SES_REGION', 'us-east-1');
	vi.stubEnv('AWS_SES_ACCESS_KEY_ID', 'AKIATEST');
	vi.stubEnv('AWS_SES_SECRET_ACCESS_KEY', 'secret');
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	resendSendMock.mockReset();
	global.fetch = originalFetch;
	_resetSendTransportCacheForTests();
	_resetMandrillConfigCacheForTests();
	_resetSesClientCacheForTests();
	_resetResendClientCacheForTests();
});

/** The errors as Node's HTTP client throws them. `fetch` puts the same error into `cause`. */
const nodeError = (message: string, fields: object) => Object.assign(new Error(message), fields);
const refusedConnection = () =>
	nodeError('connect ECONNREFUSED 192.0.2.4:443', { code: 'ECONNREFUSED', syscall: 'connect' });
const brokenConnection = () =>
	nodeError('read ECONNRESET', { code: 'ECONNRESET', syscall: 'read' });
const fetchFailure = (cause: Error) => new TypeError('fetch failed', { cause });

describe('requestFailureOf', () => {
	it.each([
		{ label: 'a refused connection', error: refusedConnection() },
		{
			label: 'an unknown host',
			error: nodeError('getaddrinfo ENOTFOUND', { code: 'ENOTFOUND', syscall: 'getaddrinfo' }),
		},
		{
			label: 'a connect that timed out',
			error: nodeError('connect ETIMEDOUT 192.0.2.4:443', {
				code: 'ETIMEDOUT',
				syscall: 'connect',
			}),
		},
		{
			label: 'every address refused',
			error: Object.assign(new AggregateError([refusedConnection(), refusedConnection()]), {
				code: 'ECONNREFUSED',
			}),
		},
		{
			label: 'a TLS handshake that was cut off',
			error: nodeError(
				'Client network socket disconnected before secure TLS connection was established',
				{ code: 'ECONNRESET' }
			),
		},
	])('$label never reached the provider', ({ error }) => {
		expect(requestFailureOf(error)).toBe('never_connected');
		expect(requestFailureOf(fetchFailure(error))).toBe('never_connected');
	});

	it.each([
		{
			label: 'an untrusted certificate',
			error: fetchFailure(nodeError('x', { code: 'CERT_HAS_EXPIRED' })),
		},
		{ label: 'a request fetch cannot build', error: new TypeError('invalid header value') },
	])('$label cannot be sent, now or later', ({ error }) => {
		expect(requestFailureOf(error)).toBe('not_sendable');
	});

	it.each([
		{ label: 'a reset', error: brokenConnection() },
		{
			label: 'a socket the other side closed',
			error: nodeError('other side closed', { code: 'UND_ERR_SOCKET' }),
		},
		{
			label: 'a read that timed out',
			error: nodeError('read ETIMEDOUT', { code: 'ETIMEDOUT', syscall: 'read' }),
		},
		{ label: "an adapter's own deadline", error: new Error('Some provider send timed out') },
		{ label: 'an unreadable 200', error: new SyntaxError('Unexpected token <') },
		{ label: 'an abort', error: new DOMException('aborted', 'AbortError') },
		{
			label: 'one refused address after another had connected',
			error: new AggregateError([refusedConnection(), brokenConnection()]),
		},
	])('$label leaves acceptance open', ({ error }) => {
		expect(requestFailureOf(error)).toBe('open');
	});

	it('AMBIGUOUS_TIMEOUT is not in the retryable set', () => {
		// Only the dispatch policy may retry it, and only on a dedup kind with a key.
		expect(isRetryableErrorCode(EmailErrorCode.AMBIGUOUS_TIMEOUT)).toBe(false);
	});
});

/** Each adapter's own `withTimeout` sentinel, thrown as the deadline would throw it. */
const SENTINEL_CASES = [
	{
		kind: 'mandrill',
		sentinel: MANDRILL_SEND_TIMEOUT_MESSAGE,
		arm: (error: Error) => {
			global.fetch = vi.fn().mockRejectedValue(error) as unknown as typeof fetch;
		},
		send: () => mandrillSendProvider.sendEmail(resolveSendTransport('mandrill'), params),
	},
	{
		kind: 'emailit',
		sentinel: 'Emailit API call timed out',
		arm: (error: Error) => {
			global.fetch = vi.fn().mockRejectedValue(error) as unknown as typeof fetch;
		},
		send: () => emailitSendProvider.sendEmail(resolveSendTransport('emailit'), params),
	},
	{
		kind: 'ses',
		sentinel: 'SES send timed out',
		arm: (error: Error) => {
			scriptSesWire(() => {
				throw error;
			});
		},
		send: () => sesSendProvider.sendEmail(resolveSendTransport('ses'), params),
	},
	{
		kind: 'resend',
		sentinel: 'Resend API call timed out',
		arm: (error: Error) => {
			resendSendMock.mockRejectedValue(error);
		},
		send: () => resendSendProvider.sendEmail(resolveSendTransport('resend'), params),
	},
] as const;

describe.each(SENTINEL_CASES)(
	'the $kind adapter on a timed-out send',
	({ sentinel, arm, send }) => {
		it('reports its own sentinel as AMBIGUOUS_TIMEOUT and leaves the verdict to dispatch', async () => {
			arm(new Error(sentinel));

			const result = await send();

			// No `acceptanceUnknown` from the adapter: `sendProviderDispatch` adds it
			// from the catalog, so every kind gets it from the same declaration.
			expect(result).toEqual({
				success: false,
				errorMessage: sentinel,
				errorCode: EmailErrorCode.AMBIGUOUS_TIMEOUT,
			});
		});

		it('reports a runtime TimeoutError the same way', async () => {
			const timeout = new Error('socket timed out');
			timeout.name = 'TimeoutError';
			arm(timeout);

			const result = await send();

			expect(result).toMatchObject({
				success: false,
				errorCode: EmailErrorCode.AMBIGUOUS_TIMEOUT,
			});
		});

		it('reports a refused connection as proof that nothing was sent', async () => {
			arm(refusedConnection());

			expect(await send()).toMatchObject({
				success: false,
				errorCode: EmailErrorCode.SERVER_ERROR,
				notAccepted: true,
			});
		});

		it('reports a connection that broke mid-request as open', async () => {
			arm(brokenConnection());

			const result = await send();

			expect(result).toMatchObject({
				success: false,
				errorCode: EmailErrorCode.AMBIGUOUS_TIMEOUT,
			});
			expect(result).not.toHaveProperty('notAccepted');
		});
	}
);

/**
 * `notAccepted` is what lets a refusal be sent again after a long wait, so each
 * adapter sets it only on an answer that proves the provider took nothing.
 */
describe('proof that a relay did not take the message', () => {
	const awsError = (name: string, message: string, httpStatusCode: number) =>
		Object.assign(new Error(message), { name, $metadata: { httpStatusCode } });
	const sesThrows = (error: Error) => {
		scriptSesWire(() => {
			throw error;
		});
		return sesSendProvider.sendEmail(resolveSendTransport('ses'), params);
	};
	const resendAnswers = (
		name: string,
		message: string,
		statusCode: number | null,
		headers = {}
	) => {
		resendSendMock.mockResolvedValue({ data: null, error: { name, message, statusCode }, headers });
		return resendSendProvider.sendEmail(resolveSendTransport('resend'), params);
	};
	const fetchAnswers = (status: number, body: unknown) => {
		global.fetch = vi
			.fn()
			.mockResolvedValue(new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
	};
	const mandrillAnswers = (status: number, body: unknown) => {
		fetchAnswers(status, body);
		return mandrillSendProvider.sendEmail(resolveSendTransport('mandrill'), params);
	};
	const emailitAnswers = (status: number) => {
		fetchAnswers(status, { message: 'no' });
		return emailitSendProvider.sendEmail(resolveSendTransport('emailit'), params);
	};
	const { RATE_LIMIT, SERVER_ERROR } = EmailErrorCode;

	it.each([
		{
			label: 'SES per-second limit',
			send: () => sesThrows(awsError('Throttling', 'Maximum sending rate exceeded.', 400)),
			errorCode: RATE_LIMIT,
		},
		{
			label: 'SES daily quota',
			send: () => sesThrows(awsError('Throttling', 'Daily message quota exceeded.', 400)),
			errorCode: RATE_LIMIT,
		},
		{
			label: 'SES 503',
			send: () => sesThrows(awsError('ServiceUnavailable', 'try again', 503)),
			errorCode: SERVER_ERROR,
		},
		{
			label: 'Resend per-second limit',
			send: () =>
				resendAnswers('rate_limit_exceeded', 'Too many requests.', 429, { 'retry-after': '2' }),
			errorCode: RATE_LIMIT,
			retryAfterMs: 2_000,
		},
		{
			label: 'Resend 503',
			send: () => resendAnswers('service_unavailable', 'API is temporarily unavailable', 503),
			errorCode: SERVER_ERROR,
		},
		{
			label: 'Resend daily quota',
			send: () =>
				resendAnswers('daily_quota_exceeded', 'You have reached your daily email quota.', 429),
			errorCode: RATE_LIMIT,
		},
		{
			label: 'Mandrill hourly quota under a 500',
			send: () =>
				mandrillAnswers(500, {
					status: 'error',
					name: 'GeneralError',
					message: 'Exceeded hourly quota',
				}),
			errorCode: RATE_LIMIT,
		},
		{ label: 'Emailit 429', send: () => emailitAnswers(429), errorCode: RATE_LIMIT },
		{ label: 'Emailit 503', send: () => emailitAnswers(503), errorCode: SERVER_ERROR },
	])('$label carries it', async ({ send, errorCode, retryAfterMs }) => {
		expect(await send()).toMatchObject({
			success: false,
			errorCode,
			notAccepted: true,
			...(retryAfterMs === undefined ? {} : { retryAfterMs }),
		});
	});

	it.each([
		{
			label: 'SES 200 without a message id',
			send: () => {
				vi.spyOn(SESClient.prototype, 'send').mockResolvedValue({} as never);
				return sesSendProvider.sendEmail(resolveSendTransport('ses'), params);
			},
		},
		{
			label: 'SES 500',
			send: () => sesThrows(awsError('InternalFailure', 'unknown error', 500)),
		},
		{
			label: 'Resend request that never got an answer',
			send: () => resendAnswers('application_error', 'Unable to fetch data.', null),
		},
		{
			label: 'Resend 500',
			send: () => resendAnswers('application_error', 'An unexpected error occurred.', 500),
		},
		{
			label: 'Resend gateway error under a name of its own',
			send: () => resendAnswers('bad_gateway', 'upstream', 502),
		},
		{
			label: 'Resend still working on the first request',
			send: () => resendAnswers('concurrent_idempotent_requests', 'in progress', 409),
		},
		{
			label: 'Mandrill fault of its own',
			send: () =>
				mandrillAnswers(500, { status: 'error', name: 'GeneralError', message: 'unexpected' }),
		},
		{ label: 'Mandrill 200 with no result', send: () => mandrillAnswers(200, []) },
		{ label: 'Emailit 200 without an id', send: () => emailitAnswers(200) },
		{ label: 'Emailit still working on the first request', send: () => emailitAnswers(409) },
		{
			label: 'Mandrill acceptance without an id',
			send: () => mandrillAnswers(200, [{ email: 'to@example.com', status: 'queued' }]),
		},
		{
			label: 'gateway 500 page in front of Mandrill',
			send: () => mandrillAnswers(500, 'too many connections'),
		},
		{ label: 'Emailit 500', send: () => emailitAnswers(500) },
		{ label: 'Emailit 502', send: () => emailitAnswers(502) },
		{ label: 'Emailit 504', send: () => emailitAnswers(504) },
	])('$label leaves it open', async ({ send }) => {
		const result = await send();
		expect(result).toMatchObject({
			success: false,
			errorCode: EmailErrorCode.AMBIGUOUS_TIMEOUT,
		});
		expect(result).not.toHaveProperty('notAccepted');
	});

	it('a refusal Mandrill names under its usual 500 is not open', async () => {
		expect(
			await mandrillAnswers(500, {
				status: 'error',
				name: 'ValidationError',
				message: 'Validation error: {"raw_message":"Required value"}',
			})
		).toMatchObject({ success: false, errorCode: SERVER_ERROR });
	});

	it('an SES call the SDK could not build is not open', async () => {
		vi.spyOn(SESClient.prototype, 'send').mockRejectedValue(
			new Error('Invalid region: us east 1') as never
		);
		expect(await sesSendProvider.sendEmail(resolveSendTransport('ses'), params)).toMatchObject({
			success: false,
			errorCode: EmailErrorCode.UNKNOWN,
		});
	});
});

/** The real SDK with its own retries; only the wire below it is scripted. */
describe('the attempts the AWS SDK makes on its own', () => {
	const answer = (statusCode: number, code: string, message: string) => () => ({
		response: {
			statusCode,
			headers: { 'content-type': 'text/xml' },
			body: Readable.from([
				`<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code>` +
					`<Message>${message}</Message></Error></ErrorResponse>`,
			]),
		},
	});
	const throttle = answer(400, 'Throttling', 'Daily message quota exceeded.');
	const fault = answer(500, 'InternalFailure', 'unknown error');
	const unavailable = (body: string) => () => ({
		response: { statusCode: 503, headers: {}, body: Readable.from([body]) },
	});
	const unreadable = () => ({
		response: { statusCode: 200, headers: {}, body: Readable.from(['<SendRawEmailRes']) },
	});
	const reset = () => {
		throw Object.assign(brokenConnection(), { name: 'TimeoutError' });
	};
	const refuse = () => {
		throw Object.assign(refusedConnection(), { name: 'TimeoutError' });
	};
	const send = () => sesSendProvider.sendEmail(resolveSendTransport('ses'), params);

	it.each([
		{ label: 'a throttle', wire: throttle, errorCode: EmailErrorCode.RATE_LIMIT },
		{ label: 'a refused connection', wire: refuse, errorCode: EmailErrorCode.SERVER_ERROR },
		{
			label: 'a 503 page from a load balancer',
			wire: unavailable('<html><body>try later</body></html>'),
			errorCode: EmailErrorCode.SERVER_ERROR,
		},
		{ label: 'an empty 503', wire: unavailable(''), errorCode: EmailErrorCode.SERVER_ERROR },
	])('repeat $label and keep the proof', async ({ wire, errorCode }) => {
		const handle = scriptSesWire(wire);

		expect(await send()).toMatchObject({ success: false, errorCode, notAccepted: true });
		expect(handle).toHaveBeenCalledTimes(3);
	});

	it.each([
		{ label: 'a reset', wire: [reset], requests: 1 },
		{ label: 'a bare 500', wire: [fault], requests: 1 },
		{ label: 'an unreadable 200', wire: [unreadable], requests: 1 },
		{ label: 'a throttle followed by a reset', wire: [throttle, reset], requests: 2 },
	])('stop at $label, which leaves acceptance open', async ({ wire, requests }) => {
		const handle = scriptSesWire(...wire);

		const result = await send();

		expect(handle).toHaveBeenCalledTimes(requests);
		expect(result).toMatchObject({ success: false, errorCode: EmailErrorCode.AMBIGUOUS_TIMEOUT });
		expect(result).not.toHaveProperty('notAccepted');
	});

	it('send one request for the whole dispatch when its connection broke', async () => {
		const handle = scriptSesWire(reset);

		const { result } = await sendProviderDispatch(fakeDispatchCtx(), 'ses', params);

		expect(handle).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({ success: false, acceptanceUnknown: true });
	});
});

describe('Mandrill specifics', () => {
	it('aborts the in-flight request so it cannot deliver after we reported a timeout', async () => {
		// Promise.race cannot cancel its losing branch, so the adapter must abort the
		// fetch itself — otherwise the request continues in the background and
		// delivers a message we already recorded as un-sent.
		let captured: AbortSignal | undefined;
		global.fetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
			captured = init.signal ?? undefined;
			return Promise.reject(new Error(MANDRILL_SEND_TIMEOUT_MESSAGE));
		}) as unknown as typeof fetch;

		await mandrillSendProvider.sendEmail(resolveSendTransport('mandrill'), params);

		expect(captured).toBeDefined();
		expect(captured?.aborted).toBe(true);
	});

	it('an explicit 503 (NOT accepted) stays the retryable SERVER_ERROR', async () => {
		// Regression guard against over-broadening: only ambiguity is terminal. A
		// real 5xx means Mandrill did not take the message, so re-sending is safe
		// and correct.
		global.fetch = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ status: 'error', name: 'ServiceUnavailable' }), {
				status: 503,
			})
		) as unknown as typeof fetch;

		const result = await mandrillSendProvider.sendEmail(resolveSendTransport('mandrill'), params);

		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.errorCode).toBe(EmailErrorCode.SERVER_ERROR);
			expect(result.acceptanceUnknown).toBeUndefined();
		}
	});

	it('the dispatch loop makes EXACTLY ONE Mandrill call and marks the outcome unknown', async () => {
		const timeout = new Error('socket timed out');
		timeout.name = 'TimeoutError';
		const fetchSpy = vi.fn().mockRejectedValue(timeout);
		global.fetch = fetchSpy as unknown as typeof fetch;

		// Even a caller-supplied key does not make Mandrill retry: `send-raw`
		// cannot dedup on it.
		const dispatched = await sendProviderDispatch(fakeDispatchCtx(), 'mandrill', params, {
			idempotencyKey: 'send_1',
		} as never);

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(dispatched.attempts).toBe(1);
		expect(dispatched.providerType).toBe('mandrill');
		expect(dispatched.result).toMatchObject({
			success: false,
			errorCode: EmailErrorCode.AMBIGUOUS_TIMEOUT,
			acceptanceUnknown: true,
		});
	});
});

describe('Emailit through the dispatch loop', () => {
	const dispatchOver = async (extras: EmailitExtras | undefined) => {
		vi.useFakeTimers();
		try {
			const fetchSpy = vi.fn(
				async (_url: string, _init: RequestInit) => new Response('', { status: 502 })
			);
			global.fetch = fetchSpy as unknown as typeof fetch;
			const pending = sendProviderDispatch(fakeDispatchCtx(), 'emailit', params, extras);
			await vi.runAllTimersAsync();
			return { fetchSpy, dispatched: await pending };
		} finally {
			vi.useRealTimers();
		}
	};

	it('sends an open outcome once when there is no key to deduplicate on', async () => {
		const { fetchSpy, dispatched } = await dispatchOver(undefined);

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(dispatched.result).toMatchObject({
			success: false,
			errorCode: EmailErrorCode.AMBIGUOUS_TIMEOUT,
			acceptanceUnknown: true,
		});
	});

	it('repeats it under the same key otherwise', async () => {
		const { fetchSpy, dispatched } = await dispatchOver({ idempotencyKey: 'send_1' });

		expect(fetchSpy).toHaveBeenCalledTimes(4);
		for (const [, init] of fetchSpy.mock.calls) {
			expect(init.headers).toMatchObject({ 'Idempotency-Key': 'send_1' });
		}
		expect(dispatched.result).toMatchObject({ success: false, acceptanceUnknown: true });
	});
});
