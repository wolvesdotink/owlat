/**
 * Can this server send mail itself? Asked while the operator chooses between
 * Owlat's own mail server and a relay, before anything is installed or written.
 *
 * Three things decide it, and the hosting provider controls all of them:
 * outgoing port 25, reverse DNS that points back, and what the common
 * blocklists say about the server's public address. The terminal wizard runs
 * this on the host, the web wizard in the web container: both leave the server
 * through the same outbound address as the mail server would.
 *
 * It is advice. It never throws, every step has its own short deadline, and
 * "could not check" is an answer of its own that is never read as blocked,
 * listed or fine.
 *
 * Who sees what: the MX hosts of `PORT25_PROBE_DOMAINS` see a connection with
 * EHLO and QUIT and no message, and the resolver and the blocklists see the
 * address that is looked up. Where the resolver is systemd's, a public one sees
 * it too (`resolvePtrRecord`). No "what is my IP" service is asked. Behind NAT
 * the address is the one the receivers name in their EHLO reply, so it stays
 * unknown there while port 25 is closed.
 */

import { createSocket } from 'node:dgram';
import { getServers, resolve4, resolve6, resolveMx, resolvePtr, Resolver } from 'node:dns/promises';
import { DNSBL_LISTS, readDnsblAnswer, type DnsblListDefinition } from './dnsbl';
import {
	ehloExchange,
	parseEhloClientAddress,
	type EhloExchange,
	type EhloExchangeError,
} from './ehloProbe';
import { verifyFcrdnsIdentity, type FcrdnsDnsDeps } from './fcrdns';
import {
	decodeSpamhausAnswers,
	evaluateIpAudit,
	IP_AUDIT_ZONES,
	type IpAuditFindingId,
	type IpAuditInput,
	type IpAuditZoneObservation,
	type Port25EgressStatus,
} from './ipAudit';
import { parseIpAddress, reverseIpAddressForDns, type IpAddressFamily } from './ipAddress';
import { isDisallowedIpAddress } from './ipBlocklist';
import { classifyPort25, PORT25_PROBE_DOMAINS, type Port25TargetOutcome } from './port25';

/** Resolving one receiver's MX and address, together. */
const TARGET_LOOKUP_TIMEOUT_MS = 3_000;
/** Connecting and reading the EHLO reply. A dropped SYN is retried at 1 s and 3 s, so 5 s sees both. */
const EXCHANGE_TIMEOUT_MS = 5_000;
const DNS_TIMEOUT_MS = 4_000;
const SMTP_PORT = 25;

/** The findings that count against sending directly; the rest of the audit's are "could not check". */
const PROBLEM_IDS = [
	'port25_blocked',
	'spamhaus_drop',
	'spamhaus_sbl',
	'spamhaus_css',
	'spamhaus_xbl',
	'spamhaus_pbl',
	'zone_listed',
	'no_ptr',
	'fcrdns_mismatch',
] as const satisfies readonly IpAuditFindingId[];

export type SendingProblemId = (typeof PROBLEM_IDS)[number] | 'no_ipv4';

export interface SendingProblem {
	id: SendingProblemId;
	/** The blocklist's name, for a listing. */
	list?: string;
	message: string;
	nextAction: string;
}

export interface SendingPreflight {
	/** The public address mail would leave from, or null when it could not be read. */
	address: string | null;
	port25: Port25EgressStatus;
	/** `ok`: the PTR name resolves back to the address. */
	reverseDns: 'ok' | 'failed' | 'unknown';
	ptrNames: string[];
	blocklists: { name: string; status: 'clean' | 'listed' | 'unknown' }[];
	problems: SendingProblem[];
	/** `unknown`: nothing speaks against sending directly, but a check gave no answer. */
	recommendation: 'direct' | 'relay' | 'unknown';
}

export interface SendingPreflightDeps extends Required<FcrdnsDnsDeps> {
	resolveMx: (domain: string) => Promise<{ exchange: string; priority: number }[]>;
	/** The local address the kernel would send from, or undefined without a route. */
	sourceAddress: (family: IpAddressFamily) => Promise<string | undefined>;
	exchange: EhloExchange;
}

/**
 * The source address the kernel picks for a public destination. A UDP `connect`
 * only runs the route lookup: no packet is sent, and no service is asked. The
 * destinations are documentation addresses, routed like any other public one,
 * through the default route.
 */
export function detectDefaultRouteAddress(family: IpAddressFamily): Promise<string | undefined> {
	return new Promise((resolve) => {
		const socket = createSocket(family === 'ipv4' ? 'udp4' : 'udp6');
		let settled = false;
		const done = (address: string | undefined) => {
			if (settled) return;
			settled = true;
			socket.close();
			resolve(address);
		};
		socket.on('error', () => done(undefined));
		socket.connect(9, family === 'ipv4' ? '192.0.2.1' : '2001:db8::1', () => {
			try {
				// Without a route the socket stays on the wildcard address. The
				// callback runs all the same, and Bun hands it no error.
				const { address } = socket.address();
				done(address === '0.0.0.0' || address === '::' ? undefined : address);
			} catch {
				done(undefined);
			}
		});
	});
}

