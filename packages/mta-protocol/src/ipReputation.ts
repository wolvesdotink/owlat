/**
 * The MTA -> Convex `GET /ip-reputation` snapshot.
 *
 * The MTA holds per-IP warming and readiness state in Redis; `delivery/warmingSync.ts`
 * pulls it every five minutes and caches it in Convex. This module owns the
 * SHAPE that travels and the normalizer that turns it into the stored DTO —
 * one declaration, imported by the producer and the consumer alike.
 */

import { isRecord } from '@owlat/shared/utils/guards';
import { getWarmingDisplayCapForDay, GRADUATED_DISPLAY_CAP } from '@owlat/shared/warming';
import {
	isDestinationProviderKey,
	type DestinationProviderKey,
} from '@owlat/shared/deliverabilityRouting';
import {
	isFcrdnsFailureReason,
	isFcrdnsVerdict,
	type FcrdnsFailureReason,
	type FcrdnsVerdict,
} from '@owlat/shared/fcrdns';
import {
	isDnsblListId,
	isDnsblUnknownReason,
	type DnsblListId,
	type DnsblUnknownReason,
} from '@owlat/shared/dnsbl';
import {
	isDnsblStatus,
	isIpReadinessBlockReason,
	isIpv6SpfFailureReason,
	isSourceAddressFailureReason,
	type DnsblStatus,
	type IpReadinessBlockReason,
	type Ipv6SpfFailureReason,
	type Ipv6SpfVerdict,
	type SourceAddressFailureReason,
	type SourceAddressVerdict,
} from '@owlat/shared/ipReadiness';

export interface MtaIpReputationPools {
	transactional: string[];
	campaign: string[];
}

/** A mailbox provider and the part of an address's daily cap it takes. */
export interface NarrowedProvider {
	provider: DestinationProviderKey;
	capMultiplier: number;
}

export interface MtaIpReputationPayload {
	date: string;
	/**
	 * The configured pools, verbatim. `ips[].pool` names only the FIRST pool an
	 * address appears in, so an address shared by both pools cannot be placed
	 * from the rows alone. Optional: an MTA older than this field omits it.
	 */
	pools?: MtaIpReputationPools;
	/**
	 * Whether the organization-wide safety breaker lets mail leave through a
	 * relay. Only in an answer to a caller that named its organization, and not
	 * part of any guard. Read it with {@link readIsRelayAllowed}.
	 */
	isRelayAllowed?: boolean;
	ips: Array<{
		ip: string;
		sent: number;
		bounced: number;
		deferred: number;
		warmingPhase: string;
		warmingDay: number;
		/**
		 * The mailbox providers that take only part of the address's daily cap.
		 * Deliberately NOT part of the row guard: an entry this build cannot read
		 * is dropped, never allowed to reject the whole snapshot.
		 */
		narrowedProviders?: NarrowedProvider[];
		/**
		 * The part of `sent` that was campaign mail. Absent for none, and from an
		 * MTA older than this field. Not part of the row guard either.
		 */
		bulkSent?: number;
		pool: string;
		active: boolean;
		blockReasons?: IpReadinessBlockReason[];
		dnsbl?: DnsblStatus;
		dnsblListings?: DnsblListId[];
		dnsblCheckedAt?: number;
		/**
		 * Why the last sweep could not measure this address, when it could not.
		 * Deliberately NOT part of the row guard: a reason a newer MTA invents is
		 * dropped by the normalizer, never allowed to reject the whole snapshot.
		 */
		dnsblUnknownReason?: DnsblUnknownReason;
		fcrdns?: {
			ehlo: string;
			ptrNames: string[];
			checklist: {
				ptrExists: boolean;
				ptrIsFqdn: boolean;
				forwardConfirmed: boolean;
				ehloMatches: boolean;
			};
			verdict: FcrdnsVerdict;
			genericPtr: boolean;
			reason?: FcrdnsFailureReason;
			checkedAt: number;
			overridden: boolean;
		} | null;
		ipv6Spf?: {
			domain: string;
			verdict: Ipv6SpfVerdict;
			reason?: Ipv6SpfFailureReason;
			checkedAt: number;
		} | null;
		sourceAddress?: {
			verdict: SourceAddressVerdict;
			reason?: SourceAddressFailureReason;
			target?: string;
			checkedAt: number;
		} | null;
	}>;
}

type MtaIpReputationRow = MtaIpReputationPayload['ips'][number];
type MtaFcrdnsPayload = NonNullable<MtaIpReputationRow['fcrdns']>;

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isDnsblListingArray(value: unknown): value is DnsblListId[] {
	return isStringArray(value) && value.every(isDnsblListId);
}

function isPoolsPayload(value: unknown): value is MtaIpReputationPools {
	return (
		isRecord(value) && isStringArray(value['transactional']) && isStringArray(value['campaign'])
	);
}

