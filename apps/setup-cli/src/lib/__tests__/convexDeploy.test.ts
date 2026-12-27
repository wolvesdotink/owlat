import { describe, it, expect } from 'vitest';
import { isConvexRuntimeEnvKey } from '@owlat/shared/convexRuntimeEnv';
import { parseAdminKey, looksLikeRealAdminKey } from '../convexDeploy';
import { ensureSecrets } from '@owlat/shared/setupSecrets';

describe('parseAdminKey', () => {
	it('extracts a bare long token', () => {
		expect(parseAdminKey('  0123456789abcdef0123456789abcdef  ')).toBe(
			'0123456789abcdef0123456789abcdef'
		);
	});

	it('takes the LAST key-shaped token when several are printed', () => {
		const out =
			'noise short\nfirstkey_0123456789abcdef0\nconvex-self-hosted|finalkey0123456789abcdef';
		expect(parseAdminKey(out)).toBe('convex-self-hosted|finalkey0123456789abcdef');
	});

	it('returns null when there is no key-shaped token', () => {
		expect(parseAdminKey('error: backend not ready')).toBeNull();
		expect(parseAdminKey('')).toBeNull();
	});
});

describe('looksLikeRealAdminKey', () => {
	it('accepts a backend-issued key with a | separator', () => {
		expect(looksLikeRealAdminKey('convex-self-hosted|01ab23cd45ef67890123456789ab')).toBe(true);
	});

	it('rejects a fabricated random string (no separator)', () => {
		// A 48-char alnum string like the OLD ensureSecrets() produced.
		expect(looksLikeRealAdminKey('aB3kZ9qWeRtYuIoPaSdFgHjKlZxCvBnMqWeRtYuIoPaSdFgH')).toBe(false);
	});

	it('rejects undefined / short values', () => {
		expect(looksLikeRealAdminKey(undefined)).toBe(false);
		expect(looksLikeRealAdminKey('a|b')).toBe(false);
	});
});

describe('selectRuntimeEnvVars', () => {
	it('CONVEX_ADMIN_KEY / NUXT_PUBLIC_* / REDIS_* are not runtime keys', () => {
		expect(isConvexRuntimeEnvKey('CONVEX_ADMIN_KEY')).toBe(false);
		expect(isConvexRuntimeEnvKey('NUXT_PUBLIC_CONVEX_URL')).toBe(false);
		expect(isConvexRuntimeEnvKey('REDIS_PASSWORD')).toBe(false);
		// but the auth secret and dev-mode flag are:
		expect(isConvexRuntimeEnvKey('BETTER_AUTH_SECRET')).toBe(true);
		expect(isConvexRuntimeEnvKey('OWLAT_DEV_MODE')).toBe(true);
	});

	it('pushes the GitHub-webhook secret and LLM complexity-routing flag (regression: these had drifted out of the list)', () => {
		expect(isConvexRuntimeEnvKey('GITHUB_WEBHOOK_SECRET')).toBe(true);
		expect(isConvexRuntimeEnvKey('LLM_COMPLEXITY_ROUTING')).toBe(true);
	});
});

describe('ensureSecrets no longer fabricates the Convex admin key', () => {
	it('generates auth/instance/mta secrets but NOT CONVEX_ADMIN_KEY', () => {
		const out = ensureSecrets({});
		expect(out['BETTER_AUTH_SECRET']).toBeTruthy();
		expect(out['INSTANCE_SECRET']).toBeTruthy();
		// INSTANCE_SECRET MUST be hex — the self-hosted Convex backend
		// hex-decodes it on boot and crashes on a non-hex value.
		expect(out['INSTANCE_SECRET']).toMatch(/^[0-9a-f]{64}$/);
		expect(out['UNSUBSCRIBE_SECRET']).toBeTruthy();
		expect(out['MTA_API_KEY']).toMatch(/^mta_/);
		expect(out['MTA_WEBHOOK_SECRET']).toMatch(/^whsec_/);
		// The admin key must be minted by the backend, not fabricated:
		expect(out['CONVEX_ADMIN_KEY']).toBeUndefined();
	});
});
