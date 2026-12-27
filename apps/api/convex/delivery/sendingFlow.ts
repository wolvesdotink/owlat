/**
 * How mail leaves this deployment right now, for the picture on the delivery pages:
 * what our own server has room for, where each message type goes first, and what
 * takes over when our server cannot send.
 *
 * Every answer comes from the module that decides the same thing for a real message,
 * so the picture cannot promise a path that a message would not take.
 */

import type { Doc, Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { adminQuery } from '../lib/authedFunctions';
import { utcDayStart } from '../lib/clock';
import { getOptional } from '../lib/env';
import { readInstanceCounter } from '../lib/instanceCounters';
import {
	effectiveRelayLimits,
	isCampaignQuotaUsed,
	sentSince,
} from '../lib/sendProviders/accountLimits';
import { isSendProviderReady } from '../lib/sendProviders/capability';
import {
	isSendProviderKind,
	SEND_PROVIDER_CATALOG,
	sendProviderCatalogEntry,
} from '../lib/sendProviders/catalog';
import { readyFallbackKind } from '../lib/sendProviders/fallbackUsability';
import {
	isConfirmableRelayKind,
	relayDomainVerified,
} from '../lib/sendProviders/relayDomainVerification';
import { OWN_ARM_TRANSPORT_KIND } from '../lib/sendProviders/strategies/adaptive_mix';
import type { SendProviderKind } from '../lib/sendProviders/types';
import { campaignMailServerBlock, type MailServerBlock } from '../campaigns/mailServerPreflight';
import { loadRoutes, type MessageType } from './fallbackProvider';
import { providerHealthRow, relayLimitsRow } from './relayPacing';
import { warmingCampaignIps } from './warmingCapacity';

/** Domains the picture checks at most. More than that and it names the first ones. */
const DOMAIN_LIMIT = 100;
/** The schedule day from which an address has no daily cap. */
const WARMUP_DAYS = 30;

export interface OwnServer {
	readonly state: 'absent' | 'blocked' | 'warming' | 'ready';
	readonly block: MailServerBlock | null;
	/** Set while the addresses campaigns leave from still have a daily cap. */
	readonly warmup: {
		readonly day: number;
		readonly days: number;
		readonly sentToday: number;
		readonly capToday: number;
		readonly isHalted: boolean;
	} | null;
	/** Messages handed to our server since midnight UTC. */
	readonly sentToday: number;
	/**
	 * What it last said: whether mail may leave through the fallback while it is
	 * away (`relaySafety.ts`). Without that the mail waits for it.
	 */
	readonly isRelayAllowed: boolean;
}

export interface FlowRelay {
	readonly kind: string;
	readonly label: string;
	readonly isConnected: boolean;
	readonly sentToday: number;
	readonly maxPer24Hours: number | null;
	readonly maxPerSecond: number | null;
	/** A person has to say that a domain is set up there, because it cannot be asked. */
	readonly isConfirmable: boolean;
	readonly domains: readonly {
		readonly domainId: Id<'domains'>;
		readonly domain: string;
		readonly isReady: boolean;
	}[];
}

export type FallbackState =
	| 'ready'
	/** Its account says or knows no daily limit, so nobody can plan with it. */
	| 'limits_unknown'
	/** Campaigns have used up their part of its account for today. */
	| 'quota_used'
	/** We have no verified domain at all. */
	| 'no_domain'
	/** At least one of our domains may not be sent from there yet. */
	| 'domain_unconfirmed'
	| 'not_connected'
	/** The route names it, but no longer carries it together with our own server. */
	| 'not_on_route';

export interface FlowStream {
	readonly messageType: MessageType;
	/** Where its mail goes first. */
	readonly path: 'own' | 'relay' | 'split' | 'none';
	/** The names of the providers on that path. */
	readonly providers: readonly string[];
	readonly fallback: {
		readonly kind: string;
		readonly label: string;
		readonly state: FallbackState;
		/** It also takes what our server has no room for, and not only outages. */
		readonly takesOverflow: boolean;
	} | null;
}

const labelOf = (kind: string): string =>
	isSendProviderKind(kind) ? sendProviderCatalogEntry(kind).label : kind;

async function loadOwnServer(ctx: QueryCtx, isReady: boolean, now: number): Promise<OwnServer> {
	const health = await providerHealthRow(ctx.db, OWN_ARM_TRANSPORT_KIND);
	const sentToday = sentSince(health?.sentByHour, utcDayStart(now));
	const { relaySafety } = await readInstanceCounter(ctx.db, 'relaySafety');
	const isRelayAllowed = relaySafety?.isRelayAllowed === true;
	if (!isReady) return { state: 'absent', block: null, warmup: null, sentToday, isRelayAllowed };
	const { mtaHealth } = await readInstanceCounter(ctx.db, 'mtaHealth');
	const warming = await ctx.db.query('warmingState').first();
	const block = campaignMailServerBlock({ snapshot: mtaHealth, warming, now });
	const warmup = warming && warmupOf(warming, now);
	const state = block !== null ? 'blocked' : warmup ? 'warming' : 'ready';
	return { state, block, warmup, sentToday, isRelayAllowed };
}

function warmupOf(warming: Doc<'warmingState'>, now: number): OwnServer['warmup'] {
	const ips = warmingCampaignIps(warming, now);
	if (ips === null) return null;
	// The counts restart at midnight and the row follows with the next sync.
	const isToday = warming.syncedAt >= utcDayStart(now);
	return {
		day: Math.min(WARMUP_DAYS, ...ips.map((ip) => Math.max(1, Math.floor(ip.currentDay)))),
		days: WARMUP_DAYS,
		sentToday: isToday ? ips.reduce((sum, ip) => sum + ip.sentToday, 0) : 0,
		capToday: ips.reduce((sum, ip) => sum + ip.dailyCap, 0),
		isHalted: warming.phase === 'plateau',
	};
}

async function loadRelay(
	ctx: QueryCtx,
	kind: string,
	domains: readonly Doc<'domains'>[],
	isConnected: boolean,
	now: number
): Promise<FlowRelay & { readonly isQuotaUsed: boolean }> {
	const limits = await relayLimitsRow(ctx.db, kind);
	const health = await providerHealthRow(ctx.db, kind);
	const { maxPer24Hours, maxPerSecond } = effectiveRelayLimits(limits, now);
	return {
		kind,
		label: labelOf(kind),
		isConnected,
		sentToday: sentSince(health?.sentByHour, utcDayStart(now)),
		maxPer24Hours: maxPer24Hours ?? null,
		maxPerSecond: maxPerSecond ?? null,
		isConfirmable: isConfirmableRelayKind(kind),
		domains: await Promise.all(
			domains.map(async ({ _id, domain }) => ({
				domainId: _id,
				domain,
				isReady: await relayDomainVerified(ctx, domain, kind, now),
			}))
		),
		isQuotaUsed: isCampaignQuotaUsed(limits, health?.sentByHour, now),
	};
}

function pathOf(
	route: Doc<'providerRoutes'> | null,
	isReady: (kind: SendProviderKind) => boolean
): Pick<FlowStream, 'path' | 'providers'> {
	const usable = (route?.providers ?? [])
		.filter((entry) => entry.isEnabled)
		.map((entry) => entry.providerType)
		.filter(isSendProviderKind)
		.filter(isReady);
	const byDefault = getOptional('EMAIL_PROVIDER');
	const kinds =
		usable.length > 0
			? usable
			: isSendProviderKind(byDefault) && isReady(byDefault)
				? [byDefault]
				: [];
	const [first] = kinds;
	if (first === undefined) return { path: 'none', providers: [] };
	const isSplit = route?.strategy === 'workload_split' || route?.strategy === 'adaptive_mix';
	if (isSplit && kinds.length > 1) return { path: 'split', providers: kinds.map(labelOf) };
	return {
		path: first === OWN_ARM_TRANSPORT_KIND ? 'own' : 'relay',
		providers: [labelOf(first)],
	};
}

/** What the picture shows. Only owners and admins: it names providers and their limits. */
// flag-exempt: transactional mail goes out on every instance, whichever features are on.
export const getSendingFlow = adminQuery({
	args: {},
	handler: async (ctx) => {
		const now = Date.now();
		const ready = new Set<SendProviderKind>();
		for (const { kind } of SEND_PROVIDER_CATALOG) {
			if (await isSendProviderReady(ctx, kind)) ready.add(kind);
		}
		const isReady = (kind: SendProviderKind) => ready.has(kind);
		const routes = [...(await loadRoutes(ctx))];
		const domains = await ctx.db
			.query('domains')
			.withIndex('by_status', (q) => q.eq('status', 'verified'))
			.take(DOMAIN_LIMIT);

		const fallbackKinds = new Set(
			routes.flatMap(([, route]) => {
				const fallback = route?.deliverabilityFallback;
				return fallback?.isEnabled ? [fallback.relayProviderType] : [];
			})
		);
		const relays = new Map(
			await Promise.all(
				[...fallbackKinds].map(async (kind) => {
					const isConnected = isSendProviderKind(kind) && isReady(kind);
					return [kind, await loadRelay(ctx, kind, domains, isConnected, now)] as const;
				})
			)
		);

		const fallbackOf = (
			messageType: MessageType,
			route: Doc<'providerRoutes'> | null
		): FlowStream['fallback'] => {
			const fallback = route?.deliverabilityFallback;
			const relay = fallback?.isEnabled ? relays.get(fallback.relayProviderType) : undefined;
			if (!fallback || !relay) return null;
			const stateOf = (): FallbackState => {
				if (!relay.isConnected) return 'not_connected';
				if (readyFallbackKind(route, isReady) === null) return 'not_on_route';
				if (relay.domains.length === 0) return 'no_domain';
				if (relay.domains.every((domain) => !domain.isReady)) return 'domain_unconfirmed';
				if (messageType === 'campaign' && relay.isQuotaUsed) return 'quota_used';
				if (relay.domains.some((domain) => !domain.isReady)) return 'domain_unconfirmed';
				return relay.maxPer24Hours === null ? 'limits_unknown' : 'ready';
			};
			return {
				kind: relay.kind,
				label: relay.label,
				state: stateOf(),
				takesOverflow: fallback.isWarmupOverflowEnabled,
			};
		};

		return {
			ownServer: await loadOwnServer(ctx, isReady(OWN_ARM_TRANSPORT_KIND), now),
			streams: routes.map(([messageType, route]): FlowStream => ({
				messageType,
				...pathOf(route, isReady),
				fallback: fallbackOf(messageType, route),
			})),
			relays: [...relays.values()].map(({ isQuotaUsed: _isQuotaUsed, ...relay }) => relay),
			/** The connected providers that can be chosen as the fallback. */
			candidates: SEND_PROVIDER_CATALOG.filter(
				({ kind }) => kind !== OWN_ARM_TRANSPORT_KIND && isReady(kind)
			).map(({ kind, label }) => ({ kind, label })),
		};
	},
});
