/**
 * SPF coexistence hint for the desktop setup wizard.
 *
 * RFC 7208 §3.2 allows exactly ONE `v=spf1` record per host, so an SPF value for
 * a domain that already publishes one must be *merged* into it rather than added
 * alongside it.
 *
 * The wizard runs before the server it installs exists, so it resolves the live
 * TXT records itself, over DNS-over-HTTPS. The web build's content security
 * policy blocks that request, and it would tell a third party which domain is
 * being set up. Anything with a backend asks `domains.setupLookups` instead.
 *
 * Fail-soft by design: any network / parse error resolves to `null` (publish
 * ours as-is), because a DoH hiccup must never block the DNS records.
 */
import { suggestSpfMerge, type SpfCoexistenceSuggestion } from '@owlat/shared/spf';
import { dohQuery, DNS_TYPE_TXT } from './doh';

export type { SpfCoexistenceSuggestion };

/**
 * Unwrap a DoH TXT `data` value. Cloudflare returns the TXT payload as one or
 * more double-quoted character-strings (RFC 1035 §3.3.14 splits records over
 * 255 bytes into several); concatenate their contents and drop the surrounding
 * quotes + backslash escapes. Falls back to the trimmed raw value when the
 * payload is not quoted.
 */
function unwrapTxtData(data: string): string {
	const chunks = data.match(/"((?:[^"\\]|\\.)*)"/g);
	if (!chunks) return data.trim();
	return chunks.map((chunk) => chunk.slice(1, -1).replace(/\\(.)/g, '$1')).join('');
}

/**
 * Resolve the TXT records published at `domain` over DNS-over-HTTPS. Returns the
 * (quote-unwrapped) TXT strings, or `[]` on any failure — callers treat an
 * empty result as "nothing to merge".
 */
export async function fetchSpfRecords(domain: string): Promise<string[]> {
	const body = await dohQuery(domain, 'TXT');
	if (!body) return [];
	return (body.Answer ?? [])
		.filter((answer) => answer.type === DNS_TYPE_TXT)
		.map((answer) => unwrapTxtData(answer.data));
}

/**
 * The merged SPF record to suggest for `domain`, or `null` when there is nothing
 * to merge. A failed lookup reads as "nothing published".
 */
export async function computeSpfSuggestion(
	domain: string,
	ourSpfValue: string
): Promise<SpfCoexistenceSuggestion | null> {
	return suggestSpfMerge(await fetchSpfRecords(domain), ourSpfValue);
}
