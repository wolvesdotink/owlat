/**
 * The own server's room for one message, for a decision that may answer "send
 * this through the relay instead".
 *
 * The relay only takes what the own server cannot send now, so every eligible
 * IP of the pool is asked before the answer is "no room".
 */

import type Redis from 'ioredis';
import type { DestinationProviderKey } from '@owlat/shared/deliverabilityRouting';
import {
	releaseWarmingSlot,
	reserveWarmingSlot,
	type WarmingReservation,
} from '../intelligence/warming.js';
import { utcDateKey } from '../intelligence/warmingKeys.js';
import {
	providerCapVerdict,
	readWarmingCapGateInputs,
} from '../intelligence/warmingProviderStore.js';
import { isIpEligibilityLeaseValid, type IpEligibilityLease } from '../scaling/ipPool.js';

export interface OwnedCapacity {
	/** The IP that has room, which need not be the one selected first. */
	lease: IpEligibilityLease;
	/** Absent for an IP without a daily cap. */
	reservation?: WarmingReservation;
}

async function reserveOn(
	redis: Redis,
	lease: IpEligibilityLease,
	message: { messageId: string; provider: DestinationProviderKey }
): Promise<OwnedCapacity | null> {
	const now = Date.now();
	const slot = await reserveWarmingSlot(redis, lease.ip, message.messageId, now);
	if (!slot.allowed) return null;
	const { reservation } = slot;
	if (!reservation) return { lease };
	// The warming-cap phase reads the same counter, so it cannot send the message
	// back for a reason this answer did not see.
	const inputs = await readWarmingCapGateInputs(redis, {
		ip: lease.ip,
		provider: message.provider,
		utcDate: utcDateKey(now),
	});
	if (providerCapVerdict(inputs, slot.dailyCap).allowed) return { lease, reservation };
	await releaseWarmingSlot(redis, reservation);
	return null;
}

/**
 * Reserve a warming slot on the selected IP or, when that one has no room today,
 * on another one. `null` when no IP has room.
 */
export async function reserveOwnedCapacity(
	redis: Redis,
	selected: IpEligibilityLease,
	/** The pool's other IPs, read only when the selected one is full. */
	others: () => Promise<IpEligibilityLease[]>,
	message: { messageId: string; provider: DestinationProviderKey }
): Promise<OwnedCapacity | null> {
	const first = await reserveOn(redis, selected, message);
	if (first) return first;
	for (const lease of await others()) {
		if (!(await isIpEligibilityLeaseValid(redis, lease))) continue;
		const reserved = await reserveOn(redis, lease, message);
		if (reserved) return reserved;
	}
	return null;
}