/** systemd-resolved, the default resolver on Ubuntu. */
const SYSTEMD_RESOLVER = '127.0.0.53';
const PUBLIC_RESOLVERS = ['1.1.1.1', '9.9.9.9'];

/**
 * The PTR record the rest of the internet sees. `dns.reverse` answers from
 * /etc/hosts first, where a server often lists its own address. systemd-resolved
 * does the same for a plain PTR query, so there a public resolver is asked.
 */
export async function resolvePtrRecord(ip: string): Promise<string[]> {
	const zone = ip.includes(':') ? 'ip6.arpa' : 'in-addr.arpa';
	const name = `${reverseIpAddressForDns(ip)}.${zone}`;
	if (!getServers().includes(SYSTEMD_RESOLVER)) return resolvePtr(name);
	// Both servers fit in the deadline around the lookup.
	const resolver = new Resolver({ timeout: 1_500, tries: 1 });
	resolver.setServers(PUBLIC_RESOLVERS);
	return resolver.resolvePtr(name);
}

const defaultDeps: SendingPreflightDeps = {
	resolveMx,
	resolve4,
	resolve6,
	reverse: resolvePtrRecord,
	sourceAddress: detectDefaultRouteAddress,
	exchange: ehloExchange,
};

/** Reject when `work` has not answered after `ms`; a late answer is dropped. */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(Object.assign(new Error('Timed out'), { code: 'ETIMEOUT' })),
					ms
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function publicAddress(value: string | null | undefined): string | null {
	const parsed = value ? parseIpAddress(value) : null;
	return parsed && !isDisallowedIpAddress(parsed.address) ? parsed.address : null;
}

interface TargetResult {
	outcome: Port25TargetOutcome;
	/** The client address the receiver named in its EHLO reply. */
	observed: string | null;
}

function failedOutcome(error: unknown): Port25TargetOutcome {
	const { code, connected } = error as EhloExchangeError;
	// A server that refuses the session or never greets was still reached.
	if (connected) return 'connected';
	switch (code) {
		case 'ETIMEDOUT':
			return 'timeout';
		case 'ECONNREFUSED':
			return 'refused';
		case 'ENETUNREACH':
		case 'EHOSTUNREACH':
			return 'unreachable';
		default:
			return 'error';
	}
}

async function probeTarget(
	domain: string,
	family: IpAddressFamily,
	source: string,
	deps: SendingPreflightDeps
): Promise<TargetResult> {
	let host: string | undefined;
	try {
		host = await withDeadline(
			(async () => {
				const records = await deps.resolveMx(domain);
				const mx = [...records].sort((a, b) => a.priority - b.priority)[0]?.exchange;
				if (!mx) return undefined;
				const addresses = family === 'ipv4' ? await deps.resolve4(mx) : await deps.resolve6(mx);
				return addresses[0];
			})(),
			TARGET_LOOKUP_TIMEOUT_MS
		);
	} catch {
		return { outcome: 'resolution_error', observed: null };
	}
	if (!host) return { outcome: 'resolution_error', observed: null };
	try {
		const reply = await deps.exchange({
			host,
			port: SMTP_PORT,
			// No hostname is chosen yet, so the server introduces itself with the
			// address literal RFC 5321 provides for that.
			ehloName: family === 'ipv4' ? `[${source}]` : `[IPv6:${source}]`,
			timeoutMs: EXCHANGE_TIMEOUT_MS,
		});
		return { outcome: 'connected', observed: publicAddress(parseEhloClientAddress(reply)) };
	} catch (error) {
		return { outcome: failedOutcome(error), observed: null };
	}
}

async function checkBlocklist(
	address: string,
	list: DnsblListDefinition,
	deps: SendingPreflightDeps
): Promise<IpAuditZoneObservation> {
	const unknown = { zoneId: list.id, status: 'unknown', sublists: [], answers: [] } as const;
	const reversed = reverseIpAddressForDns(address);
	if (!reversed) return unknown;
	try {
		const answers = await withDeadline(deps.resolve4(`${reversed}.${list.zone}`), DNS_TIMEOUT_MS);
		if (readDnsblAnswer(answers).status !== 'listed') return unknown;
		return {
			zoneId: list.id,
			status: 'listed',
			sublists: list.id === 'spamhaus' ? decodeSpamhausAnswers(answers) : [],
			answers,
		};
	} catch (error) {
		// Only NXDOMAIN or an empty answer says "not listed". A resolver that did
		// not answer said nothing.
		const code = (error as { code?: string }).code;
		return code === 'ENOTFOUND' || code === 'ENODATA' ? { ...unknown, status: 'clean' } : unknown;
	}
}

