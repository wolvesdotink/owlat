/**
 * The MTA's two sending pools, as the environment spells them.
 *
 * The MTA refuses to start on a pool it cannot use, so whatever may write these
 * variables on a running install applies the MTA's own rules first. Browser-safe.
 */
import {
	hasIpv4FallbackForIpv6,
	isIpv4MappedIpv6,
	parseIpAddress,
	parseIpv6Enabled,
} from './ipAddress';

export const OUTBOUND_IP_POOLS = ['transactional', 'campaign'] as const;
export type OutboundIpPool = (typeof OUTBOUND_IP_POOLS)[number];

export const OUTBOUND_IP_POOL_ENV_KEYS = {
	transactional: 'IP_POOLS_TRANSACTIONAL',
	campaign: 'IP_POOLS_CAMPAIGN',
} as const satisfies Record<OutboundIpPool, string>;

export type OutboundIpPools = Record<OutboundIpPool, string[]>;

export function isOutboundIpPoolKey(key: string): boolean {
	return OUTBOUND_IP_POOLS.some((pool) => OUTBOUND_IP_POOL_ENV_KEYS[pool] === key);
}

function parsePool(raw: string, name: string, ipv6Enabled: boolean): string[] {
	const entries = raw
		.split(',')
		.map((entry) => entry.trim())
		.filter(Boolean);
	if (entries.length === 0) throw new Error(`${name} must contain at least one IP`);
	const addresses: string[] = [];
	for (const entry of entries) {
		const parsed = parseIpAddress(entry);
		if (!parsed) throw new Error(`${entry} is not a valid bare IP address in IP_POOLS_*`);
		if (parsed.family === 'ipv6') {
			if (!ipv6Enabled) {
				throw new Error(
					`${entry} is IPv6, but MTA_IPV6_ENABLED is false; enable IPv6 explicitly first`
				);
			}
			if (parsed.address === '::') {
				throw new Error('The IPv6 unspecified address :: cannot select an outbound source');
			}
			if (isIpv4MappedIpv6(parsed.address)) {
				throw new Error(`${entry} is IPv4-mapped IPv6, not a native IPv6 source address`);
			}
		}
		if (!addresses.includes(parsed.address)) addresses.push(parsed.address);
	}
	return addresses;
}

/** Both pools in canonical form. Throws on anything the MTA would not start with. */
export function parseOutboundIpPools(
	env: Readonly<Record<string, string | undefined>>
): OutboundIpPools {
	const ipv6Enabled = parseIpv6Enabled(env['MTA_IPV6_ENABLED']);
	const parse = (pool: OutboundIpPool) => {
		const key = OUTBOUND_IP_POOL_ENV_KEYS[pool];
		return parsePool(env[key] ?? '', key, ipv6Enabled);
	};
	const pools = { transactional: parse('transactional'), campaign: parse('campaign') };
	for (const pool of OUTBOUND_IP_POOLS) {
		if (!hasIpv4FallbackForIpv6(pools[pool])) {
			throw new Error(
				`Outbound IPv6 in the ${pool} pool requires an IPv4 fallback in that same pool`
			);
		}
	}
	return pools;
}
