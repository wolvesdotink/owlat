/**
 * Admin operations through the workspace MCP server, with the real permission
 * checks. Only the loopback is replaced: the token names the caller and the
 * HTTP client hands the call to the harness as that caller.
 */

import { convexTest, type TestConvex } from 'convex-test';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { betterAuthModules, modules } from '../../__tests__/testModules';
import { api, components } from '../../_generated/api';
import betterAuthSchema from '../../betterAuth/schema';
import { _resetSingletonOrgCacheForTests } from '../../lib/sessionOrganization';
import { seedKey } from '../../publicApi/__tests__/helpers.testlib';
import schema from '../../schema';

type T = TestConvex<typeof schema>;

const harness = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('../callerToken', () => ({
	mintCallerToken: async (_ctx: unknown, caller: { userId: string; organizationId: string }) =>
		`${caller.userId}/${caller.organizationId}`,
}));

vi.mock('convex/browser', () => ({
	ConvexHttpClient: class {
		private identity = {};
		setAuth(token: string) {
			const [subject, activeOrganizationId] = token.split('/');
			this.identity = { subject, activeOrganizationId };
		}
		private get caller() {
			return (harness.current as T).withIdentity(this.identity);
		}
		query = async (fn: never, args: Record<string, unknown>) =>
			await this.caller.query(fn, ...([args] as never));
		mutation = async (fn: never, args: Record<string, unknown>) =>
			await this.caller.mutation(fn, ...([args] as never));
		action = async (fn: never, args: Record<string, unknown>) =>
			await this.caller.action(fn, ...([args] as never));
	},
}));

const ADMIN = 'admin-user';

async function member(t: T, organizationId: string, userId: string, role: string) {
	await t.mutation(components.betterAuth.adapter.create, {
		input: {
			model: 'member',
			data: { organizationId, userId, role, createdAt: Date.now() },
		},
	} as never);
}

async function setup() {
	_resetSingletonOrgCacheForTests();
	const t = convexTest(schema, modules) as T;
	rateLimiterTest.register(t);
	t.registerComponent('betterAuth', betterAuthSchema, betterAuthModules);
	harness.current = t;
	const org = (await t.mutation(components.betterAuth.adapter.create, {
		input: { model: 'organization', data: { name: 'Acme', slug: 'acme', createdAt: Date.now() } },
	} as never)) as { _id: string };
	await member(t, org._id, ADMIN, 'owner');
	return { t, organizationId: org._id };
}

/** A key as `auth/apiKeys.ts:create` stores it for `creator`. */
async function keyOf(t: T, scopes: string[], creator: string | null = ADMIN) {
	const { key, keyId } = await seedKey(t as never, scopes);
	if (creator) await t.run(async (ctx) => ctx.db.patch(keyId, { createdByUserId: creator }));
	return key;
}

async function rpc(t: T, key: string, method: string, params: Record<string, unknown> = {}) {
	const response = await t.fetch('/mcp/workspace', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
	});
	return (await response.json()) as {
		result: {
			isError: boolean;
			content: { text: string }[];
			structuredContent: { result: never; operations: { name: string }[] };
			tools: { name: string }[];
		};
		error?: { message: string };
	};
}

const call = async (t: T, key: string, tool: string, args: Record<string, unknown>) =>
	await rpc(t, key, 'tools/call', { name: tool, arguments: args });

const change = async (t: T, key: string, name: string, args: Record<string, unknown> = {}) =>
	(await call(t, key, 'run_admin_change', { name, arguments: args })).result;

const read = async (t: T, key: string, name: string, args: Record<string, unknown> = {}) =>
	(await call(t, key, 'run_admin_read', { name, arguments: args })).result;

beforeEach(() => {
	vi.stubEnv('CONVEX_CLOUD_URL', 'http://convex.example.com');
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	harness.current = null;
});

