/**
 * Phishing URL Scanner
 *
 * Detects phishing URLs, URL shorteners, and anchor text/href mismatches.
 * Migrated from apps/api/convex/lib/contentScanner.ts with enhancements.
 */

import { organizationalDomain } from '@owlat/shared/spfAlignment';
import type { ContentFlag } from '../types.js';
import { registerContentRule } from './rule.js';
import { decodeHtmlEntities } from './htmlEntities.js';
import { scanAnchors } from './htmlScan.js';

/** Known phishing domains and patterns */
const PHISHING_DOMAIN_PATTERNS: RegExp[] = [
	// Typosquatting of major brands
	/paypa[l1i]\.(?!com)/i,
	/amaz[o0]n\.(?!com)/i,
	/g[o0]{2}gle\.(?!com)/i,
	/micros[o0]ft\.(?!com)/i,
	/app[l1]e\.(?!com)/i,
	/faceb[o0]{2}k\.(?!com)/i,
	// Suspicious TLDs commonly used in phishing
	/\.(xyz|top|club|buzz|icu|work|monster|quest|sbs)\b/i,
];

/** URL shortener domains (legitimate senders use their own domains) */
const URL_SHORTENERS = new Set([
	'bit.ly',
	'tinyurl.com',
	'goo.gl',
	'ow.ly',
	't.co',
	'is.gd',
	'buff.ly',
	'adf.ly',
	'bl.ink',
	'lnkd.in',
	'soo.gd',
	'clck.ru',
	's.id',
	'cutt.ly',
	'rb.gy',
	'shorturl.at',
	'tiny.cc',
]);

/**
 * Extract all URLs from HTML content: every `<a>` with an `href`
 * (double-quoted, single-quoted, or unquoted as HTML5 allows) and a closing
 * `</a>`, with its link text. Unquoted hrefs have to be seen too, or they would
 * be invisible to every downstream URL check (phishing/mismatch/homoglyph/Safe
 * Browsing). One forward pass over the input.
 */
export function extractUrls(html: string): Array<{ href: string; text: string }> {
	return scanAnchors(html);
}

/**
 * A web address as a mail client links it in plain text: one with a scheme, one
 * starting with `www.`, or a host followed by a path. A bare host counts only in
 * ASCII, with its slash and a top-level domain of letters, so neither a missing
 * space after a full stop nor a price such as `9.99/month` is an address.
 * A second scheme inside a run starts the next address, unless it follows `=` or
 * `/`, where it is part of the first one. The lookbehind lets a run of host
 * characters start one attempt only, which keeps the scan linear.
 */
const TEXT_URL =
	/(?:https?:\/\/|(?<![\w.-])www\.)(?:(?!(?<![=/])https?:\/\/)[^\s<>"{}|\\^`[\]“”„‘’‚«»‹›…])+|(?<![\w.@-])(?:[a-z0-9-]+\.)+(?:[a-z]{2,}|xn--[a-z0-9-]+)\/[^\s<>"{}|\\^`[\]“”„‘’‚«»‹›…]*/gi;

const URL_TRAILER = new Set(".,;:!?'*_)");

/** The distinct web addresses in a plain-text body, in order. */
export function extractTextUrls(text: string): string[] {
	const urls = new Set<string>();
	for (const [run] of text.matchAll(TEXT_URL)) {
		let end = run.length;
		while (URL_TRAILER.has(run[end - 1] ?? '')) end--;
		const address = run.slice(0, end);
		const url = /^https?:/i.test(address)
			? address.replace(/^https?/i, (scheme) => scheme.toLowerCase())
			: `http://${address}`;
		if (extractDomain(url)?.includes('.')) urls.add(url);
	}
	return [...urls];
}

/**
 * The links of a plain-text body to judge beside those of its HTML. Every rule
 * reads only the host of a link without a label, so an address on a host the
 * HTML already links would count one link twice.
 */
