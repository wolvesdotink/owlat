/**
 * What DNS says about a sending address before it joins a pool, and the
 * return-path SPF record a changed set of pools needs.
 *
 * Advisory: the MTA runs its own identity and blocklist checks and keeps an
 * address that fails them out of rotation, so nothing here blocks a change.
 *
 * Pure: the resolver is injected, so the Node action is a thin shell around it.
 */

import { isFqdn } from '@owlat/shared/fcrdns';
import { isPrivateOrLoopbackIp, parseIpAddress } from '@owlat/shared/ipAddress';
import { isSpfRecord, mergeSpfRecords, spfRecordHasExactIpMechanism } from '@owlat/shared/spf';
import { normalizeDomain } from '@owlat/shared/utils/normalizeDomain';
import { buildReturnPathSpfRecord, type SpfQualifier } from '../domains/spf';
import { isMissingRecord, isPublicIpv6 } from './ipv6SetupCheck';

export type IpPoolCheckRefusal = 'invalid-address' | 'not-public' | 'ipv6-off';

export type IpPoolCheckId = 'ptr' | 'forward' | 'greeting' | 'spf';

export interface IpPoolCheck {
	id: IpPoolCheckId;
	/** `unknown`: the lookup failed, or an earlier check left nothing to look up. */
	status: 'pass' | 'fail' | 'unknown';
	/** What DNS answered: host names, addresses, or nothing. */
	found: string[];
}

export type IpPoolCheckResult =
	| { ok: false; refusal: IpPoolCheckRefusal }
	| {
			ok: true;
			address: string;
			checks: IpPoolCheck[];
			/** The reverse-DNS name, when the address has one. */
			ptrName: string | null;
			/** The name the MTA will introduce itself with. */
			ehloHostname: string | null;
			returnPathDomain: string | null;
			/**
			 * The MTA sits behind NAT, so the host picks the address its mail leaves
			 * from, and a second one of the same family is never used.
			 */
			sharesEgress: boolean;
	  };

export interface IpPoolCheckInput {
	address: string;
	ehloHostname: string | undefined;
	returnPathDomain: string | undefined;
	/** Every address in a pool now, with how the MTA binds it. */
	current: readonly { ip: string; sourceBinding?: 'bound' | 'nat' }[];
}

export interface IpPoolDnsDeps {
	reverse: (ip: string) => Promise<string[]>;
	resolve4: (hostname: string) => Promise<string[]>;
	resolve6: (hostname: string) => Promise<string[]>;
	resolveTxt: (hostname: string) => Promise<string[][]>;
}

/** The records at a name: `[]` for none, `null` when the lookup itself failed. */
async function lookup<T>(query: Promise<T[]>): Promise<T[] | null> {
	try {
		return await query;
	} catch (error) {
		return isMissingRecord(error) ? [] : null;
	}
}

async function lookupTxt(name: string, deps: IpPoolDnsDeps): Promise<string[] | null> {
	return (await lookup(deps.resolveTxt(name)))?.map((chunks) => chunks.join('')) ?? null;
}

function check(id: IpPoolCheckId, passed: boolean | null, found: string[] = []): IpPoolCheck {
	return { id, status: passed === null ? 'unknown' : passed ? 'pass' : 'fail', found };
}

/** Whether receivers can see mail from this address. Takes the canonical form. */
function isPublicAddress({ address, family }: { address: string; family: string }): boolean {
	return family === 'ipv6' ? isPublicIpv6(address) : !isPrivateOrLoopbackIp(address);
}

