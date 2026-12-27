import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyEnvChange } from '../applyEnvChange';

const envPath = join(mkdtempSync(join(tmpdir(), 'owlat-env-change-')), '.env');
const INITIAL = [
	'# managed by owlat',
	`INSTANCE_SECRET=${'a'.repeat(64)}`,
	'CONVEX_ADMIN_KEY=convex-self-hosted|key',
	'MTA_DMARC_RUA=old@example.com',
	'',
].join('\n');

const fetchImpl = vi.fn<typeof fetch>();
const pushed = () =>
	fetchImpl.mock.calls.flatMap(([, init]) => {
		const { changes } = JSON.parse(String(init?.body)) as {
			changes: { name: string; value?: string }[];
		};
		return changes.map(({ name, value }) => [name, value]);
	});
const apply = (changes: Record<string, string>) =>
	applyEnvChange({ envPath, adminUrl: 'http://convex:3210', changes, fetchImpl });

beforeEach(() => {
	rmSync(envPath, { recursive: true, force: true });
	writeFileSync(envPath, INITIAL);
	fetchImpl.mockReset().mockImplementation(async () => new Response(null, { status: 200 }));
});

describe('applyEnvChange', () => {
	describe('for sending pools, which the mail server reads from .env', () => {
		const env = `${INITIAL}IP_POOLS_TRANSACTIONAL=203.0.113.10\nIP_POOLS_CAMPAIGN=203.0.113.11\n`;
		const wanted = { IP_POOLS_CAMPAIGN: '203.0.113.12' };
		beforeEach(() => writeFileSync(envPath, env));

		it('tells Convex nothing when .env cannot be written', async () => {
			// A line break is one thing the writer refuses.
			const result = await apply({ ...wanted, MTA_DMARC_RUA: 'a@example.com\nB=1' });
			expect(result).toMatchObject({ ok: false, stage: 'write' });
			expect(fetchImpl).not.toHaveBeenCalled();
			expect(readFileSync(envPath, 'utf-8')).toBe(env);
		});

		it('puts .env back when Convex refuses the push', async () => {
			fetchImpl.mockImplementation(async () => new Response('no', { status: 500 }));
			expect(await apply(wanted)).toMatchObject({ ok: false, stage: 'push' });
			const saved = readFileSync(envPath, 'utf-8');
			expect(saved).toMatch(/^IP_POOLS_CAMPAIGN=203\.0\.113\.11$/m);
			expect(saved).toContain('CONVEX_ADMIN_KEY=convex-self-hosted|key');
		});

		it('says the deployment is behind when .env cannot be put back either', async () => {
			fetchImpl.mockImplementation(async () => {
				rmSync(envPath);
				mkdirSync(envPath);
				return new Response('no', { status: 500 });
			});
			expect(await apply(wanted)).toEqual({ ok: true, live: false, mtaChanged: true });
		});
	});

	it('pushes the runtime and plugin variables, and saves everything', async () => {
		const result = await apply({
			MANDRILL_API_KEY: 'md-1',
			PLUGIN_ACME_KEY: 'p-1',
			EHLO_HOSTNAMES: '{"203.0.113.11":"mail2.example.com"}',
		});
		expect(result).toEqual({ ok: true, live: true, mtaChanged: true });
		expect(pushed()).toEqual([
			['MANDRILL_API_KEY', 'md-1'],
			['PLUGIN_ACME_KEY', 'p-1'],
		]);
		const saved = readFileSync(envPath, 'utf-8');
		expect(saved).toContain('MANDRILL_API_KEY=md-1');
		expect(saved).toContain('PLUGIN_ACME_KEY=p-1');
		expect(saved).toContain('mail2.example.com');
		expect(saved).toContain('INSTANCE_SECRET=');
	});

	it('removes a variable for an empty value, in both places', async () => {
		await apply({ MTA_DMARC_RUA: '' });
		expect(pushed()).toEqual([['MTA_DMARC_RUA', undefined]]);
		expect(readFileSync(envPath, 'utf-8')).not.toMatch(/^MTA_DMARC_RUA=./m);
	});

	it('does not report the mail server for a value it already has', async () => {
		expect(await apply({ OUTBOUND_TLS_MODE: '', MANDRILL_API_KEY: 'md-1' })).toEqual({
			ok: true,
			live: true,
		});
	});

	it('leaves .env alone when Convex refuses the push', async () => {
		fetchImpl.mockImplementation(async () => new Response('no', { status: 500 }));
		expect(await apply({ MANDRILL_API_KEY: 'md-1' })).toMatchObject({ ok: false, stage: 'push' });
		expect(readFileSync(envPath, 'utf-8')).toBe(INITIAL);
	});

	it('saves without claiming to be live when there is no admin key', async () => {
		writeFileSync(envPath, 'EMAIL_PROVIDER=mta\n');
		expect(await apply({ MANDRILL_API_KEY: 'md-1' })).toEqual({ ok: true, live: false });
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(readFileSync(envPath, 'utf-8')).toContain('MANDRILL_API_KEY=md-1');
	});

	it('seals the relay password in the file and pushes the working one', async () => {
		await apply({ SMTP_RELAY_PASSWORD: 'relay-secret' });
		expect(pushed()).toEqual([['SMTP_RELAY_PASSWORD', 'relay-secret']]);
		expect(readFileSync(envPath, 'utf-8')).not.toContain('relay-secret');
	});

	it('changes nothing when .env cannot be read', async () => {
		const result = await applyEnvChange({
			envPath: join(envPath, '..'),
			adminUrl: 'http://convex:3210',
			changes: { MANDRILL_API_KEY: 'md-1' },
			fetchImpl,
		});
		expect(result).toMatchObject({ ok: false, stage: 'write' });
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it('tells Convex about both pools when one of them changes', async () => {
		writeFileSync(
			envPath,
			`${INITIAL}IP_POOLS_TRANSACTIONAL=203.0.113.10\nIP_POOLS_CAMPAIGN=203.0.113.11\n`
		);
		const campaign = '203.0.113.11,203.0.113.12';
		expect(await apply({ IP_POOLS_CAMPAIGN: campaign })).toEqual({
			ok: true,
			live: true,
			mtaChanged: true,
		});
		expect(pushed()).toEqual([['MTA_IP_POOLS', '203.0.113.10,203.0.113.11,203.0.113.12']]);
		expect(readFileSync(envPath, 'utf-8')).toContain(campaign);
	});

	it.each([
		['an address that is not one', '203.0.113.300', /not a valid bare IP/],
		['an empty pool', '', /at least one IP/],
		['IPv6 while it is switched off', '203.0.113.11,2001:db8::11', /MTA_IPV6_ENABLED/],
	])(
		'changes nothing for a pool the mail server would not start with: %s',
		async (_, pool, why) => {
			const env = `${INITIAL}IP_POOLS_TRANSACTIONAL=203.0.113.10\nIP_POOLS_CAMPAIGN=203.0.113.11\n`;
			writeFileSync(envPath, env);
			expect(await apply({ IP_POOLS_CAMPAIGN: pool })).toEqual({
				ok: false,
				stage: 'refused',
				reason: expect.stringMatching(why),
			});
			expect(fetchImpl).not.toHaveBeenCalled();
			expect(readFileSync(envPath, 'utf-8')).toBe(env);
		}
	);
});
