/**
 * What campaigns may send per day (module): the one answer the send walk, the
 * readiness line and the send-time estimate share, so that none of them quotes a
 * limit the others do not keep to.
 *
 * Mail through the own MTA is limited by its warm-up. Mail that goes through
 * relays alone is limited by the relays' accounts instead (`accountLimits.ts`),
 * and the warm-up of an MTA that carries no campaigns says nothing about it. With
 * a relay that takes what is over the warm-up, a day carries both together.
 *
 * `null` is "no limit is known", which imposes no day budget. A relay that has a
 * daily limit nobody entered then refuses what is over it, and mail it still
 * refuses at the delivery deadline is not sent.
 */

import type { Doc } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { loadPacedWarmingCapacity } from '../delivery/pacedWarmingCapacity';
import type { ProviderShares } from '../delivery/providerShares';
import { providerHealthRow, relayLimitsRow } from '../delivery/relayPacing';
import { nextUtcDayStart, utcDayStart } from '../lib/clock';
import { DAY_MS } from '../lib/constants';
import {
	CAMPAIGN_SHARE,
	currentAccount,
	knownRelayLimits,
	sentSince,
} from '../lib/sendProviders/accountLimits';
import { loadCampaignRelays, loadOverflowRelay } from '../lib/sendProviders/campaignRelays';
import type { SendProviderKind } from '../lib/sendProviders/types';

type Ctx = MutationCtx | QueryCtx;

export interface CampaignDayCapacity {
	/** `relay` as soon as a relay's account is a part of the limit. */
	readonly limitedBy: 'warmup' | 'relay';
	/** Index 0 is what is left of today; the last day's rate goes on after the end. */
	readonly byDay: readonly number[];
	readonly remainingToday: number;
	/** The mailbox providers the own MTA is narrowed for (`delivery/providerShares.ts`). */
	readonly providerShares?: ProviderShares;
}

type RelayRows = {
	readonly limits: Doc<'relayLimits'> | null;
	readonly health: Doc<'providerHealth'> | null;
};

/**
 * What campaigns may hand one relay per day, or `null` when no limit is known.
 *
 * The quota covers a rolling 24 hours, a plan day is a UTC day. Today is
 * therefore charged with what was sent since midnight and not with the last 24
 * hours: a walk that sends its share at each day's start would otherwise find
 * the account full at the next one and skip every second day. What is queued
 * before the older mail has left the window waits for it, for less than a day.
 */
export function relayDayCapacity({ limits, health }: RelayRows, now: number): number[] | null {
	const { maxPerSecond, maxPer24Hours } = knownRelayLimits(limits);
	if (maxPerSecond === undefined && maxPer24Hours === undefined) return null;
	const quota =
		(maxPer24Hours ?? Number.POSITIVE_INFINITY) * CAMPAIGN_SHARE -
		(currentAccount(limits, now)?.sentElsewhere ?? 0);
	const inTime = (ms: number) =>
		((maxPerSecond ?? Number.POSITIVE_INFINITY) * CAMPAIGN_SHARE * ms) / 1000;
	const today = Math.min(
		quota - sentSince(health?.sentByHour, utcDayStart(now)),
		inTime(nextUtcDayStart(now) - now)
	);
	return [today, Math.min(quota, inTime(DAY_MS))].map((count) => Math.max(0, Math.floor(count)));
}

/** What the relays carry together, or `null` as soon as one of them has no known limit. */
export async function loadRelayCapacity(
	ctx: Ctx,
	relays: readonly SendProviderKind[],
	now: number
): Promise<CampaignDayCapacity | null> {
	let byDay = [0, 0];
	for (const providerType of relays) {
		const days = relayDayCapacity(
			{
				limits: await relayLimitsRow(ctx.db, providerType),
				health: await providerHealthRow(ctx.db, providerType),
			},
			now
		);
		if (days === null) return null;
		byDay = byDay.map((sum, day) => sum + (days[day] ?? 0));
	}
	return { limitedBy: 'relay', byDay, remainingToday: byDay[0] ?? 0 };
}

interface WarmupOptions {
	readonly now: number;
	readonly warmingState?: Doc<'warmingState'> | null;
}

/**
 * What the own MTA's warm-up and the relay that takes the rest carry together, or
 * `null` when one of them has no known limit. A mailbox provider that the MTA is
 * narrowed for takes its full part here, because the relay sends what is over.
 */
export async function loadOverflowCapacity(
	ctx: Ctx,
	relay: SendProviderKind,
	options: WarmupOptions
): Promise<CampaignDayCapacity | null> {
	const account = await loadRelayCapacity(ctx, [relay], options.now);
	const warmup = account && (await loadPacedWarmingCapacity(ctx, options));
	if (!warmup) return null;
	return {
		limitedBy: 'relay',
		byDay: warmup.byDay.map((own, day) => own + (account.byDay[Math.min(day, 1)] ?? 0)),
		remainingToday: warmup.remainingToday + account.remainingToday,
	};
}

export async function loadCampaignDayCapacity(
	ctx: Ctx,
	{ fromEmail, ...options }: WarmupOptions & { readonly fromEmail: string | undefined }
): Promise<CampaignDayCapacity | null> {
	const relays = await loadCampaignRelays(ctx, options.now);
	if (relays !== null) return await loadRelayCapacity(ctx, relays, options.now);
	const overflow = await loadOverflowRelay(ctx, { fromEmail, now: options.now });
	if (overflow !== null) return await loadOverflowCapacity(ctx, overflow, options);
	const warmup = await loadPacedWarmingCapacity(ctx, options);
	return warmup === null ? null : { limitedBy: 'warmup', ...warmup };
}
