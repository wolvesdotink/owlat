import { describe, it, expect } from 'vitest';
import type { ActionCtx } from '../../_generated/server';
import { createAuthOptions } from '../auth';

/**
 * The desktop "connect an existing server" handshake calls two fixed paths:
 * `/one-time-token/generate` (from the browser page) and
 * `/cross-domain/one-time-token/verify` (from the app). BetterAuth merges plugin
 * endpoints by key with later plugins winning, so a plugin that reuses a key
 * drops a route from the router and every desktop connect ends in an empty 404.
 *
 * The ctx is never touched (only the static plugin list is read), so a bare
 * cast is sufficient — same contract as authOptionsSecret.test.ts.
 */
const ctx = {} as ActionCtx;

type PluginWithEndpoints = {
	id: string;
	endpoints?: Record<string, { path?: string }>;
};

/** Mirror BetterAuth's merge: last plugin defining a key wins. */
function mergedEndpointPaths(plugins: PluginWithEndpoints[]): (string | undefined)[] {
	const merged: Record<string, string | undefined> = {};
	for (const plugin of plugins) {
		for (const [key, endpoint] of Object.entries(plugin.endpoints ?? {})) {
			merged[key] = endpoint.path;
		}
	}
	return Object.values(merged);
}

describe('desktop connect routes', () => {
	it('survive the plugin endpoint merge', () => {
		const paths = mergedEndpointPaths(
			(createAuthOptions(ctx).plugins ?? []) as PluginWithEndpoints[]
		);
		expect(paths).toContain('/one-time-token/generate');
		expect(paths).toContain('/cross-domain/one-time-token/verify');
	});
});
