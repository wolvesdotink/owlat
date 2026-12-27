// @vitest-environment node
/**
 * `readJsonBody`, the server routes' replacement for h3's `readBody<T>()`:
 * the body is read off the Node request under a cap, parsed to `unknown` and
 * checked, and every refusal is an HTTP error thrown before the route acts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { v } from 'convex/values';
import {
	createApp,
	createError,
	defineEventHandler,
	send,
	setResponseStatus,
	toNodeListener,
	type EventHandler,
	type H3Event,
} from 'h3';
import { installNitroGlobals, jsonRequestEvent, type HttpError } from '../../__tests__/nitro';
import { readJsonBody } from '../jsonBody';

const body = v.object({ targetVersion: v.optional(v.string()) });

beforeEach(() => installNitroGlobals());

async function refusal(promise: Promise<unknown>): Promise<HttpError> {
	try {
		await promise;
	} catch (error) {
		return error as HttpError;
	}
	throw new Error('expected a refusal');
}

describe('readJsonBody', () => {
	it('answers the checked body', async () => {
		await expect(readJsonBody(jsonRequestEvent({ targetVersion: '1.2.3' }), body)).resolves.toEqual(
			{
				targetVersion: '1.2.3',
			}
		);
	});

	it('refuses a field of the wrong type with a 400 naming its path', async () => {
		const error = await refusal(readJsonBody(jsonRequestEvent({ targetVersion: 123 }), body));
		expect(error.statusCode).toBe(400);
		expect(error.message).toBe('Invalid request body: $.targetVersion: expected string');
	});

	it("uses the route's own wording for a 400 when it has one", async () => {
		const error = await refusal(
			readJsonBody(jsonRequestEvent('{"targetVersion":'), body, { invalidMessage: 'Bad update' })
		);
		expect(error).toMatchObject({ statusCode: 400, message: 'Bad update' });
	});

	it('reads an absent body as the stand-in the route names', async () => {
		await expect(
			readJsonBody(jsonRequestEvent(undefined), body, { emptyBody: {} })
		).resolves.toEqual({});
	});

	it('refuses a body past the cap with 413 and closes the connection', async () => {
		const req = Object.assign(new PassThrough(), { headers: {} });
		const res = { setHeader: (name: string, value: string) => headers.push([name, value]) };
		const headers: [string, string][] = [];
		req.end(JSON.stringify({ targetVersion: 'x'.repeat(1024 * 1024) }));
		const event = { headers: {}, node: { req, res } } as unknown as H3Event;
		const error = await refusal(readJsonBody(event, body));
		expect(error.statusCode).toBe(413);
		expect(headers).toEqual([['Connection', 'close']]);
	});
});

/**
 * Wherever it is on, nuxt-security's XSS middleware reads the POST body through
 * h3 before the route runs, so the route's Node stream has already ended. It
 * stands in for any middleware that does. The package exports no path to it; it
 * is loaded by file.
 */
describe('readJsonBody behind the nuxt-security XSS middleware', () => {
	let server: Server;
	let url: string;

	beforeAll(async () => {
		const moduleFile = createRequire(import.meta.url).resolve('nuxt-security');
		const { default: xssValidator } = (await import(
			/* @vite-ignore */ join(dirname(moduleFile), 'runtime/server/middleware/xssValidator.js')
		)) as { default: EventHandler };
		const app = createApp({
			// h3's own error page leaves the message out; Nitro's carries it.
			onError: (error, event) => {
				setResponseStatus(event, error.statusCode);
				return send(event, JSON.stringify({ message: error.message }), 'application/json');
			},
		});
		app.use(
			defineEventHandler((event) => {
				event.context['security'] = {
					rules: { enabled: true, xssValidator: { methods: ['GET', 'POST'], throwError: true } },
				};
			})
		);
		app.use(xssValidator);
		app.use(
			'/optional',
			defineEventHandler((event) => readJsonBody(event, body, { emptyBody: {} }))
		);
		app.use(
			'/',
			defineEventHandler((event) => readJsonBody(event, body))
		);
		server = createServer(toNodeListener(app));
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	// The suite's fake `createError` answers a plain Error, which h3 reports as a 500.
	beforeEach(() => vi.stubGlobal('createError', createError));

	afterAll(async () => {
		server.close();
		server.closeAllConnections();
		await once(server, 'close');
	});

	async function post(path: string, init: RequestInit & { duplex?: 'half' }) {
		const response = await fetch(`${url}${path}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			...init,
		});
		const answer = (await response.json()) as { message?: string };
		return { status: response.status, connection: response.headers.get('connection'), answer };
	}

	const declared = (text: string) => ({ body: text });
	const chunked = (text: string) => ({
		body: new Blob([text]).stream(),
		duplex: 'half' as const,
	});

	it.each([
		['with a declared length', declared],
		['sent chunked', chunked],
		['sent as text', (text: string) => ({ body: text, headers: { 'Content-Type': 'text/plain' } })],
	])('answers a body %s', async (_name, init) => {
		expect(await post('/', init('{"targetVersion":"1.2.3 ü"}'))).toMatchObject({
			status: 200,
			answer: { targetVersion: '1.2.3 ü' },
		});
	});

	it('names the field that is wrong, also where an empty body is allowed', async () => {
		expect(await post('/optional', { body: '{"targetVersion":123}' })).toMatchObject({
			status: 400,
			answer: { message: 'Invalid request body: $.targetVersion: expected string' },
		});
	});

	it.each([
		['with a declared length', declared],
		['sent chunked', chunked],
	])('treats a body without bytes as empty, %s', async (_name, init) => {
		expect(await post('/optional', init(''))).toMatchObject({ status: 200, answer: {} });
		expect(await post('/', init(''))).toMatchObject({
			status: 400,
			answer: { message: 'Request body is empty' },
		});
	});

	it('refuses a malformed body the middleware let through', async () => {
		const headers = { 'Content-Type': 'application/json; charset=utf-8' };
		expect(await post('/optional', { body: '{"targetVersion":', headers })).toMatchObject({
			status: 400,
			answer: { message: 'Request body is not valid JSON' },
		});
	});

	it.each([
		['with a declared length', declared],
		['sent chunked', chunked],
	])('refuses a body past the cap %s', async (_name, init) => {
		const text = JSON.stringify({ targetVersion: 'x'.repeat(1024 * 1024) });
		expect(await post('/', init(text))).toMatchObject({
			status: 413,
			connection: 'close',
			answer: { message: 'Request body too large' },
		});
	});
});
