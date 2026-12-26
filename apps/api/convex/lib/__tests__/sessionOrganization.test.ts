import { describe, it, expect } from 'vitest';
import { hasPermission } from '../sessionOrganization';
import type { Permission } from '../sessionOrganization';

const ALL_PERMISSIONS: Permission[] = [
	'campaigns:send',
	'campaigns:manage',
	'campaigns:schedule',
	'templates:manage',
	'automations:manage',
	'topics:manage',
	'segments:manage',
	'media:manage',
	'shareLinks:manage',
	'imports:manage',
	'contacts:manage',
	'contacts:annotate',
	'organization:manage',
	'settings:manage',
	'organization:delete',
	'emails:test',
];

const OWNER_ONLY: ReadonlySet<Permission> = new Set(['organization:delete']);
const PUBLIC_PERMISSIONS: Permission[] = ['emails:test'];
// Editors run the marketing send pipeline end-to-end (2026-07-10 experience
// plan, decision 8) now that the curated-sender guardrail exists. This is the
// EXACT set d4 widens to editors — nothing else. Curating the sender list, the
// custom-sender toggle, contacts, domains, delivery, team, topics, and every
// other admin surface stay admin-only (asserted by the editor-floor test below).
const EDITOR_CAMPAIGN_PERMISSIONS: Permission[] = [
	'campaigns:send',
	'campaigns:manage',
	'campaigns:schedule',
];
// Everything an editor may do: the public member permissions plus the campaign
// pipeline. Any permission NOT in this set must be denied to editors.
const EDITOR_ALLOWED: ReadonlySet<Permission> = new Set([
	...PUBLIC_PERMISSIONS,
	...EDITOR_CAMPAIGN_PERMISSIONS,
	'contacts:annotate',
]);

describe('hasPermission', () => {
	it('owner has every permission', () => {
		for (const perm of ALL_PERMISSIONS) {
			expect(hasPermission('owner', perm)).toBe(true);
		}
	});

	it('admin has all permissions except owner-only ones', () => {
		for (const perm of ALL_PERMISSIONS) {
			const expected = !OWNER_ONLY.has(perm);
			expect(hasPermission('admin', perm)).toBe(expected);
		}
	});

	it('editor has exactly the public + campaign-pipeline permissions and nothing more', () => {
		for (const perm of ALL_PERMISSIONS) {
			const expected = EDITOR_ALLOWED.has(perm);
			expect(hasPermission('editor', perm)).toBe(expected);
		}
	});
});
