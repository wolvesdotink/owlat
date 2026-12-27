'use node';

/**
 * Settings → Sending IPs: look up a candidate address, find the SPF record a
 * changed set of pools needs, and read the MTA's state again on request.
 *
 * Nothing here writes the pools. They live in the server's `.env`, and the web
 * app saves them there through `/api/system/server-settings`.
 */

import dns from 'node:dns/promises';
import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { authedAction } from '../lib/authedFunctions';
import { getOptional } from '../lib/env';
import { parseReturnPathRelaySpfTerms, resolveSpfQualifier } from '../domains/spf';
import {
	checkPoolAddress,
	checkPoolSpf,
	type IpPoolCheckResult,
	type IpPoolDnsDeps,
	type PoolSpfResult,
} from './ipPoolCheck';

/** More addresses than any one server sends from; bounds the record we build. */
const MAX_ADDRESSES = 64;

const DNS: IpPoolDnsDeps = {
	reverse: (ip) => dns.reverse(ip),
	resolve4: (hostname) => dns.resolve4(hostname),
	resolve6: (hostname) => dns.resolve6(hostname),
	resolveTxt: (hostname) => dns.resolveTxt(hostname),
};

// authz: owner/admin gate is enforced by the inherited-identity
// `checklist.getAdminScope` query before any lookup runs.
export const checkAddress = authedAction({
	args: { address: v.string() },
	handler: async (ctx, args): Promise<IpPoolCheckResult> => {
		const { organizationId } = (await ctx.runQuery(
			internal.delivery.checklist.getAdminScope,
			{}
		)) as { organizationId: string };
		// The one check whose context carries both the pools and the MTA's own probe.
		const { warming, settings } = await ctx.runQuery(
			internal.delivery.checklist.getVerificationContext,
			{ organizationId, itemId: 'deployment.port25' }
		);
		const bindings = new Map(
			settings?.mtaHealth?.smtpOutbound?.ips.map((entry) => [entry.ip, entry.sourceBinding])
		);
		const pools = warming?.pools;
		const address = args.address.slice(0, 64);
		return checkPoolAddress(
			{
				address,
				// An address the MTA already reports may have a greeting name of its own.
				ehloHostname:
					warming?.ips.find((entry) => entry.ip === address)?.fcrdns?.ehlo ??
					getOptional('EHLO_HOSTNAME') ??
					warming?.ips.find((entry) => entry.fcrdns)?.fcrdns?.ehlo,
				returnPathDomain: getOptional('MTA_RETURN_PATH_DOMAIN'),
				current: [...new Set([...(pools?.transactional ?? []), ...(pools?.campaign ?? [])])].map(
					(ip) => ({ ip, sourceBinding: bindings.get(ip) })
				),
			},
			DNS
		);
	},
});

// authz: admin floor (organization:manage) via internal.auth.membership
// .assertOrgAdmin, before any lookup runs.
export const checkSpf = authedAction({
	args: { addresses: v.array(v.string()) },
	handler: async (ctx, args): Promise<PoolSpfResult> => {
		await ctx.runQuery(internal.auth.membership.assertOrgAdmin, {});
		return checkPoolSpf(
			{
				addresses: args.addresses.slice(0, MAX_ADDRESSES),
				returnPathDomain: getOptional('MTA_RETURN_PATH_DOMAIN'),
				qualifier: resolveSpfQualifier(getOptional('SPF_QUALIFIER')),
				relaySpfTerms: parseReturnPathRelaySpfTerms(getOptional('MTA_RETURN_PATH_RELAY_SPF')),
			},
			DNS
		);
	},
});

// authz: admin floor (organization:manage) via internal.auth.membership
// .assertOrgAdmin. It only repeats, sooner, what the warming cron does.
export const refresh = authedAction({
	args: { recheckIdentity: v.boolean() },
	handler: async (ctx, args): Promise<null> => {
		await ctx.runQuery(internal.auth.membership.assertOrgAdmin, {});
		await ctx.runAction(internal.delivery.warmingSync.syncWarmingState, {
			recheckIdentity: args.recheckIdentity,
		});
		return null;
	},
});
