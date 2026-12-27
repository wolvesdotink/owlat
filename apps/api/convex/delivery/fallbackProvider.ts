/**
 * The one setting "use this provider when our own server cannot send".
 *
 * A fallback lives on each message type's route. This applies one choice to all of
 * them and leaves alone every route where it would change more than that: a route
 * that starts at another provider on purpose, or that divides mail by shares.
 * The page is told which ones and why, and the route editor changes those.
 */

import { v } from 'convex/values';
import type { Doc } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { adminMutation } from '../lib/authedFunctions';
import { recordAuditLog } from '../lib/auditLog';
import { getOptional } from '../lib/env';
import { isSendProviderReady } from '../lib/sendProviders/capability';
import { isSendProviderKind } from '../lib/sendProviders/catalog';
import { isFallbackRelayEligible } from '../lib/sendProviders/fallbackEligibility';
import { OWN_ARM_TRANSPORT_KIND } from '../lib/sendProviders/strategies/adaptive_mix';
import { throwInvalidInput } from '../_utils/errors';
import { writeRoute } from './providerRoutes';

export type MessageType = Doc<'providerRoutes'>['messageType'];
export const MESSAGE_TYPES: readonly MessageType[] = ['transactional', 'campaign', 'automation'];

type StoredRoute = Pick<
	Doc<'providerRoutes'>,
	'strategy' | 'providers' | 'ipPool' | 'deliverabilityFallback'
>;
type Entry = StoredRoute['providers'][number];

/** Why a message type keeps its route as it is. */
export type FallbackSkipReason =
	/** Our own server is not on the route, or is not set up. */
	| 'no_own_server'
	/** Its mail goes to another provider first. */
	| 'relay_is_primary'
	/** It divides mail by weight, and the provider has none there yet. */
	| 'needs_weight'
	/** The ramp uses another provider. */
	| 'reference_differs';

type RouteChange = { readonly route: StoredRoute } | { readonly skip: FallbackSkipReason };

const isOwn = (entry: Entry) => entry.providerType === OWN_ARM_TRANSPORT_KIND;

function firstEnabled(route: StoredRoute): Entry | undefined {
	return route.providers.find((entry) => entry.isEnabled);
}

/** The route of one message type once `kind` is its fallback. Pure. */
export function withFallback(
	route: StoredRoute | null,
	kind: string,
	facts: { readonly isOwnServerReady: boolean; readonly defaultProvider: string | undefined }
): RouteChange {
	if (!facts.isOwnServerReady) return { skip: 'no_own_server' };
	const deliverabilityFallback = {
		isEnabled: true,
		relayProviderType: kind,
		isWarmupOverflowEnabled: true,
	};
	const enabled = (providerType: string): Entry => ({ providerType, isEnabled: true });
	if (route === null) {
		// Without a route the mail goes to the default provider. If that is a relay, a
		// new route would move all of it to our own server.
		if (facts.defaultProvider !== undefined && facts.defaultProvider !== OWN_ARM_TRANSPORT_KIND) {
			return { skip: 'relay_is_primary' };
		}
		return {
			route: {
				// Every message asks our own server first. `priority_failover` would pass it
				// over after a few failures, although the fallback already covers outages.
				strategy: 'single',
				providers: [enabled(OWN_ARM_TRANSPORT_KIND), enabled(kind)],
				deliverabilityFallback,
			},
		};
	}

	const own = route.providers.find((entry) => entry.isEnabled && isOwn(entry));
	const relay = route.providers.find((entry) => entry.isEnabled && entry.providerType === kind);
	if (route.strategy === 'workload_split') {
		if (!own) return { skip: 'no_own_server' };
		// An entry without a weight counts as 100, so adding one here would divert mail.
		if (relay?.weight === undefined) return { skip: 'needs_weight' };
		return { route: { ...route, deliverabilityFallback } };
	}
	if (route.strategy === 'adaptive_mix') {
		if (!own) return { skip: 'no_own_server' };
		// The mix sends to the first enabled provider that is not our own server.
		const reference = route.providers.find((entry) => entry.isEnabled && !isOwn(entry));
		if (reference?.providerType !== kind) return { skip: 'reference_differs' };
		return { route: { ...route, deliverabilityFallback } };
	}

	const first = firstEnabled(route);
	if (!first || !own) return { skip: 'no_own_server' };
	if (!isOwn(first)) return { skip: 'relay_is_primary' };
	const others = withoutFormerFallback(route, kind).filter((entry) => entry.providerType !== kind);
	return {
		route: {
			...route,
			providers: others.flatMap((entry) =>
				entry === own
					? [
							entry,
							{ ...route.providers.find((known) => known.providerType === kind), ...enabled(kind) },
						]
					: [entry]
			),
			deliverabilityFallback,
		},
	};
}

