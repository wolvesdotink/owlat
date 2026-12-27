import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { callUpdater } = vi.hoisted(() => ({ callUpdater: vi.fn() }));
vi.mock('../updater', () => ({ callUpdater }));

const dir = mkdtempSync(join(tmpdir(), 'owlat-server-env-'));
vi.stubEnv('OWLAT_DIR', dir);
const { applyServerEnv } = await import('../serverEnv');

const envPath = join(dir, '.env');
const CHANGE = { MANDRILL_API_KEY: 'md-1' };
const answer = (status: number, body: unknown = {}) =>
	callUpdater.mockResolvedValue(new Response(JSON.stringify(body), { status }));

beforeEach(() => {
	callUpdater.mockReset();
	vi.stubEnv('INSTANCE_SECRET', 'secret');
});
afterEach(() => rmSync(envPath, { force: true }));

describe('applyServerEnv on a standard install', () => {
	it('asks the updater, which holds .env', async () => {
		answer(200, { success: true, live: true });
		await expect(applyServerEnv(CHANGE)).resolves.toEqual({ ok: true, live: true });
		const [path, secret, init] = callUpdater.mock.calls[0]!;
		expect([path, secret]).toEqual(['/apply-env', 'secret']);
		expect(JSON.parse(init.body)).toEqual({ changes: CHANGE });
	});

	it('passes on that the mail server still has the old value', async () => {
		answer(200, { success: true, live: true, mtaPending: true });
		await expect(applyServerEnv(CHANGE)).resolves.toEqual({
			ok: true,
			live: true,
			mtaPending: true,
		});
	});

	it('is unavailable without .env and an instance secret, and writes no new file', async () => {
		vi.stubEnv('INSTANCE_SECRET', '');
		await expect(applyServerEnv(CHANGE)).resolves.toMatchObject({ reason: 'unavailable' });
		expect(existsSync(envPath)).toBe(false);
	});

	it.each([
		[404, 'unavailable'],
		[409, 'busy'],
		[500, 'failed'],
	])('reads a %i as "%s"', async (status, reason) => {
		answer(status, { error: 'why' });
		await expect(applyServerEnv(CHANGE)).resolves.toEqual({ ok: false, reason, detail: 'why' });
	});

	it('is unavailable without an updater', async () => {
		callUpdater.mockRejectedValue(new Error('getaddrinfo ENOTFOUND updater'));
		await expect(applyServerEnv(CHANGE)).resolves.toMatchObject({ reason: 'unavailable' });
	});

	it('does not call a timeout unavailable: the change may have been made', async () => {
		callUpdater.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
		await expect(applyServerEnv(CHANGE)).resolves.toMatchObject({ reason: 'failed' });
	});
});

describe('applyServerEnv with .env mounted', () => {
	it('writes the file itself, and says the mail server still has the old value', async () => {
		writeFileSync(envPath, 'FOO=bar\n');
		await expect(applyServerEnv({ EHLO_HOSTNAMES: '{}' })).resolves.toEqual({
			ok: true,
			live: true,
			mtaPending: true,
		});
		expect(callUpdater).not.toHaveBeenCalled();
		expect(readFileSync(envPath, 'utf-8')).toContain('EHLO_HOSTNAMES');
	});
});