interface AddressChecks {
	zones: IpAuditZoneObservation[];
	fcrdns: IpAuditInput['fcrdns'];
	ptrNames: string[];
}

async function checkAddress(address: string, deps: SendingPreflightDeps): Promise<AddressChecks> {
	const family = parseIpAddress(address)?.family ?? 'ipv4';
	// The lists that need no subscriber key: there is no key before setup.
	const lists = Object.values(DNSBL_LISTS).filter(
		(list) => !list.requiresCredential && list.addressFamilies.includes(family)
	);
	const [identity, zones] = await Promise.all([
		// The EHLO name is not chosen yet, so an address whose PTR name confirms
		// stops at `ehlo-mismatch`: that is the pass here.
		verifyFcrdnsIdentity(address, '', deps, [], DNS_TIMEOUT_MS),
		Promise.all(lists.map((list) => checkBlocklist(address, list, deps))),
	]);
	const confirmed = identity.checklist.forwardConfirmed;
	return {
		zones,
		fcrdns: confirmed
			? { verdict: 'pass' }
			: { verdict: identity.verdict, ...(identity.reason ? { reason: identity.reason } : {}) },
		ptrNames: identity.ptrNames,
	};
}

/** The one public address every answering receiver agrees on, else null. */
function agreedAddress(results: readonly TargetResult[]): string | null {
	const observed = new Set(results.flatMap((result) => result.observed ?? []));
	return observed.size === 1 ? [...observed][0]! : null;
}

function zoneName(zoneId: string | undefined): string | undefined {
	return IP_AUDIT_ZONES.find((zone) => zone.id === zoneId)?.name;
}

function isProblemId(id: IpAuditFindingId): id is (typeof PROBLEM_IDS)[number] {
	return PROBLEM_IDS.some((problem) => problem === id);
}

/**
 * Run every check. `configuredIps` are sending addresses the operator already
 * named; the first public one is checked instead of the detected one.
 */
export async function runSendingPreflight(
	configuredIps: readonly string[] = [],
	deps: SendingPreflightDeps = defaultDeps
): Promise<SendingPreflight> {
	const [ipv4, ipv6] = await Promise.all([
		deps.sourceAddress('ipv4').catch(() => undefined),
		deps.sourceAddress('ipv6').catch(() => undefined),
	]);
	// A private IPv6 source is not a way out, so it does not make an offline
	// server an IPv6-only one.
	const ipv6Only = ipv4 === undefined && publicAddress(ipv6) !== null;
	const source = ipv4 ?? (ipv6Only ? ipv6 : undefined);

	const probes =
		source === undefined
			? Promise.resolve([])
			: Promise.all(
					PORT25_PROBE_DOMAINS.map((domain) =>
						probeTarget(domain, ipv6Only ? 'ipv6' : 'ipv4', source, deps)
					)
				);
	const known =
		configuredIps.map(publicAddress).find((address) => address !== null) ?? publicAddress(source);
	const addressChecks = async () => {
		const address = known ?? agreedAddress(await probes);
		return { address, checks: address ? await checkAddress(address, deps) : null };
	};
	const [targets, { address, checks }] = await Promise.all([probes, addressChecks()]);

	const port25 = classifyPort25(targets).status;
	const fcrdns = checks?.fcrdns ?? { verdict: 'error' as const };
	const zones = checks?.zones ?? [];
	const audit = evaluateIpAudit({
		ip: address ?? '',
		checkedAt: 0,
		port25,
		zones,
		fcrdns,
		neighbourhood: { sampled: 0, listed: 0 },
		neighbourhoodApplicable: false,
	});

	const problems: SendingProblem[] = audit.findings.flatMap((finding) => {
		if (!isProblemId(finding.id)) return [];
		const list = zoneName(finding.zoneId);
		return [
			{
				id: finding.id,
				...(list ? { list } : {}),
				message: finding.message,
				nextAction: finding.nextAction,
			},
		];
	});
	if (ipv6Only) {
		problems.unshift({
			id: 'no_ipv4',
			message:
				'This server has no IPv4 address. Many mail servers accept mail over IPv4 only, so Owlat’s own mail server needs one.',
			nextAction: 'Add a public IPv4 address to this server, or send through a relay instead.',
		});
	}

	const reverseDns =
		fcrdns.verdict === 'pass' ? 'ok' : fcrdns.verdict === 'error' ? 'unknown' : 'failed';
	const spamhausClean = zones.some((zone) => zone.zoneId === 'spamhaus' && zone.status === 'clean');
	return {
		address,
		port25,
		reverseDns,
		ptrNames: checks?.ptrNames ?? [],
		blocklists: zones.map((zone) => ({
			name: zoneName(zone.zoneId) ?? zone.zoneId,
			status: zone.status === 'skipped' ? 'unknown' : zone.status,
		})),
		problems,
		recommendation:
			problems.length > 0
				? 'relay'
				: port25 === 'open' && reverseDns === 'ok' && spamhausClean
					? 'direct'
					: 'unknown',
	};
}
