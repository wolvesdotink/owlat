// @vitest-environment node
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import * as h3 from 'h3';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tailwindcss/vite', () => ({ default: () => [] }));

/** What nuxt-security's own server files read from the Nitro runtime. */
const nitro = vi.hoisted(() => ({ runtimeConfig: {} as Record<string, unknown> }));
vi.mock('nitropack/runtime', () => ({
	defineNitroPlugin: (plugin: unknown) => plugin,
	useRuntimeConfig: () => nitro.runtimeConfig,
}));

const servers: Server[] = [];

async function listen(server: Server): Promise<string> {
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve, reject) => {
					server.close((error) => (error ? reject(error) : resolve()));
					server.closeAllConnections();
				})
		)
	);
	vi.unstubAllGlobals();
});

/** Serves the real proxy handler with h3's helpers as the Nitro auto-imports. */
async function mountProxy(
	convexSiteUrlInternal: string,
	loadMiddleware: () => Promise<h3.EventHandler[]> = async () => []
): Promise<string> {
	for (const name of [
		'defineEventHandler',
		'createError',
		'readRawBody',
		'getHeaders',
		'getHeader',
		'getRequestIP',
		'appendResponseHeader',
		'setHeader',
		'setResponseStatus',
	] as const) {
		vi.stubGlobal(name, (h3 as Record<typeof name, unknown>)[name]);
	}
	vi.stubGlobal('useRuntimeConfig', () => ({ convexSiteUrlInternal, public: {} }));
	vi.resetModules();
	const app = h3.createApp();
	for (const middleware of await loadMiddleware()) app.use(middleware);
	const { default: handler } = await import('../[...]');
	app.use(handler);
	return listen(createServer(h3.toNodeListener(app)));
}

/**
 * nuxt-security's request middleware under this app's own `security` settings
 * and route rules, resolved by the module's own plugin. The package exports no
 * path to these files, so they are loaded by file.
 */
async function requestMiddleware(): Promise<h3.EventHandler[]> {
	vi.stubGlobal('defineNuxtConfig', (config: unknown) => config);
	const { default: config } = await import('../../../../nuxt.config');
	const dist = dirname(createRequire(import.meta.url).resolve('nuxt-security'));
	const load = async (file: string) => await import(/* @vite-ignore */ join(dist, file));
	const { defaultSecurityConfig } = await load('defaultConfig.mjs');
	const { defuReplaceArray } = await load('utils/merge.mjs');
	nitro.runtimeConfig = {
		security: defuReplaceArray(config.security, defaultSecurityConfig('', false)),
		nitro: { routeRules: config.routeRules },
	};
	const { default: applyRouteRules } = await load('runtime/nitro/plugins/00-routeRules.js');
	await applyRouteRules({ hooks: { hook: () => {}, callHook: async () => {} } });
	return Promise.all(
		['requestSizeLimiter', 'xssValidator'].map(
			async (name) => (await load(`runtime/server/middleware/${name}.js`)).default
		)
	);
}

