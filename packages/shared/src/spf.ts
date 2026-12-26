/**
 * SPF record merge primitives — shared between the Convex backend (DNS
 * generation / verification) and the web clients (the DNS-panel coexistence
 * hint), so both agree on how to fold our sending mechanisms into a domain's
 * existing SPF record instead of forking the rule.
 *
 * All pure (no DNS / no Convex). RFC 7208 §3.2 allows exactly ONE `v=spf1`
 * record per host — publishing a second one is a PermError that breaks SPF for
 * every sender at that host. So when a domain already publishes an SPF record
 * (e.g. it sends via Google Workspace), our record must be *merged* into it
 * rather than added alongside.
 */

import { parseIpAddress } from './ipAddress';

/**
 * Matches the complete RFC 7208 version term. Punctuation is not a delimiter:
 * `v=spf1:broken` is an unknown version string, not an SPF record.
 */
const SPF_RECORD_RE = /^\s*v=spf1(?:\s|$)/i;

/** The trailing `all` mechanism, with an optional qualifier (`~-+?`). */
const ALL_MECHANISM_RE = /^[~+?-]?all$/i;

/** The bare version token. */
const VERSION_TOKEN_RE = /^v=spf1$/i;

/**
 * True when a TXT value is an SPF record (`v=spf1` case-insensitively, RFC 7208
 * §3.2 allows leading whitespace).
 */
export function isSpfRecord(txt: string): boolean {
	return SPF_RECORD_RE.test(txt);
}

/** The qualified form of an SPF `all` mechanism (RFC 7208 §4.6.2, §5.1). */
export type SpfAllQualifier = '-all' | '~all' | '?all' | '+all';

/**
 * The qualifier of the record's trailing `all` mechanism, or `null` when the
 * value is not an SPF record ({@link isSpfRecord}) or its last term is not an
 * `all` mechanism — e.g. a record whose policy lives behind `redirect=`, or
 * one with no default result at all. A bare `all` carries the default `+`
 * qualifier. Case-insensitive; the result is lowercased.
 *
 * The one reading of "what does this record do with everyone else" for the
 * value the deliverability checklist tells the operator to publish.
 */
export function spfTrailingAllQualifier(record: string): SpfAllQualifier | null {
	if (!isSpfRecord(record)) return null;
	const terms = record.trim().split(/\s+/);
	const last = terms[terms.length - 1]!;
	if (!ALL_MECHANISM_RE.test(last)) return null;
	const lowered = last.toLowerCase();
	return (lowered === 'all' ? '+all' : lowered) as SpfAllQualifier;
}

/**
 * The mechanism tokens of an SPF record — everything after the `v=spf1` version
 * token, EXCLUDING the trailing `all` mechanism (e.g. `include:_spf.google.com`,
 * `ip4:203.0.113.10`, `a:mail.example.com`, `mx`). Whitespace is normalised.
 */
export function parseSpfMechanisms(record: string): string[] {
	return record
		.trim()
		.split(/\s+/)
		.filter((token) => token !== '')
		.filter((token) => !VERSION_TOKEN_RE.test(token) && !ALL_MECHANISM_RE.test(token));
}

/** An `all` that fails or soft-fails everyone the record does not list. */
const REJECTING_ALL_RE = /^[~-]all$/i;

const REDIRECT_RE = /^redirect=/i;

/**
 * Fold `ours` into `existing`, producing the single `v=spf1` record to publish.
 * The result passes `spfRecordMatches`, the check the operator's record is held
 * to, and its ending is never weaker than `existing`'s:
 *
 *   - every mechanism of `ours` that receivers would not already evaluate
 *     (case-insensitive) goes in BEFORE the `all`, where evaluation stops
 *     (RFC 7208 §4.6.2);
 *   - `existing`'s first `~all` or `-all` stays as it is. A `?all`, `+all` or
 *     bare `all` is dropped, and a record left without an ending gets `~all`.
 *     Terms written after a dropped `all` count again;
 *   - a `redirect=` is ignored next to an `all` (RFC 7208 §6.1), so one that
 *     decided the ending becomes an `include:` of the same domain. An include
 *     carries over who may send but not the target's ending, which this function
 *     cannot look up. `-all` is the one ending that cannot be weaker than it.
 *
 * Idempotent: a record that already carries every mechanism of `ours` and whose
 * only `all`, at its end, is `~all` or `-all` comes back unchanged
 * (whitespace-normalised).
 */