export async function checkPoolAddress(
	input: IpPoolCheckInput,
	deps: IpPoolDnsDeps
): Promise<IpPoolCheckResult> {
	const parsed = parseIpAddress(input.address);
	if (!parsed) return { ok: false, refusal: 'invalid-address' };
	const { address, family } = parsed;
	if (!isPublicAddress(parsed)) return { ok: false, refusal: 'not-public' };
	const families = input.current.map((entry) => ({
		...entry,
		family: parseIpAddress(entry.ip)?.family,
	}));
	// The MTA starts with an IPv6 pool entry only once IPv6 is switched on, and an
	// entry already in a pool is the one sign of that Convex can see.
	if (family === 'ipv6' && !families.some((entry) => entry.family === 'ipv6')) {
		return { ok: false, refusal: 'ipv6-off' };
	}

	const ehloHostname = normalizeDomain(input.ehloHostname ?? '');
	const returnPathDomain = normalizeDomain(input.returnPathDomain ?? '');

	const [ptrAnswer, txt] = await Promise.all([
		lookup(deps.reverse(address)),
		isFqdn(returnPathDomain) ? lookupTxt(returnPathDomain, deps) : null,
	]);
	const ptrNames = ptrAnswer?.map(normalizeDomain) ?? [];
	const ptrName =
		isFqdn(ehloHostname) && ptrNames.includes(ehloHostname)
			? ehloHostname
			: (ptrNames.find((name) => isFqdn(name)) ?? null);

	const forward =
		ptrName === null
			? null
			: await lookup(family === 'ipv4' ? deps.resolve4(ptrName) : deps.resolve6(ptrName));
	const addresses = forward?.map((entry) => parseIpAddress(entry)?.address ?? entry) ?? [];

	const spf = txt?.filter(isSpfRecord);
	return {
		ok: true,
		address,
		checks: [
			check('ptr', ptrAnswer === null ? null : ptrName !== null, ptrNames),
			check('forward', forward === null ? null : addresses.includes(address), addresses),
			check(
				'greeting',
				ptrName === null || !isFqdn(ehloHostname) ? null : ptrName === ehloHostname
			),
			check(
				'spf',
				spf === undefined
					? null
					: spf.length === 1 && spfRecordHasExactIpMechanism(spf[0]!, address)
			),
		],
		ptrName,
		ehloHostname: isFqdn(ehloHostname) ? ehloHostname : null,
		returnPathDomain: isFqdn(returnPathDomain) ? returnPathDomain : null,
		sharesEgress: families.some(
			(entry) => entry.family === family && entry.ip !== address && entry.sourceBinding === 'nat'
		),
	};
}

export type PoolSpfResult =
	/** No return-path domain is configured, or its records could not be read. */
	| { status: 'unknown' }
	| { status: 'covered'; domain: string }
	/** `record` is the one record to publish: the published one with ours merged in. */
	| { status: 'missing'; domain: string; record: string; replaces: boolean };

/** Whether the published return-path SPF record lists every address in a pool. */
export async function checkPoolSpf(
	input: {
		addresses: readonly string[];
		returnPathDomain: string | undefined;
		qualifier: SpfQualifier;
		relaySpfTerms: readonly string[];
	},
	deps: IpPoolDnsDeps
): Promise<PoolSpfResult> {
	const domain = normalizeDomain(input.returnPathDomain ?? '');
	const parsed = input.addresses.map((entry) => parseIpAddress(entry));
	const addresses = [
		...new Set(parsed.flatMap((entry) => (entry && isPublicAddress(entry) ? [entry.address] : []))),
	];
	if (!isFqdn(domain) || addresses.length === 0) return { status: 'unknown' };
	const txt = await lookupTxt(domain, deps);
	if (txt === null) return { status: 'unknown' };

	const ours = buildReturnPathSpfRecord(addresses, input.qualifier, input.relaySpfTerms);
	const published = txt.filter(isSpfRecord);
	const only = published.length === 1 ? published[0]! : null;
	if (only && addresses.every((address) => spfRecordHasExactIpMechanism(only, address))) {
		return { status: 'covered', domain };
	}
	return {
		status: 'missing',
		domain,
		record: published.reduceRight((record, next) => mergeSpfRecords(next, record), ours),
		replaces: published.length > 0,
	};
}
