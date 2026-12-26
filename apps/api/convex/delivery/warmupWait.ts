/**
 * Why campaign mail waits at Owlat's own mail server while the server warms up.
 *
 * The MTA does not report which message waits for what. It does report how much
 * campaign mail each address sent today, and it holds campaign mail to a known
 * curve over the UTC day (`pacedAllowance`) and to a known part of the daily cap
 * (`bulkDailyCeiling`). An address that has reached one of them holds the rest.
 */

import { BULK_DAY_PACE_POLICY, bulkDailyCeiling, pacedAllowance } from '@owlat/shared/warming';
import type { DatabaseReader } from '../_generated/server';
import { utcDayStart } from '../lib/clock';
import { DAY_MS } from '../lib/constants';
import { warmingCampaignIps, type WarmingIp } from './warmingCapacity';

/**
 *   - `pace`: the mail is spread over the day, and the next of it may leave soon.
 *   - `day_used`: what campaigns may send today is used up until midnight UTC.
 */
export type WarmupWait = 'pace' | 'day_used';

/**
 * Six missed syncs. A mail server that has stopped reporting may be down, and then
 * its mail does not go out by itself.
 */
const REPORT_MAX_AGE_MS = 30 * 60 * 1000;

/** What campaign mail at the mail server waits for, or `null` when it is not the warm-up. */
export async function readWarmupWait(db: DatabaseReader, now: number): Promise<WarmupWait | null> {
	const state = await db.query('warmingState').first();
	if (!state || now - state.syncedAt > REPORT_MAX_AGE_MS) return null;
	const ips = warmingCampaignIps(state, now);
	// The counts restart at midnight, so a row of an earlier day says nothing about today.
	const dayStart = utcDayStart(now);
	if (!ips || state.syncedAt < dayStart) return null;
	// Held mail asks again after at most this long, so its count trails the curve by that much.
	const elapsed =
		(state.syncedAt - BULK_DAY_PACE_POLICY.maximumPacingRetryDelayMs - dayStart) / DAY_MS;
	const waits = ips.map((ip) => ipWait(ip, elapsed));
	// Mail moves to another address that still has room.
	if (waits.some((wait) => wait === null)) return null;
	return waits.some((wait) => wait === 'pace') ? 'pace' : 'day_used';
}

function ipWait(ip: WarmingIp, elapsed: number): WarmupWait | null {
	const ceiling = bulkDailyCeiling(ip.dailyCap);
	const bulkSent = ip.bulkSentToday ?? 0;
	if (ip.sentToday >= ip.dailyCap || bulkSent >= ceiling) return 'day_used';
	return bulkSent >= pacedAllowance(ceiling, elapsed) ? 'pace' : null;
}
