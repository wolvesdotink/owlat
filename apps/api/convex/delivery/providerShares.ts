/**
 * What part of a day's warm-up capacity each narrowed mailbox provider takes,
 * over the IPs campaign mail leaves from. PURE.
 */

import {
	DESTINATION_PROVIDER_KEYS,
	type DestinationProviderKey,
} from '@owlat/shared/deliverabilityRouting';
import type { Doc } from '../_generated/dataModel';

type WarmingIp = Doc<'warmingState'>['ips'][number];

/** Holds only the narrowed providers; one that is missing takes all of the day. */
export type ProviderShares = Readonly<Partial<Record<DestinationProviderKey, number>>>;

/**
 * The MTA moves a message to another IP that still has room, so the caps of the
 * IPs add up. `undefined` when no provider is narrowed on any of them.
 */
export function narrowedProviderShares(ips: readonly WarmingIp[]): ProviderShares | undefined {
	const capOf = (ip: WarmingIp) => (Number.isFinite(ip.dailyCap) ? Math.max(0, ip.dailyCap) : 0);
	const total = ips.reduce((sum, ip) => sum + capOf(ip), 0);
	if (total === 0) return undefined;
	const shares: Partial<Record<DestinationProviderKey, number>> = {};
	for (const provider of DESTINATION_PROVIDER_KEYS) {
		const taken = ips.reduce((sum, ip) => {
			const narrowed = ip.narrowedProviders?.find((entry) => entry.provider === provider);
			return sum + capOf(ip) * (narrowed?.capMultiplier ?? 1);
		}, 0);
		if (taken < total) shares[provider] = taken / total;
	}
	return Object.keys(shares).length > 0 ? shares : undefined;
}