describe('auth proxy redirects', () => {
	it('returns the upstream redirect and session cookies without fetching the callback', async () => {
		const callbackRequest = vi.fn();
		const callbackOrigin = await listen(
			createServer((request, response) => {
				callbackRequest(request.headers);
				response.end('private callback response');
			})
		);
		const location = `${callbackOrigin}/callback?error=INVALID_TOKEN`;
		const upstreamRequest = vi.fn();
		const upstreamOrigin = await listen(
			createServer((request, response) => {
				upstreamRequest(request.url, request.headers);
				response.writeHead(302, {
					Location: location,
					'Set-Cookie': [
						'better-auth.session_token=new-session; Domain=convex.example; Path=/; HttpOnly; SameSite=Lax',
						'better-auth.session_data=new-data; Path=/; HttpOnly; SameSite=Lax',
					],
				});
				response.end();
			})
		);
		const proxyOrigin = await mountProxy(upstreamOrigin);
		const path = '/api/auth/verify-email?token=invalid&callbackURL=' + encodeURIComponent(location);
		const response = await fetch(proxyOrigin + path, {
			redirect: 'manual',
			headers: { 'Better-Auth-Cookie': 'desktop-session=secret' },
		});

		expect(upstreamRequest).toHaveBeenCalledOnce();
		expect(upstreamRequest.mock.calls[0]?.[0]).toBe(path);
		expect(response.status).toBe(302);
		expect(response.headers.get('location')).toBe(location);
		expect(response.headers.getSetCookie()).toEqual([
			'better-auth.session_token=new-session; Path=/; HttpOnly; SameSite=Lax',
			'better-auth.session_data=new-data; Path=/; HttpOnly; SameSite=Lax',
		]);
		expect(await response.text()).toBe('');
		expect(callbackRequest).not.toHaveBeenCalled();
	});

	it('forwards upstream response headers except the ones the proxy owns', async () => {
		const upstreamOrigin = await listen(
			createServer((_request, response) => {
				response.writeHead(200, {
					'Content-Type': 'application/json',
					'X-Owlat-Upstream': 'kept',
					'Set-Cookie': 'better-auth.session_token=s; Path=/; HttpOnly',
				});
				response.end('{"ok":true}');
			})
		);
		const proxyOrigin = await mountProxy(upstreamOrigin);

		const response = await fetch(proxyOrigin + '/api/auth/get-session');

		expect(response.status).toBe(200);
		expect(response.headers.get('x-owlat-upstream')).toBe('kept');
		expect(response.headers.get('content-type')).toBe('application/json');
		// Set-Cookie is rewritten by the proxy, not copied verbatim alongside it.
		expect(response.headers.getSetCookie()).toEqual([
			'better-auth.session_token=s; Path=/; HttpOnly; SameSite=Lax',
		]);
		expect(await response.text()).toBe('{"ok":true}');
	});

	it('refuses with a 500 and no upstream call when the Convex site URL cannot form a URL', async () => {
		const proxyOrigin = await mountProxy('not a url');
		// The proxy's own upstream call goes through the global `fetch`; the test
		// reaches the proxy with the real one captured first.
		const realFetch = globalThis.fetch;
		const upstreamFetch = vi.fn();
		vi.stubGlobal('fetch', upstreamFetch);
		const response = await realFetch(proxyOrigin + '/api/auth/get-session');

		// h3 keeps a 500's message out of the response body, so the refusal shows
		// as the status plus the upstream call that never happened.
		expect(response.status).toBe(500);
		expect(upstreamFetch).not.toHaveBeenCalled();
	});
});

describe('auth proxy behind the request middleware', () => {
	/** An upstream that answers 200 and keeps what reached it. */
	async function mountGuardedProxy() {
		const received: { url: string | undefined; body: string }[] = [];
		const upstreamOrigin = await listen(
			createServer(async (request, response) => {
				let body = '';
				for await (const chunk of request) body += String(chunk);
				received.push({ url: request.url, body });
				response.end('{}');
			})
		);
		return { received, origin: await mountProxy(upstreamOrigin, requestMiddleware) };
	}

	const post = async (url: string, body: string) =>
		await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });

	it.each([
		['sign-in/email', { email: 'ada@example.com', password: 'p<w' }],
		['sign-up/email', { email: 'ada@example.com', password: 'pw', name: 'Tom <3' }],
		['reset-password', { token: 'token', newPassword: 'a>b' }],
		['sign-in/email', { email: 'ada@example.com', password: '<script>' }],
	])('forwards what a person typed to %s unchanged: %j', async (path, fields) => {
		const { origin, received } = await mountGuardedProxy();
		const body = JSON.stringify(fields);

		const response = await post(`${origin}/api/auth/${path}`, body);

		expect(response.status).toBe(200);
		expect(received).toEqual([{ url: `/api/auth/${path}`, body }]);
	});

	it('lets a query carry an address with angle brackets', async () => {
		const { origin, received } = await mountGuardedProxy();
		const path = `/api/auth/get-session?q=${encodeURIComponent('Tom <tom@example.com>')}`;

		expect((await fetch(origin + path)).status).toBe(200);
		expect(received).toEqual([{ url: path, body: '' }]);
	});

	it('still refuses a body over the size limit before the proxy buffers it', async () => {
		const { origin, received } = await mountGuardedProxy();

		const response = await post(`${origin}/api/auth/sign-in/email`, 'x'.repeat(2_000_000));

		expect(response.status).toBe(413);
		expect(received).toEqual([]);
	});
});
