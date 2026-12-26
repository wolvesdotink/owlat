/**
 * Send provider account limits (module): how much a relay account may send per
 * second and per 24 hours, and how much of it campaigns may use. Pure; the rows
 * are read and written by `delivery/relayPacing.ts`.
 */

import type { Doc } from '../../_generated/dataModel';
import type { RelayLimits } from '../validators/relayLimits';

const HOUR_MS = 60 * 60 * 1000;
const HOURS_PER_DAY = 24;

/**
 * Campaigns stop at this part of either limit. The rest stays free for
 * transactional, automation and one-to-one mail, which a campaign that uses up
 * the account would otherwise block for a day.
 */
export const CAMPAIGN_SHARE = 0.9;

/** A read answer older than this no longer counts: the account may have changed. */
const ACCOUNT_MAX_AGE_MS = HOURS_PER_DAY * HOUR_MS;
/** How often the account is read while mail goes out, and after a refused read. */
const READ_INTERVAL_MS = 10 * 60 * 1000;
const READ_RETRY_MS = HOUR_MS;

type LimitsRow = Pick<
	Doc<'relayLimits'>,
	'account' | 'operator' | 'lastReadAt' | 'readFailedAt'
> | null;
type HourlyCounts = Doc<'providerHealth'>['sentByHour'];

const hourOf = (at: number): number => Math.floor(at / HOUR_MS);

/** The buckets that can still hold a message of the last 24 hours. */
function recentHours(sentByHour: HourlyCounts, now: number): NonNullable<HourlyCounts> {
	const oldest = hourOf(now) - HOURS_PER_DAY;
	return (sentByHour ?? []).filter(({ hour }) => hour >= oldest);
}

/** `sentByHour` with one more accepted message in it. */
export function countAcceptedSend(
	sentByHour: HourlyCounts,
	now: number
): NonNullable<HourlyCounts> {
	const hour = hourOf(now);
	const recent = recentHours(sentByHour, now);
	const current = recent.find((bucket) => bucket.hour === hour);
	return [
		...recent.filter((bucket) => bucket.hour !== hour),
		{ hour, count: (current?.count ?? 0) + 1 },
	];
}

/** Messages this deployment sent since `start`, the beginning of a clock hour. */
export function sentSince(sentByHour: HourlyCounts, start: number): number {
	return (sentByHour ?? [])
		.filter(({ hour }) => hour >= hourOf(start))
		.reduce((sum, { count }) => sum + count, 0);
}

/** Messages this deployment sent in the last 24 hours, at most an hour too many. */
export function sentInLast24Hours(sentByHour: HourlyCounts, now: number): number {
	return recentHours(sentByHour, now).reduce((sum, { count }) => sum + count, 0);
}

/** What the account reported last, while that still counts. */
export function currentAccount(row: LimitsRow, now: number) {
	const account = row?.account;
	return account && now - account.readAt < ACCOUNT_MAX_AGE_MS ? account : undefined;
}

function lower(a: number | undefined, b: number | undefined): number | undefined {
	if (a === undefined) return b;
	return b === undefined ? a : Math.min(a, b);
}

/** The limits in force: the lower of what the account reports and what an operator entered. */
export function effectiveRelayLimits(row: LimitsRow, now: number): RelayLimits {
	const account = currentAccount(row, now);
	return {
		maxPerSecond: lower(account?.maxPerSecond, row?.operator?.maxPerSecond),
		maxPer24Hours: lower(account?.maxPer24Hours, row?.operator?.maxPer24Hours),
	};
}

/**
 * The limits to plan the coming days with. They count however old the reading
 * is: an account that has been quiet for a day is read again only once mail goes
 * out, and by then a campaign planned without its limits is queued in full.
 */
export function knownRelayLimits(row: LimitsRow): RelayLimits {
	return effectiveRelayLimits(row, row?.account?.readAt ?? 0);
}

/** What the account has sent in the last 24 hours, other senders on it included. */
export function accountUsage(row: LimitsRow, sentByHour: HourlyCounts, now: number): number {
	return (currentAccount(row, now)?.sentElsewhere ?? 0) + sentInLast24Hours(sentByHour, now);
}

/** Have campaigns used up their part of the 24 hour quota? */
export function isCampaignQuotaUsed(
	row: LimitsRow,
	sentByHour: HourlyCounts,
	now: number
): boolean {
	const { maxPer24Hours } = effectiveRelayLimits(row, now);
	return (
		maxPer24Hours !== undefined &&
		accountUsage(row, sentByHour, now) >= maxPer24Hours * CAMPAIGN_SHARE
	);
}

/** The relays whose account has no room for campaigns now. */
export function relaysWithoutCampaignRoom(
	limits: readonly Doc<'relayLimits'>[],
	health: readonly Doc<'providerHealth'>[],
	now: number
): string[] {
	const sentBy = (providerType: string) =>
		health.find((record) => record.providerType === providerType)?.sentByHour;
	return limits
		.filter((row) => isCampaignQuotaUsed(row, sentBy(row.providerType), now))
		.map((row) => row.providerType);
}

/** Is it time to ask the provider for the account's limits again? */
export function isAccountReadDue(row: LimitsRow, now: number): boolean {
	if (row?.lastReadAt === undefined) return true;
	return (
		now - row.lastReadAt >= (row.readFailedAt === undefined ? READ_INTERVAL_MS : READ_RETRY_MS)
	);
}
