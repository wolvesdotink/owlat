/** Parse and canonicalize the outbound source-address configuration. */

import { parseIpv6Enabled } from '@owlat/shared/ipAddress';
import { parseCanonicalEhloHostnames } from '@owlat/shared/outboundIdentity';
import { parseOutboundIpPools } from '@owlat/shared/outboundIpPools';
import type { IpPoolConfig } from './types.js';

export interface OutboundIpConfig {
	ipPools: IpPoolConfig;
	ehloHostnames: Record<string, string>;
	ipv6Enabled: boolean;
	allowPrivateMxTargets: boolean;
}

/**
 * `MTA_ALLOW_PRIVATE_MX`: let outbound SMTP connect to MX addresses that are
 * loopback, private, link-local or otherwise non-public. Off by default, and
 * only for a lab or test stack whose catcher sits on such an address; on an
 * internet sender it lets any recipient domain aim our SMTP sessions at hosts
 * inside the network (smtp/mxAddresses.ts).
 */
function parseAllowPrivateMx(value: string | undefined): boolean {
	const normalized = value?.trim() || 'false';
	if (normalized !== 'true' && normalized !== 'false') {
		throw new Error('MTA_ALLOW_PRIVATE_MX must be true or false');
	}
	return normalized === 'true';
}

export function loadOutboundIpConfig(
	requiredEnv: (key: string) => string,
	env: NodeJS.ProcessEnv
): OutboundIpConfig {
	const ipPools = parseOutboundIpPools({
		IP_POOLS_TRANSACTIONAL: requiredEnv('IP_POOLS_TRANSACTIONAL'),
		IP_POOLS_CAMPAIGN: requiredEnv('IP_POOLS_CAMPAIGN'),
		MTA_IPV6_ENABLED: env['MTA_IPV6_ENABLED'],
	});
	return {
		ipPools,
		ehloHostnames: parseCanonicalEhloHostnames(env['EHLO_HOSTNAMES']),
		ipv6Enabled: parseIpv6Enabled(env['MTA_IPV6_ENABLED']),
		allowPrivateMxTargets: parseAllowPrivateMx(env['MTA_ALLOW_PRIVATE_MX']),
	};
}
