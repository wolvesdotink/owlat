import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Security from '../security.js';

/**
 * POST /apply-env: the trust boundary (only listed variables, whatever the web
 * server asks for), the push and the file, and the one service that has to be
 * recreated.
 */

const { commandMock, rateLimitedMock } = vi.hoisted(() => ({
	commandMock: vi.fn(),
	rateLimitedMock: vi.fn((_endpoint: string) => false),
}));
vi.mock('node:child_process', async () => {
	const { spawnFrom } = await import('./fakeSpawn.js');
	return { spawn: spawnFrom(commandMock) };
});
vi.mock('../security.js', async (importOriginal) => {
	const actual = await importOriginal<typeof Security>();
	return { ...actual, isRateLimited: rateLimitedMock };
});

const OWLAT_DIR = mkdtempSync(join(tmpdir(), 'owlat-apply-env-test-'));
process.env['INSTANCE_SECRET'] = 'test-instance-secret-0123456789';
process.env['OWLAT_DIR'] = OWLAT_DIR;

// Dynamic import AFTER env is staged — server.ts reads env at module load.
const { buildRequestListener } = await import('../server.js');

const ENV_FILE = join(OWLAT_DIR, '.env');
const INITIAL_ENV = '# managed by owlat\nCONVEX_ADMIN_KEY=convex|key\nFOO=bar\n';
const AUTH = { 'x-instance-secret': 'test-instance-secret-0123456789' };
const EHLO = { EHLO_HOSTNAMES: '{"203.0.113.11":"mail2.example.com"}' };

let server: Server;
let base: string;
let services: string;
/** Requests the updater made to Convex; the suite's own go to the real fetch. */
const convexMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null));

beforeAll(async () => {
	const realFetch = globalThis.fetch;
	vi.stubGlobal('fetch', (input: string, init?: RequestInit) =>
		input.startsWith('http://convex:3210') ? convexMock(input, init) : realFetch(input, init)
	);
	server = createServer(buildRequestListener());
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
	const addr = server.address();
	if (typeof addr === 'object' && addr) base = `http://127.0.0.1:${addr.port}`;
});

afterAll(() => {
	server.close();
	vi.unstubAllGlobals();
});

beforeEach(() => {
	services = 'web\nconvex\nmta\nupdater\ndocker-socket-proxy\n';
	rateLimitedMock.mockReturnValue(false);
	convexMock.mockClear();
	commandMock.mockReset().mockImplementation((file: string, args: string[]) => {
		if (args.includes('--services')) return services;
		if (file === 'docker' && args[0] === 'inspect') {
			return [
				'ghcr.io/wolvesdotink/updater:0.5.0',
				JSON.stringify([{ Type: 'bind', Source: '/srv/owlat', Destination: OWLAT_DIR, RW: true }]),
				'owlat_default ',
			].join('\n');
		}
		return '';
	});
	writeFileSync(ENV_FILE, INITIAL_ENV);
});

function post(changes: unknown, headers: Record<string, string> = AUTH) {
	return fetch(`${base}/apply-env`, {
		method: 'POST',
		headers,
		body: JSON.stringify({ changes }),
	});
}
const upCommands = () =>
	commandMock.mock.calls
		.map(([, args]) => (args as string[]).join(' '))
		.filter((command) => / up /.test(command));

describe('what it refuses', () => {
	it('needs the instance secret', async () => {
		expect((await post({ MANDRILL_API_KEY: 'md-1' }, {})).status).toBe(401);
		expect(readFileSync(ENV_FILE, 'utf-8')).toBe(INITIAL_ENV);
	});

	it.each([
		['a variable that is not on the list', { MANDRILL_API_KEY: 'md-1', INSTANCE_SECRET: 'x' }],
		['a line break', { MANDRILL_API_KEY: 'md-1\nINSTANCE_SECRET=x' }],
		['a value that is not a string', { MANDRILL_API_KEY: 1 }],
		['no change at all', {}],
	])('answers 400 to %s, and writes nothing', async (_name, changes) => {
		expect((await post(changes)).status).toBe(400);
		expect(convexMock).not.toHaveBeenCalled();
		expect(readFileSync(ENV_FILE, 'utf-8')).toBe(INITIAL_ENV);
	});

	it('is rate limited', async () => {
		rateLimitedMock.mockImplementation((endpoint) => endpoint === 'apply-env');
		expect((await post({ MANDRILL_API_KEY: 'md-1' })).status).toBe(429);
	});

	it('never creates a .env of its own', async () => {
		rmSync(ENV_FILE);
		expect((await post({ MANDRILL_API_KEY: 'md-1' })).status).toBe(500);
		expect(convexMock).not.toHaveBeenCalled();
	});
});

describe('what it applies', () => {
	it('pushes to Convex, saves to .env and restarts nothing', async () => {
		const res = await post({ MANDRILL_API_KEY: 'md-1' });
		expect(await res.json()).toEqual({ success: true, live: true });
		expect(convexMock).toHaveBeenCalledOnce();
		const env = readFileSync(ENV_FILE, 'utf-8');
		expect(env).toContain('MANDRILL_API_KEY=md-1');
		expect(env).toContain('FOO=bar');
		expect(commandMock).not.toHaveBeenCalled();
	});

	it('recreates the mail server for a variable only its container reads', async () => {
		expect((await post(EHLO)).status).toBe(200);
		expect(upCommands()).toHaveLength(1);
		expect(upCommands()[0]).toMatch(/ up -d mta$/);
	});

	it('leaves the mail server running when its variable keeps its value', async () => {
		expect((await post({ MANDRILL_API_KEY: 'md-1', OUTBOUND_TLS_MODE: '' })).status).toBe(200);
		expect(commandMock).not.toHaveBeenCalled();
	});

	it('refuses a pool the mail server would not start with, and leaves it running', async () => {
		const res = await post({ IP_POOLS_TRANSACTIONAL: '203.0.113.10', IP_POOLS_CAMPAIGN: 'mail2' });
		expect(res.status).toBe(400);
		expect(commandMock).not.toHaveBeenCalled();
		expect(readFileSync(ENV_FILE, 'utf-8')).toBe(INITIAL_ENV);
	});

	it('answers that the setting is saved when the mail server cannot be recreated', async () => {
		const run = commandMock.getMockImplementation()!;
		commandMock.mockImplementation((file: string, args: string[]) => {
			if (args.includes('--services')) throw new Error('docker is not reachable');
			return run(file, args);
		});
		const res = await post(EHLO);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ success: true, live: true, mtaPending: true });
		expect(readFileSync(ENV_FILE, 'utf-8')).toContain('mail2.example.com');
	});

	it('does not start a mail server this install does not run', async () => {
		services = 'web\nconvex\nupdater\ndocker-socket-proxy\n';
		expect((await post(EHLO)).status).toBe(200);
		expect(upCommands()).toEqual([]);
	});

	it('leaves .env alone when Convex refuses', async () => {
		convexMock.mockResolvedValueOnce(new Response('no', { status: 500 }));
		expect((await post({ MANDRILL_API_KEY: 'md-1' })).status).toBe(500);
		expect(readFileSync(ENV_FILE, 'utf-8')).toBe(INITIAL_ENV);
	});
});
