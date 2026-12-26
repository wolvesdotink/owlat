'use node';

/**
 * Which domains of a contact list can receive mail, for the CSV import's
 * preview. Only DNS is asked: no mailbox is probed and no outside verification
 * service sees an address, so the caller sends domains, never addresses.
 *
 * The answer advises and never gates. A domain is `undeliverable` only when DNS
 * said so authoritatively; a timeout, a refused or a broken answer is
 * `unknown`, which the import treats like any other address.
 */

import { v } from 'convex/values';
import { Resolver } from 'node:dns/promises';
import { normalizeDomain } from '@owlat/shared/utils/normalizeDomain';
import { internal } from '../_generated/api';
import { authedAction } from '../lib/authedFunctions';
import { mapWithConcurrency } from '../lib/mapWithConcurrency';
import { rateLimiter } from '../lib/rateLimiter';
import { throwInvalidInput } from '../_utils/errors';

/** Domains one call may name; the import sends a larger file in several calls. */
export const MAX_DOMAINS_PER_CHECK = 250;
/** Domains looked up at once. */
const LOOKUP_CONCURRENCY = 25;
/** One query's timeout. c-ares doubles it for the second try. */
const LOOKUP_TIMEOUT_MS = 2_000;
const LOOKUP_TRIES = 2;
/** What the whole call may take; whatever is unanswered by then is unknown. */
export const CHECK_BUDGET_MS = 10_000;
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX_DOMAINS = 10_000;
const MAX_DOMAIN_LENGTH = 253;

type DomainVerdict = 'deliverable' | 'undeliverable' | 'unknown';

/**
 * Answers of this Node process, so the next file does not ask for the same
 * domains again. Best effort: another process starts empty. An unknown is never
 * kept, so a DNS outage is not remembered.
 */
const cache = new Map<string, { verdict: DomainVerdict; expiresAt: number }>();

/** The records, `[]` when DNS says there are none, `null` when it did not answer. */
async function lookup<T>(
	query: () => Promise<T[]>
): Promise<{ records: T[] | null; isMissingDomain: boolean }> {
	try {
		return { records: await query(), isMissingDomain: false };
	} catch (error) {
		const code = (error as { code?: unknown } | null)?.code;
		if (code === 'ENOTFOUND') return { records: [], isMissingDomain: true };
		return { records: code === 'ENODATA' ? [] : null, isMissingDomain: false };
	}
}

/**
 * RFC 5321 section 5.1: the MX records decide, and a domain without any is its
 * own mail host when it has an address. A single `MX 0 .` (RFC 7505) declares
 * that the domain takes no mail.
 */
async function checkDomain(domain: string, resolver: Resolver): Promise<DomainVerdict> {
	const mx = await lookup(() => resolver.resolveMx(domain));
	if (mx.isMissingDomain) return 'undeliverable';
	if (mx.records === null) return 'unknown';
	if (mx.records.some((record) => record.exchange.replace(/\.$/, '') !== '')) return 'deliverable';
	if (mx.records.length > 0) {
		// Only the exact null MX is a statement; any other empty exchange is a broken zone.
		return mx.records.length === 1 && mx.records[0]?.priority === 0 ? 'undeliverable' : 'unknown';
	}
	const [ipv4, ipv6] = await Promise.all([
		lookup(() => resolver.resolve4(domain)),
		lookup(() => resolver.resolve6(domain)),
	]);
	if (ipv4.records?.length || ipv6.records?.length) return 'deliverable';
	return ipv4.records && ipv6.records ? 'undeliverable' : 'unknown';
}

/** Check each distinct domain once, inside {@link CHECK_BUDGET_MS}. */
export async function checkDomains(
	domains: readonly string[]
): Promise<{ undeliverable: string[]; unknown: string[] }> {
	const resolver = new Resolver({ timeout: LOOKUP_TIMEOUT_MS, tries: LOOKUP_TRIES });
	const distinct = [...new Set(domains.map(normalizeDomain))];
	let isOutOfTime = false;
	const budget = setTimeout(() => {
		isOutOfTime = true;
		// Rejects every query in flight, which `lookup` reads as no answer.
		resolver.cancel();
	}, CHECK_BUDGET_MS);
	const undeliverable: string[] = [];
	const unknown: string[] = [];
	try {
		await mapWithConcurrency(distinct, LOOKUP_CONCURRENCY, async (domain) => {
			const cached = cache.get(domain);
			let verdict: DomainVerdict = 'unknown';
			if (cached && cached.expiresAt > Date.now()) {
				verdict = cached.verdict;
			} else if (!isOutOfTime && domain && domain.length <= MAX_DOMAIN_LENGTH) {
				verdict = await checkDomain(domain, resolver);
				if (verdict !== 'unknown') {
					if (cache.size >= CACHE_MAX_DOMAINS) cache.clear();
					cache.set(domain, { verdict, expiresAt: Date.now() + CACHE_TTL_MS });
				}
			}
			if (verdict === 'undeliverable') undeliverable.push(domain);
			if (verdict === 'unknown') unknown.push(domain);
		});
	} finally {
		clearTimeout(budget);
	}
	return { undeliverable, unknown };
}

/**
 * The dashboard's check. Domains missing from both lists can receive mail; the
 * lists carry the {@link normalizeDomain} spelling.
 */
// authz: `contacts:manage` is enforced by the inherited-identity
// `import.assertCanImport` query before any lookup runs.
export const checkMailDomains = authedAction({
	args: { domains: v.array(v.string()) },
	handler: async (ctx, args): Promise<{ undeliverable: string[]; unknown: string[] }> => {
		const { userId } = await ctx.runQuery(internal.contacts.import.assertCanImport, {});
		if (args.domains.length > MAX_DOMAINS_PER_CHECK) {
			throwInvalidInput(`Cannot check more than ${MAX_DOMAINS_PER_CHECK} domains at once`);
		}
		const limit = await rateLimiter.limit(ctx, 'importDomainCheck', { key: userId });
		if (!limit.ok) return { undeliverable: [], unknown: args.domains.map(normalizeDomain) };
		return await checkDomains(args.domains);
	},
});
