import { describe, expect, it } from 'vitest';
import { ADMIN_SCOPES, ENDPOINT_SCOPES } from '../../../../api/convex/auth/apiScopes';
import { API_ACCESS_GROUPS, API_KEY_PURPOSE_SCOPES, grantedAccess } from '../apiKeyAccess';

const offered = API_ACCESS_GROUPS.flatMap((group) => group.rows).flatMap((row) =>
	row.scopes.map(({ scope }) => scope)
);

describe('API key access', () => {
	it('offers every scope a standalone key can hold, once', () => {
		expect([...offered].sort()).toEqual([...ENDPOINT_SCOPES, ...ADMIN_SCOPES].sort());
	});

	it('gives each purpose known scopes, and an agent nothing that reaches a recipient', () => {
		for (const scopes of Object.values(API_KEY_PURPOSE_SCOPES)) {
			expect(offered).toEqual(expect.arrayContaining([...scopes]));
		}
		expect(API_KEY_PURPOSE_SCOPES.agent).not.toContain('templates:publish');
		expect(API_KEY_PURPOSE_SCOPES.agent).not.toContain('transactional:send');
		expect(API_KEY_PURPOSE_SCOPES.manage).toEqual(expect.arrayContaining([...ADMIN_SCOPES]));
	});

	it('names what a set of scopes reaches', () => {
		expect(
			grantedAccess(['topics:read', 'templates:write']).map((row) => [
				row.key,
				row.scopes.map(({ verb }) => verb),
			])
		).toEqual([
			['templates', ['write']],
			['topics', ['read']],
		]);
	});
});
