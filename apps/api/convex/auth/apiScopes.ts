/**
 * API-key scopes — the permission vocabulary for the public v1 HTTP API and
 * (Tier 2) for plugin-bound connected-app keys.
 *
 * Each scope gates one resource × action. A key carries a subset of these in
 * its `scopes` column; the v1 handlers call `requireScope` to enforce them.
 * Key creation requires an explicit, non-empty scope list (see
 * `auth/apiKeys.ts:create`) — keys are least-privilege by construction, not
 * all-access by default. Legacy rows with an absent `scopes` field are deny-all
 * at enforcement (`key.scopes ?? []`).
 *
 * The scope string doubles as the plugin-capability string for API access: a
 * key bound to a plugin (`apiKeys.pluginId`) may only carry a scope the plugin
 * *declared* in its manifest capabilities AND the operator *granted*. Grants
 * can only restrict the manifest, never widen it, and the effective scope set
 * is re-derived on every request so disabling the plugin or revoking the grant
 * takes effect immediately (see `plugins/apiKeyBinding.ts`).
 *
 * The vocabulary is partitioned in three:
 *
 * - `ENDPOINT_SCOPES` — one scope per real v1 HTTP endpoint. These are the only
 *   scopes a standalone (operator-managed, unbound) key may carry. `contacts:*`,
 *   `topics:*` and `campaigns:read` also serve as connected-app capabilities.
 *   `templates:write` prepares content and `templates:publish` puts it live or
 *   changes what is live, so a key without the second can only draft.
 * - `TIER2_ONLY_SCOPES` — the expanded Tier-2 vocabulary from the plugin-platform
 *   roadmap (break 06): the capability surface connected apps request *only* via
 *   plugin-bound keys. These have no standalone-key meaning; a key must be bound
 *   to a plugin (manifest ceiling + operator grant) to carry any of them, so
 *   `create` rejects them on an unbound key (fail closed at mint).
 * - `ADMIN_SCOPES` — what a standalone key may do in the settings through the
 *   workspace MCP server (`agentAccess/`), one read and one write scope per
 *   area. Such a call runs as the person who created the key. `secrets:write`
 *   is needed on top of the area's scope to set a credential; no scope reads
 *   one. A plugin can never hold them.
 */

/** Scopes backed by a real v1 HTTP endpoint; usable on standalone keys. */
export const ENDPOINT_SCOPES = [
	'contacts:read',
	'contacts:write',
	'events:write',
	'transactional:send',
	'topics:write',
	'topics:read',
	'status:read',
	'templates:read',
	'templates:write',
	'templates:publish',
	'campaigns:read',
	'campaigns:write',
	'media:read',
	'media:write',
	'brand-kit:read',
	'brand-kit:write',
	'domains:verify',
] as const;

/**
 * Connected-app capability vocabulary reachable ONLY through a plugin-bound key.
 * Never valid on a standalone key.
 */
export const TIER2_ONLY_SCOPES = [
	'mail:read',
	'knowledge:read',
	'webhooks:manage',
	'plugin-storage:read',
	'plugin-storage:write',
] as const;

/** Settings access through the workspace MCP server. Never valid on a plugin-bound key. */
export const ADMIN_SCOPES = [
	'workspace:read',
	'workspace:write',
	'delivery:read',
	'delivery:write',
	'audience:read',
	'audience:write',
	'marketing:read',
	'marketing:write',
	'ai:read',
	'ai:write',
	'integrations:read',
	'integrations:write',
	'mailboxes:read',
	'mailboxes:write',
	'inbox:read',
	'inbox:write',
	'reports:read',
	'system:read',
	'system:write',
	'secrets:write',
] as const;

export const API_SCOPES = [...ENDPOINT_SCOPES, ...TIER2_ONLY_SCOPES, ...ADMIN_SCOPES] as const;

export type ApiScope = (typeof API_SCOPES)[number];

const API_SCOPE_SET: ReadonlySet<string> = new Set(API_SCOPES);
const TIER2_ONLY_SCOPE_SET: ReadonlySet<string> = new Set(TIER2_ONLY_SCOPES);
const ADMIN_SCOPE_SET: ReadonlySet<string> = new Set(ADMIN_SCOPES);

/** True iff `value` is a known API scope. */
export function isApiScope(value: string): value is ApiScope {
	return API_SCOPE_SET.has(value);
}

/**
 * True iff `value` is a Tier-2-only scope — one that has no standalone-key
 * meaning and may appear only on a plugin-bound key.
 */
export function isTier2OnlyScope(value: string): value is (typeof TIER2_ONLY_SCOPES)[number] {
	return TIER2_ONLY_SCOPE_SET.has(value);
}

/** True iff `value` reaches the settings, which only a standalone key may do. */
export function isAdminScope(value: string): value is (typeof ADMIN_SCOPES)[number] {
	return ADMIN_SCOPE_SET.has(value);
}

/**
 * Filter a requested scope list down to the Tier-2-only scopes it contains.
 * Used at creation time to reject connected-app scopes on an unbound key.
 */
export function tier2OnlyScopes(scopes: readonly string[]): string[] {
	return scopes.filter(isTier2OnlyScope);
}

/**
 * Validate a requested scope list against the vocabulary. Returns the unknown
 * scopes (empty array ⇒ all valid). Used at key-creation time to reject typos.
 */
export function unknownScopes(scopes: readonly string[]): string[] {
	return scopes.filter((s) => !isApiScope(s));
}

/**
 * The scopes a key row stores, as they are to be read. A key made before
 * publishing had its own scope could publish with `templates:write`, so it
 * reads as holding `templates:publish` too. Every key made since carries
 * `hasPublishScopeChoice`: leaving `templates:publish` out of it was a decision.
 */
export function storedKeyScopes(key: {
	scopes?: readonly string[];
	hasPublishScopeChoice?: boolean;
}): string[] {
	const scopes = [...(key.scopes ?? [])];
	if (
		key.hasPublishScopeChoice !== true &&
		scopes.includes('templates:write') &&
		!scopes.includes('templates:publish')
	) {
		scopes.push('templates:publish' satisfies ApiScope);
	}
	return scopes;
}
