import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installNitroGlobals, jsonRequestEvent } from '../../../__tests__/nitro';

/** `POST /api/setup/sending-check`: the gate, and what reaches the shared check. */

const { runSendingPreflight } = vi.hoisted(() => ({ runSendingPreflight: vi.fn() }));
vi.mock('@owlat/shared/sendingPreflight', () => ({ runSendingPreflight }));

const requireSetupToken = vi.fn();
const REPORT = { recommendation: 'unknown' };

async function callRoute(body?: unknown): Promise<unknown> {
	const mod = await import('../sending-check.post');
	return (mod.default as unknown as (event: unknown) => Promise<unknown>)(jsonRequestEvent(body));
}

beforeEach(() => {
	process.env['OWLAT_SETUP_MODE'] = 'true';
	installNitroGlobals();
	requireSetupToken.mockReset();
	vi.stubGlobal('requireSetupToken', requireSetupToken);
	vi.stubGlobal('defineEventHandler', <T>(handler: T) => handler);
	runSendingPreflight.mockReset().mockResolvedValue(REPORT);
});

describe('POST /api/setup/sending-check', () => {
	it('refuses outside setup mode', async () => {
		process.env['OWLAT_SETUP_MODE'] = 'false';
		await expect(callRoute({})).rejects.toMatchObject({ statusCode: 403 });
		expect(runSendingPreflight).not.toHaveBeenCalled();
	});

	it('refuses a bad setup token before connecting anywhere', async () => {
		requireSetupToken.mockImplementation(() => {
			throw Object.assign(new Error('Invalid'), { statusCode: 401 });
		});
		await expect(callRoute({})).rejects.toMatchObject({ statusCode: 401 });
		expect(runSendingPreflight).not.toHaveBeenCalled();
	});

	it('checks the typed addresses and returns the report', async () => {
		await expect(callRoute({ ips: '192.0.2.10,192.0.2.11' })).resolves.toEqual(REPORT);
		expect(runSendingPreflight).toHaveBeenCalledWith(['192.0.2.10', '192.0.2.11']);
	});

	it('refuses a body that is not a list of addresses', async () => {
		await expect(callRoute({ ips: 42 })).rejects.toMatchObject({ statusCode: 400 });
		expect(runSendingPreflight).not.toHaveBeenCalled();
	});
});
