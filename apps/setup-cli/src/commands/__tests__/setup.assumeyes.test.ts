import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Regression test for `headless-assumeyes`: the documented headless install
 * (`curl … | OWLAT_ASSUME_YES=1 bash`) used to HANG because the terminal wizard
 * still issued interactive clack prompts that never resolve in a non-TTY. The
 * fix routes `--assume-yes` through `buildAssumeYesConfig` (defaults + env) and
 * `buildSetupFromConfig`, with no prompt.
 *
 * Every clack PROMPT is mocked to throw, so if any prompt is ever invoked the
 * thrown error fails the test (in addition to the explicit `not.toHaveBeenCalled`
 * assertions). The non-prompt helpers (`intro`/`outro`/`log`/`isCancel`) are
 * harmless stubs. `saveFlagState` is stubbed because it uses the Bun runtime,
 * which is unavailable under the vitest/node environment.
 */

vi.mock('@clack/prompts', () => {
	const promptThrew = (name: string) =>
		vi.fn(() => {
			throw new Error(`interactive ${name}() prompt was invoked in assumeYes mode`);
		});
	return {
		intro: vi.fn(),
		outro: vi.fn(),
		log: { info: vi.fn(), success: vi.fn(), error: vi.fn(), warn: vi.fn() },
		isCancel: vi.fn(() => false),
		select: promptThrew('select'),
		multiselect: promptThrew('multiselect'),
		text: promptThrew('text'),
		password: promptThrew('password'),
		confirm: promptThrew('confirm'),
		group: promptThrew('group'),
	};
});

vi.mock('../../lib/flagState', () => ({
	saveFlagState: vi.fn(async () => {}),
}));

vi.mock('../setupSendingCheck', () => ({ checkSendingBeforeChoice: vi.fn() }));

import * as clack from '@clack/prompts';
import { checkSendingBeforeChoice } from '../setupSendingCheck';
import { saveFlagState } from '../../lib/flagState';
import { runSetup } from '../setup';
import { assumeYesAdminFromEnv, buildAssumeYesConfig } from '../setupNonInteractive';
import { parseSetupConfig } from '../../lib/setupConfig';
import { readEnv } from '../../lib/env';

const ENV_KEYS = [
	'OWLAT_DEPLOYMENT_MODE',
	'OWLAT_ADMIN_EMAIL',
	'OWLAT_ADMIN_NAME',
	'OWLAT_ADMIN_PASSWORD',
	'EMAIL_PROVIDER',
	'RESEND_API_KEY',
	'AWS_SES_REGION',
	'AWS_SES_ACCESS_KEY_ID',
	'AWS_SES_SECRET_ACCESS_KEY',
	'EMAILIT_API_KEY',
	'SMTP_RELAY_HOST',
	'SMTP_RELAY_PORT',
	'SMTP_RELAY_SECURE',
	'SMTP_RELAY_USERNAME',
	'SMTP_RELAY_PASSWORD',
	'OUTBOUND_TLS_MODE',
	'LLM_PROVIDER',
	'LLM_API_KEY',
	'EHLO_HOSTNAME',
	'RETURN_PATH_DOMAIN',
	'DEFAULT_FROM_EMAIL',
	'DEFAULT_FROM_NAME',
];

/** The two answers the built-in mail server cannot do without. */
function stubMailIdentity() {
	process.env['EHLO_HOSTNAME'] = 'mail.example.com';
	process.env['RETURN_PATH_DOMAIN'] = 'bounces.example.com';
}

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
	vi.clearAllMocks();
	savedEnv = {};
	for (const k of ENV_KEYS) {
		savedEnv[k] = process.env[k];
		delete process.env[k];
	}
});

afterEach(() => {
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
});

function noPromptCalled() {
	expect(clack.select).not.toHaveBeenCalled();
	expect(clack.multiselect).not.toHaveBeenCalled();
	expect(clack.text).not.toHaveBeenCalled();
	expect(clack.password).not.toHaveBeenCalled();
	expect(clack.confirm).not.toHaveBeenCalled();
	expect(clack.group).not.toHaveBeenCalled();
}