function isFcrdnsPayload(value: unknown): value is MtaFcrdnsPayload {
	if (!isRecord(value) || !isRecord(value['checklist'])) return false;
	const checklist = value['checklist'];
	return (
		typeof value['ehlo'] === 'string' &&
		isStringArray(value['ptrNames']) &&
		typeof checklist['ptrExists'] === 'boolean' &&
		typeof checklist['ptrIsFqdn'] === 'boolean' &&
		typeof checklist['forwardConfirmed'] === 'boolean' &&
		typeof checklist['ehloMatches'] === 'boolean' &&
		typeof value['verdict'] === 'string' &&
		isFcrdnsVerdict(value['verdict']) &&
		typeof value['genericPtr'] === 'boolean' &&
		(value['reason'] === undefined ||
			(typeof value['reason'] === 'string' && isFcrdnsFailureReason(value['reason']))) &&
		typeof value['checkedAt'] === 'number' &&
		Number.isFinite(value['checkedAt']) &&
		typeof value['overridden'] === 'boolean'
	);
}

function isIpv6SpfPayload(value: unknown): value is NonNullable<MtaIpReputationRow['ipv6Spf']> {
	return (
		isRecord(value) &&
		typeof value['domain'] === 'string' &&
		(value['verdict'] === 'pass' || value['verdict'] === 'fail' || value['verdict'] === 'error') &&
		(value['reason'] === undefined ||
			(typeof value['reason'] === 'string' && isIpv6SpfFailureReason(value['reason']))) &&
		typeof value['checkedAt'] === 'number' &&
		Number.isFinite(value['checkedAt'])
	);
}

function isSourceAddressPayload(
	value: unknown
): value is NonNullable<MtaIpReputationRow['sourceAddress']> {
	return (
		isRecord(value) &&
		(value['verdict'] === 'pass' || value['verdict'] === 'fail' || value['verdict'] === 'error') &&
		(value['reason'] === undefined ||
			(typeof value['reason'] === 'string' && isSourceAddressFailureReason(value['reason']))) &&
		(value['target'] === undefined || typeof value['target'] === 'string') &&
		typeof value['checkedAt'] === 'number' &&
		Number.isFinite(value['checkedAt'])
	);
}

function isIpReputationRow(value: unknown): value is MtaIpReputationRow {
	return (
		isRecord(value) &&
		typeof value['ip'] === 'string' &&
		typeof value['sent'] === 'number' &&
		Number.isFinite(value['sent']) &&
		typeof value['bounced'] === 'number' &&
		Number.isFinite(value['bounced']) &&
		typeof value['deferred'] === 'number' &&
		Number.isFinite(value['deferred']) &&
		typeof value['warmingPhase'] === 'string' &&
		typeof value['warmingDay'] === 'number' &&
		Number.isFinite(value['warmingDay']) &&
		typeof value['pool'] === 'string' &&
		typeof value['active'] === 'boolean' &&
		// Any string list: a reason a newer MTA adds must not reject the whole
		// snapshot. The normalizer drops it and marks the row held instead.
		(value['blockReasons'] === undefined || isStringArray(value['blockReasons'])) &&
		(value['dnsbl'] === undefined ||
			(typeof value['dnsbl'] === 'string' && isDnsblStatus(value['dnsbl']))) &&
		(value['dnsblListings'] === undefined || isDnsblListingArray(value['dnsblListings'])) &&
		(value['dnsblCheckedAt'] === undefined ||
			(typeof value['dnsblCheckedAt'] === 'number' && Number.isFinite(value['dnsblCheckedAt']))) &&
		(value['fcrdns'] === undefined ||
			value['fcrdns'] === null ||
			isFcrdnsPayload(value['fcrdns'])) &&
		(value['ipv6Spf'] === undefined ||
			value['ipv6Spf'] === null ||
			isIpv6SpfPayload(value['ipv6Spf'])) &&
		(value['sourceAddress'] === undefined ||
			value['sourceAddress'] === null ||
			isSourceAddressPayload(value['sourceAddress']))
	);
}

function readNarrowedProviders(value: unknown): NarrowedProvider[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry: unknown) => {
		if (!isRecord(entry)) return [];
		const { provider, capMultiplier } = entry;
		return isDestinationProviderKey(provider) &&
			typeof capMultiplier === 'number' &&
			capMultiplier > 0 &&
			capMultiplier < 1
			? [{ provider, capMultiplier }]
			: [];
	});
}

/**
 * What the snapshot says about relaying, `undefined` when it says nothing: an
 * MTA older than the field, or a request without an organization.
 */
export function readIsRelayAllowed(value: unknown): boolean | undefined {
	if (!isRecord(value)) return undefined;
	const isRelayAllowed = value['isRelayAllowed'];
	return typeof isRelayAllowed === 'boolean' ? isRelayAllowed : undefined;
}

