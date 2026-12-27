/**
 * The draft behind Settings → Sending IPs: which address serves which mail,
 * laid over what the mail server runs with now.
 *
 * The draft holds only the addresses that were touched, so a sync that brings
 * new pools moves the untouched ones and an edit made back by hand is no edit.
 */
import { campaignSendingIps } from '@owlat/shared/campaignIpPool';
import { hasIpv4FallbackForIpv6 } from '@owlat/shared/ipAddress';
import {
	OUTBOUND_IP_POOLS,
	OUTBOUND_IP_POOL_ENV_KEYS,
	type OutboundIpPool,
	type OutboundIpPools,
} from '@owlat/shared/outboundIpPools';
import { BASE_WARMING_SCHEDULE } from '@owlat/shared/warming';

/** The pools each touched address should be in; `[]` takes it out of use. */
export type PoolDraft = Readonly<Record<string, readonly OutboundIpPool[]>>;

export type PoolRowChange = 'none' | 'added' | 'moved' | 'removed';

export interface PoolRow {
	ip: string;
	/** Where the address is in the draft. For a removed one, where it was. */
	pools: OutboundIpPool[];
	change: PoolRowChange;
}

function poolsOf(pools: OutboundIpPools, ip: string): OutboundIpPool[] {
	return OUTBOUND_IP_POOLS.filter((pool) => pools[pool].includes(ip));
}

function isSameSet(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((entry) => b.includes(entry));
}

export function isSamePools(a: OutboundIpPools, b: OutboundIpPools): boolean {
	return OUTBOUND_IP_POOLS.every((pool) => isSameSet(a[pool], b[pool]));
}

/** Every address in use or in the draft, current ones first and in their order. */
export function poolRows(current: OutboundIpPools, draft: PoolDraft): PoolRow[] {
	const known = [...new Set([...current.transactional, ...current.campaign])];
	const added = Object.keys(draft).filter((ip) => !known.includes(ip));
	return [...known, ...added].flatMap((ip): PoolRow[] => {
		const before = poolsOf(current, ip);
		const wanted = draft[ip];
		const pools = OUTBOUND_IP_POOLS.filter((pool) => (wanted ?? before).includes(pool));
		if (pools.length === 0) {
			return before.length === 0 ? [] : [{ ip, pools: before, change: 'removed' }];
		}
		const change =
			before.length === 0 ? 'added' : isSameSet(before, pools) ? 'none' : ('moved' as const);
		return [{ ip, pools, change }];
	});
}

/** The two lists the draft would leave the mail server with. */
export function poolsFromRows(rows: readonly PoolRow[]): OutboundIpPools {
	const members = (pool: OutboundIpPool) =>
		rows.filter((row) => row.change !== 'removed' && row.pools.includes(pool)).map((row) => row.ip);
	return { transactional: members('transactional'), campaign: members('campaign') };
}

/** Set an address's pools; a draft entry that changes nothing is dropped. */
export function withPoolDraft(
	current: OutboundIpPools,
	draft: PoolDraft,
	ip: string,
	pools: readonly OutboundIpPool[]
): PoolDraft {
	const { [ip]: _previous, ...rest } = draft;
	return isSameSet(poolsOf(current, ip), pools) ? rest : { ...rest, [ip]: pools };
}

/** Drop every draft entry the current pools already match. */
export function prunePoolDraft(current: OutboundIpPools, draft: PoolDraft): PoolDraft {
	const open = Object.entries(draft).filter(
		([ip, pools]) => !isSameSet(poolsOf(current, ip), pools)
	);
	return open.length === Object.keys(draft).length ? draft : Object.fromEntries(open);
}

export interface PoolProblem {
	pool: OutboundIpPool;
	/** `empty`: no address left. `ipv4`: IPv6 with no IPv4 address beside it. */
	reason: 'empty' | 'ipv4';
}

/** Why the mail server would refuse to start with these pools. */
export function poolProblems(pools: OutboundIpPools): PoolProblem[] {
	return OUTBOUND_IP_POOLS.flatMap((pool): PoolProblem[] => {
		if (pools[pool].length === 0) return [{ pool, reason: 'empty' }];
		return hasIpv4FallbackForIpv6(pools[pool]) ? [] : [{ pool, reason: 'ipv4' }];
	});
}

export function poolEnvValues(pools: OutboundIpPools): Record<string, string> {
	return Object.fromEntries(
		OUTBOUND_IP_POOLS.map((pool) => [OUTBOUND_IP_POOL_ENV_KEYS[pool], pools[pool].join(',')])
	);
}

/**
 * `sending`: mail leaves this way. `held`: the mail server keeps mail off the
 * address. `planned`: part of the draft. `borrowed`: campaigns use an address of
 * the transactional pool because none of their own can send.
 */
export const POOL_LINK_KINDS = ['sending', 'held', 'planned', 'borrowed'] as const;
export type PoolLinkKind = (typeof POOL_LINK_KINDS)[number];

export interface PoolLink {
	pool: OutboundIpPool;
	ip: string;
	kind: PoolLinkKind;
}

/** Every line between a kind of mail and an address. */
export function poolLinks(
	rows: readonly PoolRow[],
	current: OutboundIpPools,
	isActive: (ip: string) => boolean
): PoolLink[] {
	const pools = poolsFromRows(rows);
	const links = OUTBOUND_IP_POOLS.flatMap((pool) =>
		pools[pool].map((ip): PoolLink => {
			if (!current[pool].includes(ip)) return { pool, ip, kind: 'planned' };
			return { pool, ip, kind: isActive(ip) ? 'sending' : 'held' };
		})
	);
	const borrowed = campaignSendingIps(pools, isActive);
	return borrowed.isBorrowed
		? [
				...links,
				...borrowed.ips.map((ip): PoolLink => ({ pool: 'campaign', ip, kind: 'borrowed' })),
			]
		: links;
}

/** The day the warm-up schedule stops limiting an address. */
export const WARMUP_LAST_DAY = BASE_WARMING_SCHEDULE.at(-1)!.day;
const WARMUP_STEPS = BASE_WARMING_SCHEDULE.filter((entry) => Number.isFinite(entry.cap));
const WARMUP_TOP = WARMUP_STEPS.at(-1)!.cap;

/** Where a day and a daily limit sit in a chart box, both from 0 to 1. */
export function warmupPoint(day: number, cap: number): { x: number; y: number } {
	const x = (Math.min(Math.max(day, 1), WARMUP_LAST_DAY) - 1) / (WARMUP_LAST_DAY - 1);
	return { x, y: 1 - Math.min(Math.max(cap, 0), WARMUP_TOP) / WARMUP_TOP };
}

/** The schedule as points, held level at its last limit until the final day. */
export const WARMUP_CURVE = [...WARMUP_STEPS, { day: WARMUP_LAST_DAY, cap: WARMUP_TOP }].map(
	(entry) => ({ ...entry, ...warmupPoint(entry.day, entry.cap) })
);