describe('buildAssumeYesConfig', () => {
	beforeEach(stubMailIdentity);

	it('returns a complete, valid SetupConfig from defaults (selfhost + MTA) with no prompt', () => {
		const config = buildAssumeYesConfig({});

		expect(config.version).toBe(1);
		expect(config.deploymentMode).toBe('selfhost');
		expect(config.sending).toEqual({ provider: 'mta' });
		expect(config.admin.email).toBe('dev@example.com');
		expect(config.admin.name).toBe('Dev Admin');
		// The historical hardcoded default (`devpassword12345`) is public
		// knowledge, so an unattended install must never provision it. The
		// generated fallback must be strong enough to stand as a real credential.
		expect(config.admin.password).not.toBe('devpassword12345');
		expect(config.admin.password).toMatch(/^[A-Za-z0-9]{20,}$/);

		// The default-feature pack enables campaigns/transactional, so a delivery
		// provider is mandatory — `parseSetupConfig` re-validates that invariant and
		// every field shape, proving the produced config is genuinely deployable.
		expect(() => parseSetupConfig(config)).not.toThrow();
		noPromptCalled();
	});

	it('takes the sending identity from the environment, or from the existing .env', () => {
		expect(buildAssumeYesConfig({}).domain).toEqual({
			ehloHostname: 'mail.example.com',
			bounceDomain: 'bounces.example.com',
		});
		delete process.env['EHLO_HOSTNAME'];
		delete process.env['RETURN_PATH_DOMAIN'];
		expect(
			buildAssumeYesConfig({
				EHLO_HOSTNAME: 'mx.example.org',
				RETURN_PATH_DOMAIN: 'rp.example.org',
			}).domain
		).toEqual({ ehloHostname: 'mx.example.org', bounceDomain: 'rp.example.org' });
	});

	it('refuses the built-in mail server without its sending identity, naming what is missing', () => {
		delete process.env['EHLO_HOSTNAME'];
		delete process.env['RETURN_PATH_DOMAIN'];
		expect(() => buildAssumeYesConfig({})).toThrow(/EHLO_HOSTNAME and RETURN_PATH_DOMAIN/);
		process.env['EHLO_HOSTNAME'] = 'mail.example.com';
		expect(() => buildAssumeYesConfig({})).toThrow(/RETURN_PATH_DOMAIN/);
		expect(() => buildAssumeYesConfig({})).toThrow(/needs RETURN_PATH_DOMAIN:/);
		noPromptCalled();
	});

	it('needs no sending identity for a third-party provider', () => {
		delete process.env['EHLO_HOSTNAME'];
		delete process.env['RETURN_PATH_DOMAIN'];
		process.env['EMAIL_PROVIDER'] = 'resend';
		process.env['RESEND_API_KEY'] = 're_test_key';
		expect(buildAssumeYesConfig({}).domain).toBeUndefined();
	});

	it('honors OWLAT_DEPLOYMENT_MODE and OWLAT_ADMIN_* overrides from the environment', () => {
		process.env['OWLAT_DEPLOYMENT_MODE'] = 'dev';
		process.env['OWLAT_ADMIN_EMAIL'] = 'ops@acme.test';
		process.env['OWLAT_ADMIN_NAME'] = 'Ops';
		process.env['OWLAT_ADMIN_PASSWORD'] = 'correct horse battery staple';

		const config = buildAssumeYesConfig({});
		expect(config.deploymentMode).toBe('dev');
		expect(config.admin.email).toBe('ops@acme.test');
		expect(config.admin.name).toBe('Ops');
		expect(config.admin.password).toBe('correct horse battery staple');
		noPromptCalled();
	});

	it('gives quickstart the same OWLAT_ADMIN_* answers for the account it creates', () => {
		expect(assumeYesAdminFromEnv()).toEqual({});
		process.env['OWLAT_ADMIN_EMAIL'] = 'ops@acme.test';
		process.env['OWLAT_ADMIN_PASSWORD'] = 'correct horse battery staple';
		expect(assumeYesAdminFromEnv()).toEqual({
			email: 'ops@acme.test',
			password: 'correct horse battery staple',
		});
	});

	it('selects a Resend provider when its key is present, else falls back to MTA', () => {
		process.env['EMAIL_PROVIDER'] = 'resend';
		process.env['RESEND_API_KEY'] = 're_test_key';
		expect(buildAssumeYesConfig({}).sending).toEqual({ provider: 'resend', apiKey: 're_test_key' });

		// Provider named but credential missing → safe MTA default, never a prompt.
		delete process.env['RESEND_API_KEY'];
		expect(buildAssumeYesConfig({}).sending).toEqual({ provider: 'mta' });
		noPromptCalled();
	});

	it('reads a provider already persisted in the existing .env on a re-run', () => {
		const config = buildAssumeYesConfig({
			EMAIL_PROVIDER: 'mta',
			OUTBOUND_TLS_MODE: 'require',
			OWLAT_DEPLOYMENT_MODE: 'selfhost',
		});
		expect(config.sending).toEqual({ provider: 'mta', outboundTlsMode: 'require' });
		expect(config.deploymentMode).toBe('selfhost');
	});

	it('selects an SMTP relay or Emailit when their credentials are present', () => {
		process.env['EMAIL_PROVIDER'] = 'smtp';
		process.env['SMTP_RELAY_HOST'] = 'smtp.example.com';
		process.env['SMTP_RELAY_PORT'] = '2525';
		process.env['SMTP_RELAY_USERNAME'] = 'relay-user';
		process.env['SMTP_RELAY_PASSWORD'] = 'relay-pass';
		const smtp = buildAssumeYesConfig({});
		expect(smtp.sending).toEqual({
			provider: 'smtp',
			host: 'smtp.example.com',
			port: 2525,
			username: 'relay-user',
			password: 'relay-pass',
		});
		expect(() => parseSetupConfig(smtp)).not.toThrow();

		process.env['EMAIL_PROVIDER'] = 'emailit';
		process.env['EMAILIT_API_KEY'] = 'em_test';
		expect(buildAssumeYesConfig({}).sending).toEqual({ provider: 'emailit', apiKey: 'em_test' });
		noPromptCalled();
	});

	it('falls back to MTA when a relay credential is malformed or the kind is not configurable', () => {
		process.env['EMAIL_PROVIDER'] = 'smtp';
		process.env['SMTP_RELAY_HOST'] = 'smtp.example.com';
		process.env['SMTP_RELAY_PORT'] = 'not-a-port';
		process.env['SMTP_RELAY_USERNAME'] = 'relay-user';
		process.env['SMTP_RELAY_PASSWORD'] = 'relay-pass';
		expect(buildAssumeYesConfig({}).sending).toEqual({ provider: 'mta' });

		process.env['EMAIL_PROVIDER'] = 'mandrill';
		expect(buildAssumeYesConfig({}).sending).toEqual({ provider: 'mta' });
	});

	it('wires an AI provider only when fully specified in the environment', () => {
		expect(buildAssumeYesConfig({}).ai).toBeUndefined();

		process.env['LLM_PROVIDER'] = 'openrouter';
		process.env['LLM_API_KEY'] = 'sk-or-test';
		expect(buildAssumeYesConfig({}).ai).toEqual({ provider: 'openrouter', apiKey: 'sk-or-test' });
	});
});