/** Normalize rolling-upgrade MTA payloads into the optional Convex DTO shape. */
export function normalizeIpReputationPayload(value: unknown) {
	if (
		!isRecord(value) ||
		typeof value['date'] !== 'string' ||
		!Array.isArray(value['ips']) ||
		!value['ips'].every(isIpReputationRow)
	)
		return null;
	const sourceIps = value['ips'];
	const campaignIps = sourceIps.filter((ip) => ip.pool === 'campaign');
	let totalDailyCap = campaignIps.length === 0 ? 999999 : 0;
	let totalSentToday = 0;
	let anyRamp = false;
	let anyPlateau = false;

	const ips = sourceIps.map((ip) => {
		const reportedReasons: string[] = Array.isArray(ip.blockReasons) ? ip.blockReasons : [];
		const blockReasons = reportedReasons.filter(isIpReadinessBlockReason);
		// A reason this build does not know still means the MTA holds the address,
		// so the row is never presented as ready on the reasons it does know.
		const hasUnknownReason = blockReasons.length < reportedReasons.length;
		const dailyCap =
			ip.warmingPhase === 'graduated'
				? GRADUATED_DISPLAY_CAP
				: getWarmingDisplayCapForDay(ip.warmingDay);
		if (ip.pool === 'campaign') {
			totalDailyCap += dailyCap;
			totalSentToday += ip.sent;
			if (ip.warmingPhase === 'ramp') anyRamp = true;
			if (ip.warmingPhase === 'plateau') anyPlateau = true;
		}
		const bounceRate = ip.sent > 0 ? ip.bounced / ip.sent : 0;
		const deferralRate = ip.sent > 0 ? ip.deferred / ip.sent : 0;
		const narrowedProviders = readNarrowedProviders(ip.narrowedProviders);
		return {
			ip: ip.ip,
			phase: ip.warmingPhase || 'unknown',
			currentDay: ip.warmingDay,
			dailyCap,
			sentToday: ip.sent,
			bounceRate: Math.round(bounceRate * 10000) / 10000,
			deferralRate: Math.round(deferralRate * 10000) / 10000,
			pool: ip.pool,
			active: ip.active && !hasUnknownReason,
			...(narrowedProviders.length > 0 ? { narrowedProviders } : {}),
			...(typeof ip.bulkSent === 'number' && Number.isFinite(ip.bulkSent) && ip.bulkSent > 0
				? { bulkSentToday: ip.bulkSent }
				: {}),
			...(Array.isArray(ip.blockReasons) ? { blockReasons } : {}),
			...(typeof ip.dnsbl === 'string' ? { dnsbl: ip.dnsbl } : {}),
			...(Array.isArray(ip.dnsblListings) ? { dnsblListings: ip.dnsblListings } : {}),
			...(typeof ip.dnsblCheckedAt === 'number' ? { dnsblCheckedAt: ip.dnsblCheckedAt } : {}),
			...(isDnsblUnknownReason(ip.dnsblUnknownReason)
				? { dnsblUnknownReason: ip.dnsblUnknownReason }
				: {}),
			...(ip.fcrdns
				? {
						fcrdns: {
							ehlo: ip.fcrdns.ehlo,
							ptrNames: ip.fcrdns.ptrNames,
							isPtrPresent: ip.fcrdns.checklist.ptrExists,
							isPtrFqdn: ip.fcrdns.checklist.ptrIsFqdn,
							isForwardConfirmed: ip.fcrdns.checklist.forwardConfirmed,
							isEhloMatched: ip.fcrdns.checklist.ehloMatches,
							verdict: ip.fcrdns.verdict,
							isGenericPtr: ip.fcrdns.genericPtr,
							...(ip.fcrdns.reason ? { reason: ip.fcrdns.reason } : {}),
							checkedAt: ip.fcrdns.checkedAt,
							isOverridden: ip.fcrdns.overridden,
						},
					}
				: {}),
			...(ip.ipv6Spf
				? {
						ipv6Spf: {
							domain: ip.ipv6Spf.domain,
							verdict: ip.ipv6Spf.verdict,
							...(ip.ipv6Spf.reason ? { reason: ip.ipv6Spf.reason } : {}),
							checkedAt: ip.ipv6Spf.checkedAt,
						},
					}
				: {}),
			...(ip.sourceAddress
				? {
						sourceAddress: {
							verdict: ip.sourceAddress.verdict,
							...(ip.sourceAddress.reason ? { reason: ip.sourceAddress.reason } : {}),
							...(ip.sourceAddress.target ? { target: ip.sourceAddress.target } : {}),
							checkedAt: ip.sourceAddress.checkedAt,
						},
					}
				: {}),
		};
	});

	const pools = value['pools'];
	return {
		...(isPoolsPayload(pools)
			? { pools: { transactional: pools.transactional, campaign: pools.campaign } }
			: {}),
		phase: anyPlateau ? 'plateau' : anyRamp ? 'ramp' : 'graduated',
		totalDailyCap,
		totalSentToday,
		ipCount: sourceIps.length,
		ips,
	};
}
