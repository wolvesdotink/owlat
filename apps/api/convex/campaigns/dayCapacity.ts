/**
 * What campaigns may send per day (module): the one answer the send walk, the
 * readiness line and the send-time estimate share, so that none of them quotes a
 * limit the others do not keep to.
 *
 * Mail through the own MTA is limited by its warm-up. Mail that goes through
 * relays alone is limited by the relays' accounts instead (`accountLimits.ts`),
 * and the warm-up of an MTA that carries no campaigns says nothing about it. With a
 * fallback that takes what the own MTA has no room for, a day holds both.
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
import { loadCampaignOverflowRelay, loadCampaignRelays } from '../lib/sendProviders/campaignRelays';
import type { SendProviderKind } from '../lib/sendProviders/types';

type Ctx = MutationCtx | QueryCtx;

export interface CampaignDayCapacity {
	readonly limitedBy: 'warmup' | 'relay' | 'warmup_and_relay';
	/** Index 0 is what is left of today; the last day's rate goes on after the end. */
	readonly byDay: readonly number[];
	readonly remainingToday: number;
	/** What the whole of today had room for before anything was sent. */
	readonly fullToday: number;
	/** How `remainingToday` divides, when the fallback takes the rest of the day. */
	readonly split?: { readonly ownToday: number; readonly relayToday: number };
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
	const [remainingToday = 0, fullToday = 0] = byDay;
	return { limitedBy: 'relay', byDay, remainingToday, fullToday };
}

/**
 * The own MTA's warm-up and the fallback's account together.
 *
 * `null` when either has no known limit. The mailbox providers the MTA is narrowed
 * for are left out: mail over their part goes to the fallback, so nobody has to be
 * held back.
 */
async function loadOverflowCapacity(
	ctx: Ctx,
	fallback: SendProviderKind,
	options: { now: number; warmingState?: Doc<'warmingState'> | null }
): Promise<CampaignDayCapacity | null> {
	const [warmup, relay] = await Promise.all([
		loadPacedWarmingCapacity(ctx, { now: options.now, warmingState: options.warmingState }),
		loadRelayCapacity(ctx, [fallback], options.now),
	]);
	if (warmup === null || relay === null) return null;
	const relayPerDay = relay.byDay[relay.byDay.length - 1] ?? 0;
	return {
		limitedBy: 'warmup_and_relay',
		// Ends with the warm-up: after it the own MTA has no daily limit.
		byDay: warmup.byDay.map((own, day) => own + (relay.byDay[day] ?? relayPerDay)),
		remainingToday: warmup.remainingToday + relay.remainingToday,
		fullToday: warmup.fullToday + relay.fullToday,
		split: { ownToday: warmup.remainingToday, relayToday: relay.remainingToday },
	};
}

/**
 * `fromEmail` decides whether the fallback may carry the campaign at all. Without
 * it only the own MTA's room is counted.
 */
export async function loadCampaignDayCapacity(
	ctx: Ctx,
	options: {
		now: number;
		fromEmail?: string | undefined;
		warmingState?: Doc<'warmingState'> | null;
	}
): Promise<CampaignDayCapacity | null> {
	const relays = await loadCampaignRelays(ctx, options);
	if (relays !== null) return await loadRelayCapacity(ctx, relays, options.now);
	const fallback = await loadCampaignOverflowRelay(ctx, options);
	if (fallback !== null) return await loadOverflowCapacity(ctx, fallback, options);
	const warmup = await loadPacedWarmingCapacity(ctx, {
		now: options.now,
		warmingState: options.warmingState,
	});
	return warmup === null ? null : { limitedBy: 'warmup', ...warmup };
}