describe('runSetup --assume-yes', () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'owlat-assumeyes-'));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	const opts = (owlatDir: string) => ({
		web: false,
		terminal: true,
		assumeYes: true,
		owlatDir,
		positional: [] as string[],
	});

	it('completes without invoking any prompt and writes a deployable .env', async () => {
		stubMailIdentity();
		const code = await runSetup(opts(dir));

		expect(code).toBe(0);
		noPromptCalled();
		// An unattended install makes no choice the network check could inform.
		expect(checkSendingBeforeChoice).not.toHaveBeenCalled();
		expect(saveFlagState).toHaveBeenCalledTimes(1);

		const env = await readEnv(join(dir, '.env'));
		expect(env['EMAIL_PROVIDER']).toBe('mta');
		expect(env['OWLAT_DEPLOYMENT_MODE']).toBe('selfhost');
		// Generated secrets + deployment defaults are present, i.e. the produced
		// config is genuinely deployable, not just prompt-free.
		expect(env['INSTANCE_SECRET']).toBeTruthy();
		expect(env['SITE_URL']).toBe('http://localhost:3000');
		expect(env['COMPOSE_PROFILES']).toBeDefined();
		// The same sending identity and system From the other setup paths write.
		expect(env['EHLO_HOSTNAME']).toBe('mail.example.com');
		expect(env['RETURN_PATH_DOMAIN']).toBe('bounces.example.com');
		expect(env['DEFAULT_FROM_EMAIL']).toBe('noreply@mail.example.com');
		expect(env['DEFAULT_FROM_DOMAIN']).toBe('mail.example.com');
		expect(env['DEFAULT_FROM_NAME']).toBe('Owlat');
	});

	it('keeps a system From address given in the environment', async () => {
		stubMailIdentity();
		process.env['DEFAULT_FROM_EMAIL'] = 'system@example.com';
		expect(await runSetup(opts(dir))).toBe(0);
		const env = await readEnv(join(dir, '.env'));
		expect(env['DEFAULT_FROM_EMAIL']).toBe('system@example.com');
		expect(env['DEFAULT_FROM_DOMAIN']).toBe('example.com');
	});

	it('writes nothing and names the missing answers when the mail identity is not given', async () => {
		expect(await runSetup(opts(dir))).toBe(1);
		expect(clack.log.error).toHaveBeenCalledWith(
			expect.stringContaining('EHLO_HOSTNAME and RETURN_PATH_DOMAIN')
		);
		expect(await readEnv(join(dir, '.env'))).toEqual({});
		noPromptCalled();
	});
});
