import { beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonRequestEvent } from '../../../__tests__/nitro';

/**
 * The two routes that write environment variables for the settings forms: who
 * may call them, which variables they take, and what they refuse to do.
 */

const mocks = vi.hoisted(() => ({
	requireOrgAdmin: vi.fn(),
	requirePlatformAdmin: vi.fn(),
	applyServerEnv: vi.fn(),
	query: vi.fn(),
}));
vi.mock('~~/server/utils/requireOrgAdmin', () => ({ requireOrgAdmin: mocks.requireOrgAdmin }));
vi.mock('~~/server/utils/requireAdmin', () => ({
	requirePlatformAdmin: mocks.requirePlatformAdmin,
}));
vi.mock('~~/server/utils/serverEnv', () => ({ applyServerEnv: mocks.applyServerEnv }));

const forbidden = Object.assign(new Error('forbidden'), { statusCode: 403 });

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.requireOrgAdmin.mockResolvedValue({ query: mocks.query });
	mocks.applyServerEnv.mockResolvedValue({ ok: true, live: true });
	vi.stubGlobal('defineEventHandler', <T>(handler: T) => handler);
	vi.stubGlobal('createError', (opts: { statusCode: number; message: string }) =>
		Object.assign(new Error(opts.message), { statusCode: opts.statusCode })
	);
});

type Handler = (event: unknown) => Promise<unknown>;
async function saveSettings(values: unknown) {
	const mod = await import('../server-settings.post');
	return (mod.default as unknown as Handler)(jsonRequestEvent({ values }));
}
async function createPushKeys() {
	const mod = await import('../push-keys.post');
	return (mod.default as unknown as Handler)(jsonRequestEvent({}));
}

describe('POST /api/system/server-settings', () => {
	it('saves the values and passes the outcome on', async () => {
		const values = { MANDRILL_API_KEY: 'md-1', PLUGIN_ACME_KEY: 'p-1' };
		await expect(saveSettings(values)).resolves.toEqual({ ok: true, live: true });
		expect(mocks.applyServerEnv).toHaveBeenCalledWith(values);
		expect(mocks.requirePlatformAdmin).not.toHaveBeenCalled();
	});

	it('needs an admin', async () => {
		mocks.requireOrgAdmin.mockRejectedValue(forbidden);
		await expect(saveSettings({ MANDRILL_API_KEY: 'md-1' })).rejects.toBe(forbidden);
		expect(mocks.applyServerEnv).not.toHaveBeenCalled();
	});

	it.each([
		{ EHLO_HOSTNAMES: '{"203.0.113.11":"mail2.example.com"}' },
		{ IP_POOLS_TRANSACTIONAL: '203.0.113.10', IP_POOLS_CAMPAIGN: '203.0.113.11' },
	])('needs a platform admin for %o, which restarts the mail server', async (values) => {
		mocks.requirePlatformAdmin.mockRejectedValue(forbidden);
		await expect(saveSettings(values)).rejects.toBe(forbidden);
		expect(mocks.applyServerEnv).not.toHaveBeenCalled();
	});

	it.each([
		['nothing', {}],
		['a variable that is not on the list', { INSTANCE_SECRET: 'x' }],
		['the default provider, which has its own route', { EMAIL_PROVIDER: 'mta' }],
		['a line break', { MANDRILL_API_KEY: 'md-1\nINSTANCE_SECRET=x' }],
		['blanking a relay’s credentials', { MANDRILL_API_KEY: '' }],
		['an empty sending pool', { IP_POOLS_CAMPAIGN: ' ' }],
		['EHLO names the mail server would not start with', { EHLO_HOSTNAMES: '{"nope":1}' }],
	])('answers 400 to %s', async (_name, values) => {
		await expect(saveSettings(values)).rejects.toMatchObject({ statusCode: 400 });
		expect(mocks.applyServerEnv).not.toHaveBeenCalled();
	});

	it('removes an optional variable', async () => {
		await saveSettings({ MANDRILL_WEBHOOK_KEY: '', EHLO_HOSTNAMES: '' });
		expect(mocks.applyServerEnv).toHaveBeenCalledOnce();
	});
});

describe('POST /api/system/push-keys', () => {
	it('creates a pair on a server that has none', async () => {
		mocks.query.mockResolvedValue({ push: { isConfigured: false } });
		await expect(createPushKeys()).resolves.toEqual({ ok: true, live: true });
		expect(mocks.applyServerEnv).toHaveBeenCalledWith({
			VAPID_PUBLIC_KEY: expect.stringMatching(/^[\w-]{80,}$/),
			VAPID_PRIVATE_KEY: expect.stringMatching(/^[\w-]{40,}$/),
		});
	});

	it('never replaces a pair devices are subscribed with', async () => {
		mocks.query.mockResolvedValue({ push: { isConfigured: true } });
		await createPushKeys();
		expect(mocks.applyServerEnv).not.toHaveBeenCalled();
	});
});