export function mergeSpfRecords(existing: string, ours: string): string {
	const published = existing
		.trim()
		.split(/\s+/)
		.filter((token) => token !== '');
	const hasAll = published.some((token) => ALL_MECHANISM_RE.test(token));
	const tokens = published.filter(
		(token) => !ALL_MECHANISM_RE.test(token) || REJECTING_ALL_RE.test(token)
	);
	const allIndex = tokens.findIndex((token) => REJECTING_ALL_RE.test(token));
	const evaluated = allIndex === -1 ? tokens : tokens.slice(0, allIndex);
	const ignored = allIndex === -1 ? [] : tokens.slice(allIndex + 1);

	const redirect = hasAll ? undefined : evaluated.find((token) => REDIRECT_RE.test(token));
	const kept = redirect ? evaluated.filter((token) => !REDIRECT_RE.test(token)) : evaluated;
	const wanted = [
		...(redirect ? [redirect.replace(REDIRECT_RE, 'include:')] : []),
		...parseSpfMechanisms(ours),
	];
	const present = new Set(kept.map((token) => token.toLowerCase()));
	const added = new Set<string>();
	const additions = wanted.filter((mechanism) => {
		const key = mechanism.toLowerCase();
		if (present.has(key) || added.has(key)) return false;
		added.add(key);
		return true;
	});
	const ending = tokens[allIndex] ?? (redirect ? '-all' : '~all');
	return [
		...kept,
		...additions,
		ending,
		...ignored.filter((token) => !added.has(token.toLowerCase())),
	].join(' ');
}

/** A domain's published SPF record and the single merged record to replace it with. */
export type SpfCoexistenceSuggestion = { existing: string; merged: string };

/**
 * The merged record to publish when the TXT values at a name already hold an
 * SPF record that `ours` would collide with. `null` when there is none (publish
 * `ours` as it is), or when merging would change nothing.
 */
export function suggestSpfMerge(
	txtRecords: readonly string[],
	ours: string
): SpfCoexistenceSuggestion | null {
	const published = txtRecords.find((value) => isSpfRecord(value));
	if (published === undefined) return null;
	// `mergeSpfRecords` normalises whitespace, so compare against the same form.
	const existing = published.trim().replace(/\s+/g, ' ');
	const merged = mergeSpfRecords(published, ours);
	return merged === existing ? null : { existing, merged };
}

/**
 * Does this mechanism token AUTHORIZE its match, or merely describe it?
 *
 * RFC 7208 §4.6.2 — only the default qualifier and the explicit `+` yield `pass`.
 * `-` (fail), `~` (softfail) and `?` (neutral) match the same sources but do NOT
 * authorize them, so `-ip4:203.0.113.10` is the OPPOSITE of an authorization.
 *
 * ONE spelling of that rule for every caller that has to answer "is this sender
 * authorized?" — the exact-IP readiness check below and the dual-transport
 * coexistence check in `./spfCoexistence` must never diverge on it.
 */
export function spfMechanismAuthorizes(token: string): boolean {
	return !/^[?~-]/.test(token.trim());
}

/**
 * Machine-check the exact ip4/ip6 mechanism emitted for a source address.
 *
 * This deliberately does not claim to be a complete SPF evaluator (which would
 * need recursive includes, macros, CIDR math, and DNS lookup limits). It is the
 * conservative Phase-6 readiness check for Owlat's own generated pool record:
 * only an exact mechanism proves that this address was intentionally enabled.
 */
export function spfRecordHasExactIpMechanism(record: string, address: string): boolean {
	const parsed = parseIpAddress(address);
	if (!parsed || !isSpfRecord(record)) return false;
	const prefix = `${parsed.family === 'ipv4' ? 'ip4' : 'ip6'}:`;
	return parseSpfMechanisms(record).some((mechanism) => {
		// The explicit `+` qualifier has the same pass semantics as the default
		// qualifier. Neutral/softfail/fail mechanisms do not authorize a source
		// for this conservative readiness gate.
		const normalizedMechanism = mechanism.toLowerCase().replace(/^\+/, '');
		if (!spfMechanismAuthorizes(mechanism)) return false;
		if (!normalizedMechanism.startsWith(prefix)) return false;
		return parseIpAddress(normalizedMechanism.slice(prefix.length))?.address === parsed.address;
	});
}