/**
 * The same route without a fallback, or `null` when it has none. A provider that
 * only served as the fallback is switched off with it; where providers share the
 * mail, or another one comes first, it has a part of its own and stays.
 */
export function withoutFallback(route: StoredRoute): StoredRoute | null {
	if (!route.deliverabilityFallback) return null;
	const { deliverabilityFallback, ...rest } = route;
	const first = firstEnabled(route);
	const isOnlyFallback =
		deliverabilityFallback.isEnabled &&
		(route.strategy === 'single' || route.strategy === 'priority_failover') &&
		first !== undefined &&
		isOwn(first);
	return isOnlyFallback ? { ...rest, providers: withoutFormerFallback(route, null) } : rest;
}

/** The entries with the fallback the route has now switched off, unless it stays. */
function withoutFormerFallback(route: StoredRoute, kept: string | null): Entry[] {
	const former = route.deliverabilityFallback;
	if (!former?.isEnabled || former.relayProviderType === kept) return route.providers;
	return route.providers.map((entry) =>
		entry.providerType === former.relayProviderType && !isOwn(entry)
			? { ...entry, isEnabled: false }
			: entry
	);
}

/** All routes by message type, `null` for a type without one. */
export async function loadRoutes(
	ctx: QueryCtx
): Promise<ReadonlyMap<MessageType, Doc<'providerRoutes'> | null>> {
	const rows = await ctx.db.query('providerRoutes').collect(); // bounded: one row per message type
	return new Map(
		MESSAGE_TYPES.map((type) => [type, rows.find((row) => row.messageType === type) ?? null])
	);
}

/** Use a provider when our own server cannot send, for every message type it fits; `null` for none. */
// flag-exempt: transactional mail goes out on every instance, whichever features are on.
export const setFallbackProvider = adminMutation({
	args: { providerType: v.union(v.string(), v.null()) },
	handler: async (ctx, { providerType }, session) => {
		if (providerType !== null) {
			const isReady =
				isSendProviderKind(providerType) && (await isSendProviderReady(ctx, providerType));
			if (!isFallbackRelayEligible(providerType, () => isReady)) {
				throwInvalidInput('Connect this delivery provider before using it as the fallback');
			}
		}
		const facts = {
			isOwnServerReady: await isSendProviderReady(ctx, OWN_ARM_TRANSPORT_KIND),
			defaultProvider: getOptional('EMAIL_PROVIDER'),
		};
		const applied: MessageType[] = [];
		const skipped: { messageType: MessageType; reason: FallbackSkipReason }[] = [];
		for (const [messageType, stored] of await loadRoutes(ctx)) {
			if (providerType === null) {
				const cleared = stored && withoutFallback(stored);
				if (!cleared) continue;
				await writeRoute(ctx, { ...pickRoute(cleared), messageType });
				applied.push(messageType);
				continue;
			}
			const change = withFallback(stored, providerType, facts);
			if ('skip' in change) {
				skipped.push({ messageType, reason: change.skip });
				continue;
			}
			await writeRoute(ctx, { ...pickRoute(change.route), messageType });
			applied.push(messageType);
		}
		if (providerType !== null && applied.length === 0) {
			throwInvalidInput(NOTHING_APPLIED[skipped[0]?.reason ?? 'no_own_server']);
		}
		if (applied.length > 0) {
			await recordAuditLog(ctx, {
				userId: session.userId,
				organizationId: session.activeOrganizationId,
				action: 'settings.fallback_provider_updated',
				resource: 'settings',
				resourceId: providerType ?? 'none',
				details: { providerType, messageTypes: applied.join(', ') },
			});
		}
		return { applied, skipped };
	},
});

const NOTHING_APPLIED: Record<FallbackSkipReason, string> = {
	no_own_server: 'A fallback needs your own mail server on the route: set it up first',
	relay_is_primary:
		'Your mail already goes to another provider first. Put your own mail server first in the routes',
	needs_weight: 'The routes divide mail by weight. Give this provider a weight there first',
	reference_differs: 'The routes already share mail with another provider',
};

const pickRoute = ({ strategy, providers, ipPool, deliverabilityFallback }: StoredRoute) => ({
	strategy,
	providers,
	ipPool,
	deliverabilityFallback,
});