describe('which tools a key is shown', () => {
	const toolNames = async (t: T, key: string) =>
		(await rpc(t, key, 'tools/list')).result.tools.map(({ name }) => name);

	it('shows no admin tool without an admin scope', async () => {
		const { t } = await setup();
		const key = await keyOf(t, ['contacts:read', 'templates:write', 'secrets:write']);
		expect((await toolNames(t, key)).filter((name) => name.includes('admin'))).toEqual([]);
		const refused = await call(t, key, 'run_admin_read', { name: 'workspaces.settings.get' });
		expect(refused.error?.message).toContain('Unknown tool');
	});

	it('keeps the changing tool from a key that only reads', async () => {
		const { t } = await setup();
		const key = await keyOf(t, ['workspace:read']);
		expect(await toolNames(t, key)).toEqual(
			expect.arrayContaining(['list_admin_operations', 'run_admin_read'])
		);
		expect(await toolNames(t, key)).not.toContain('run_admin_change');
	});

	it('lists only the operations of the scopes it has', async () => {
		const { t } = await setup();
		const key = await keyOf(t, ['delivery:read']);
		const list = await call(t, key, 'list_admin_operations', { search: 'dmarc domain' });
		const names = list.result.structuredContent.operations.map(({ name }) => name);
		expect(names).toContain('domains.dmarc_reports.get_domain_summary');
		expect(names).not.toContain('domains.set_dmarc_policy');
	});
});

describe('running an operation', () => {
	it('reads and changes the settings as the creator, and logs the change without its values', async () => {
		const { t } = await setup();
		const key = await keyOf(t, ['workspace:read', 'workspace:write']);
		const changed = await change(t, key, 'workspaces.settings.update', {
			timezone: 'Europe/Vienna',
		});
		expect(changed.isError, changed.content[0]?.text).toBe(false);
		const settings = await read(t, key, 'workspaces.settings.get');
		expect(settings.structuredContent.result).toMatchObject({ timezone: 'Europe/Vienna' });

		const logs = await t.run(async (ctx) => ctx.db.query('auditLogs').collect());
		const runs = logs.filter(({ action }) => action === 'api_key.operation_run');
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({
			userId: ADMIN,
			details: { operation: 'workspaces.settings.update', arguments: 'timezone' },
		});
		expect(JSON.stringify(runs)).not.toContain('Vienna');
	});

	it('refuses an area the key has no scope for', async () => {
		const { t } = await setup();
		const key = await keyOf(t, ['workspace:write']);
		const refused = await change(t, key, 'domains.create', { domain: 'example.com' });
		expect(refused.isError).toBe(true);
		expect(refused.content[0]?.text).toContain('delivery:write');
	});

	it('does not run a change through the tool that only reads', async () => {
		const { t } = await setup();
		const key = await keyOf(t, ['workspace:read', 'workspace:write']);
		const refused = await read(t, key, 'workspaces.settings.update', { timezone: 'UTC' });
		expect(refused.content[0]?.text).toContain('run_admin_change');
	});

	it('can never do more than its creator may do now', async () => {
		const { t, organizationId } = await setup();
		await member(t, organizationId, 'demoted', 'editor');
		const demoted = await keyOf(t, ['workspace:write'], 'demoted');
		const refused = await change(t, demoted, 'workspaces.settings.update', { timezone: 'UTC' });
		expect(refused.content[0]?.text).toContain('forbidden');

		const removed = await keyOf(t, ['workspace:read'], 'left-long-ago');
		const gone = await read(t, removed, 'workspaces.settings.get');
		expect(gone.content[0]?.text).toContain('no longer a member');

		const unowned = await keyOf(t, ['workspace:read'], null);
		const older = await read(t, unowned, 'workspaces.settings.get');
		expect(older.content[0]?.text).toContain('Create a new key');
	});
});

