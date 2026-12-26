/**
 * PROVIDER ROOM: what a mailbox provider still takes from a campaign today.
 *
 * The MTA narrows its daily cap for a provider that pushes back, down to a small
 * part of it. A walk that fills the day's cap without knowing that queues far
 * more for the provider than can go out, and what still waits at the delivery
 * deadline is lost. So the walk counts what it queues for a narrowed provider
 * and holds back whom the provider has no room for today. They get no send row,
 * which keeps them in the audience of a later pass (`engagementPasses.ts`).
 *
 * The provider comes from the recipient's domain. A custom domain that nobody
 * has looked up yet counts as `other`, so the room is close and not exact.
 *
 * PURE: no clock, no database.
 */

import {
	DESTINATION_PROVIDER_KEYS,
	type DestinationProviderKey,
} from '@owlat/shared/deliverabilityRouting';
import type { ProviderShares } from '../delivery/providerShares';

/** Mail that already has a claim on the day, per provider. */
export type ProviderMail = Readonly<Record<string, number>>;

/** What each narrowed provider still takes today. One that is missing takes what the day has. */
export type ProviderRoom = ReadonlyMap<DestinationProviderKey, number>;

/** At least one message a day fits, as in the MTA, so a walk that holds back ends. */
export function providerRoomToday(
	shares: ProviderShares,
	dayCapacity: number,
	used: ProviderMail
): ProviderRoom {
	const room = new Map<DestinationProviderKey, number>();
	for (const provider of DESTINATION_PROVIDER_KEYS) {
		const share = shares[provider];
		if (share === undefined) continue;
		const day = Math.max(1, Math.floor(dayCapacity * share));
		room.set(provider, Math.max(0, day - (used[provider] ?? 0)));
	}
	return room;
}

/** The recipients there is room for, in their order, and whether anyone was held back. */
export function holdBackFull<T>(
	recipients: readonly T[],
	room: ProviderRoom,
	providerOf: (recipient: T) => DestinationProviderKey
): { readonly recipients: T[]; readonly isHeldBack: boolean } {
	const left = new Map(room);
	const taken = recipients.filter((recipient) => {
		const provider = providerOf(recipient);
		const slots = left.get(provider);
		if (slots === undefined) return true;
		left.set(provider, slots - 1);
		return slots > 0;
	});
	return { recipients: taken, isHeldBack: taken.length < recipients.length };
}

export function addProviderMail(
	mail: ProviderMail,
	providers: Iterable<DestinationProviderKey>
): ProviderMail {
	const sum: Record<string, number> = { ...mail };
	for (const provider of providers) sum[provider] = (sum[provider] ?? 0) + 1;
	return sum;
}

export function domainOf(email: string): string {
	return email.slice(email.lastIndexOf('@') + 1).toLowerCase();
}