export function textUrlsBeyond(
	text: string,
	htmlUrls: ReadonlyArray<{ href: string }>
): Array<{ href: string; text: string }> {
	const linked = new Set(htmlUrls.map(({ href }) => linkHost(href)));
	return extractTextUrls(text)
		.filter((href) => !linked.has(linkHost(href)))
		.map((href) => ({ href, text: '' }));
}

/**
 * Extract domain from URL.
 */
export function extractDomain(url: string, base?: string): string | null {
	try {
		const parsed = new URL(url, base);
		return parsed.hostname.toLowerCase();
	} catch {
		return null;
	}
}

/** What a link without a host of its own resolves to. */
const NO_HOST = 'relative.invalid';

/**
 * The host a link opens, read as a browser reads it. The URL parser decodes the
 * host; decoding the whole address first would move the end of the host.
 */
export function linkHost(href: string): string | null {
	const url = decodeHtmlEntities(href).trim();
	const host = extractDomain(url) ?? extractDomain(url, `https://${NO_HOST}`);
	return host && host !== NO_HOST ? host : null;
}

/**
 * Normalize a URL by decoding percent-encoded characters and HTML entities, to
 * read its scheme and to show it.
 */
function normalizeHref(href: string): string {
	// Browsers tolerate whitespace around a scheme like ` javascript:`, so it
	// must not evade the dangerous-scheme check below.
	let normalized = decodeHtmlEntities(href).trim();
	// Decode percent-encoded characters (handles %2e → . etc.)
	try {
		normalized = decodeURIComponent(normalized);
	} catch {
		// Malformed encoding — use as-is
	}
	return normalized;
}

/**
 * A host without a leading `www.` when both names have the same owner. Below a
 * public suffix (`www.github.io`) `www` is somebody's own name and stays.
 */
function withoutWww(host: string): string {
	if (!host.startsWith('www.')) return host;
	const bare = host.slice('www.'.length);
	return organizationalDomain(host) === organizationalDomain(bare) ? bare : host;
}

/**
 * Scan URLs for phishing patterns, URL shorteners, and anchor mismatches.
 */
export function scanPhishingUrls(html: string): ContentFlag[] {
	return scanExtractedUrls(extractUrls(html));
}

/** {@link scanPhishingUrls} over links that are already extracted. */
export function scanExtractedUrls(urls: Array<{ href: string; text: string }>): ContentFlag[] {
	const flags: ContentFlag[] = [];
	for (const { href: rawHref, text } of urls) {
		// Normalize href to prevent bypass via encoded characters
		const href = normalizeHref(rawHref);

		// Check for data: and javascript: URIs
		if (href.startsWith('data:') || href.startsWith('javascript:')) {
			flags.push({
				type: 'phishing_url',
				severity: 'high',
				description: `Dangerous URI scheme detected: ${href.substring(0, 30)}...`,
				match: href,
			});
			continue;
		}

		const domain = linkHost(rawHref);
		if (!domain) continue;

		// Check for URL shorteners
		if (URL_SHORTENERS.has(domain)) {
			flags.push({
				type: 'url_shortener',
				severity: 'medium',
				description: `URL shortener detected: ${domain}. Use your own domain for links.`,
				match: href,
			});
		}

		// Check for known phishing domain patterns
		for (const pattern of PHISHING_DOMAIN_PATTERNS) {
			if (pattern.test(domain)) {
				flags.push({
					type: 'phishing_url',
					severity: 'high',
					description: `Potentially phishing URL detected: ${domain}`,
					match: href,
				});
				break;
			}
		}

		// Check for anchor text / href mismatch (phishing pattern)
		if (text) {
			const textDomain = extractDomain(text.startsWith('http') ? text : `https://${text}`);
			if (textDomain && withoutWww(domain) !== withoutWww(textDomain) && text.includes('.')) {
				flags.push({
					type: 'url_mismatch',
					severity: 'high',
					description: `Link text "${text}" doesn't match actual URL domain "${domain}" — possible phishing`,
					match: href,
				});
			}
		}
	}

	return flags;
}

registerContentRule({
	id: 'phishing-urls',
	scan: ({ urls }) => scanExtractedUrls(urls),
});