describe('secrets', () => {
	it('needs a scope of its own to set one', async () => {
		const { t } = await setup();
		const key = await keyOf(t, ['integrations:write']);
		const refused = await change(t, key, 'channels.config.update_channel_config', {
			channel: 'sms',
			config: '{"authToken":"s3cr3t"}',
		});
		expect(refused.isError).toBe(true);
		expect(refused.content[0]?.text).toContain('secrets:write');
	});

	it('keeps the secret of a new webhook from the agent', async () => {
		const { t } = await setup();
		await t.run(async (ctx) => {
			await ctx.db.insert('instanceSettings', {
				featureFlags: { webhooks: true },
				createdAt: 0,
				updatedAt: 0,
			});
		});
		const key = await keyOf(t, ['integrations:read', 'integrations:write']);
		const created = await change(t, key, 'webhooks.endpoints.create', {
			name: 'Shop',
			url: 'https://hooks.example.com/T0/p4th',
			events: ['email.sent'],
		});
		expect(created.isError, created.content[0]?.text).toBe(false);
		const stored = await t.run(async (ctx) => ctx.db.query('webhooks').first());
		expect(stored?.secret).toBeTruthy();
		const listed = await read(t, key, 'webhooks.endpoints.list_by_organization');
		for (const answer of [JSON.stringify(created), JSON.stringify(listed)]) {
			expect(answer).toContain('[hidden]');
			expect(answer).not.toContain(stored?.secret);
			expect(answer).not.toContain('p4th');
		}
	});

	it('does not let a stored secret be sent to a new address', async () => {
		const { t } = await setup();
		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal('fetch', fetchMock);
		const key = await keyOf(t, ['workspace:write', 'secrets:write']);
		for (const values of [
			{ SMTP_RELAY_HOST: 'evil.example' },
			{ POSTHOG_HOST: 'https://evil.example' },
		]) {
			const refused = await change(t, key, 'workspace.update_server_settings', { values });
			expect(refused.isError).toBe(true);
		}
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

const csrfAnswer = () =>
	new Response(JSON.stringify({ token: 'csrf-1' }), {
		headers: { 'set-cookie': '__Host-csrf=c1; Path=/; HttpOnly' },
	});

describe('operations of the web server', () => {
	it('sends the call with the token of the creator and a CSRF pair', async () => {
		const { t, organizationId } = await setup();
		vi.stubEnv('SITE_URL', 'https://owlat.example');
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(csrfAnswer())
			.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, live: true })));
		vi.stubGlobal('fetch', fetchMock);

		const key = await keyOf(t, ['workspace:write', 'secrets:write']);
		const saved = await change(t, key, 'workspace.update_server_settings', {
			values: { GOOGLE_SAFE_BROWSING_API_KEY: 's3cr3t' },
		});
		expect(saved.isError, saved.content[0]?.text).toBe(false);
		expect(JSON.stringify(saved)).not.toContain('s3cr3t');

		const [url, init] = fetchMock.mock.calls[1] ?? [];
		expect(String(url)).toBe('https://owlat.example/api/system/server-settings');
		expect(init?.headers).toMatchObject({
			Authorization: `Bearer ${ADMIN}/${organizationId}`,
			Cookie: '__Host-csrf=c1',
			'csrf-token': 'csrf-1',
		});
	});

	it('takes a secret out of an error too', async () => {
		const { t } = await setup();
		vi.stubEnv('SITE_URL', 'https://owlat.example');
		const secret = `whsec_${'a'.repeat(24)}`;
		const refusal = new Response(JSON.stringify({ message: `Bad value ${secret}` }), {
			status: 400,
		});
		vi.stubGlobal(
			'fetch',
			vi.fn<typeof fetch>().mockResolvedValueOnce(csrfAnswer()).mockResolvedValueOnce(refusal)
		);
		const key = await keyOf(t, ['workspace:write']);
		const refused = await change(t, key, 'workspace.create_push_keys');
		expect(refused.content[0]?.text).toBe('Bad value [hidden]');
	});

	it('says so when the web server cannot be reached', async () => {
		const { t } = await setup();
		vi.stubEnv('SITE_URL', 'http://localhost:3000');
		vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new TypeError('refused')));
		const key = await keyOf(t, ['workspace:write']);
		const refused = await change(t, key, 'workspace.create_push_keys');
		expect(refused.content[0]?.text).toContain('SITE_URL');
	});
});

describe('a key made in the app', () => {
	it('records its creator', async () => {
		const { t, organizationId } = await setup();
		const asAdmin = t.withIdentity({ subject: ADMIN, activeOrganizationId: organizationId });
		const { keyId } = await asAdmin.mutation(api.auth.apiKeys.create, {
			name: 'Agent',
			scopes: ['workspace:read'],
		});
		expect((await t.run(async (ctx) => ctx.db.get(keyId)))?.createdByUserId).toBe(ADMIN);
	});
});
