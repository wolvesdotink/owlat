/**
 * Content Scanner — Main Orchestrator
 *
 * Built-in scan rules (spam keywords, phishing URLs, homoglyphs, subject
 * analysis, prohibited content) register themselves via the contentRules
 * registry when their modules are loaded. scanContent() iterates the
 * registry instead of calling each rule directly, which lets third
 * parties install additional rules through registerContentRule().
 *
 * Import order below determines registration order, which determines flag
 * iteration order — kept identical to the historical hand-coded order so
 * existing snapshots and behavior tests stay green.
 */

import type { ContentFlag, ContentScanResult, ContentScanLevel } from '../types.js';
import { contentRules, type ScanInput } from './rule.js';
import { textClaimedHost } from '@owlat/shared/postboxLinkTransparency';
import { hasPublicSuffix, organizationalDomain } from '@owlat/shared/spfAlignment';
import { extractUrls, scanExtractedUrls } from './phishingUrls.js';
import { decodeHtmlEntities } from './htmlEntities.js';
import { capContentScanInput, removeSpans, replaceTags } from './htmlScan.js';

// Side-effect imports — each module registers its rule(s) at load time, in
// first-import order. phishing-urls is loaded by the extractUrls import above,
// so it registers first:
//   phishing-urls → spam-keywords → homoglyphs
//     → caps-abuse + excessive-punctuation (both from subjectAnalysis)
//     → prohibited-content
import './spamKeywords.js';
import { scanHomoglyphs } from './homoglyphs.js';
import './subjectAnalysis.js';
import { scanProhibitedContent } from './prohibitedContent.js';
// Header-aware rule — no-ops unless scanContent is given From/Reply-To. Ordered
// last so its flags append after the body/URL rules (stable iteration order).
import { scanSenderImpersonation } from './senderImpersonation.js';

/**
 * Strip HTML tags to get plain text for keyword scanning.
 */
function stripHtml(html: string): string {
	// Forward scans, not lazy regexes: the body is sender-controlled.
	const withoutStyle = removeSpans(html, /<style/gi, /<\/style>/gi, true);
	const withoutScript = removeSpans(withoutStyle, /<script/gi, /<\/script>/gi, true);
	const withoutComments = removeSpans(withoutScript, /<!--/g, /-->/g, false);
	const withoutMarkup = replaceTags(withoutComments, ' ').replace(/&nbsp;/gi, ' ');
	return decodeHtmlEntities(withoutMarkup).replace(/\s+/g, ' ').trim();
}

/**
 * Calculate a numeric score from content flags based on severity.
 */
function calculateScore(flags: ContentFlag[]): number {
	let score = 0;
	for (const flag of flags) {
		switch (flag.severity) {
			case 'high':
				score += 20;
				break;
			case 'medium':
				score += 10;
				break;
			case 'low':
				score += 3;
				break;
		}
	}
	return Math.min(100, score);
}

/**
 * Determine the content-scan level from a 0–100 score. Exported as the single
 * source of truth for the score→level boundaries so callers that combine scores
 * (e.g. the campaign send path adds a URL-reputation score) classify the result
 * the same way the scanner does instead of re-implementing the thresholds.
 */
export function levelForScore(score: number): ContentScanLevel {
	if (score >= 40) return 'blocked';
	if (score >= 15) return 'suspicious';
	return 'clean';
}

/**
 * Scan email content for spam, phishing, homoglyph spoofing, and prohibited patterns.
 *
 * Pre-processes the inputs once (HTML strip, URL extraction) then dispatches
 * to every rule installed in the contentRules registry. Rule errors do not
 * abort the scan — the failing rule is skipped so a misbehaving plugin
 * cannot silently drop legitimate flags from healthy rules.
 *
 * @param subject - Email subject line
 * @param htmlContent - Email HTML body content; only the first
 *   MAX_CONTENT_SCAN_CHARS code units are scanned
 * @param headers - Optional message headers (`from`, `replyTo`) for the
 *   header-aware rules (sender-impersonation). Omitted by legacy callers, in
 *   which case those rules no-op.
 * @returns ContentScanResult with score, flags, and level
 */
export function scanContent(
	subject: string,
	htmlContent: string,
	headers?: { from?: string; replyTo?: string }
): ContentScanResult {
	const html = capContentScanInput(htmlContent);
	const text = stripHtml(html);
	const urls = extractUrls(html);
	const input: ScanInput = {
		subject,
		html,
		text,
		urls,
		from: headers?.from,
		replyTo: headers?.replyTo,
	};

	const flags: ContentFlag[] = [];
	for (const rule of contentRules.values()) {
		try {
			flags.push(...rule.scan(input));
		} catch (err) {
			// A misbehaving rule must not poison the whole scan.
			// Surface the failure via a flag so the operator can track it down.
			flags.push({
				type: 'suspicious_pattern',
				severity: 'low',
				description: `Content rule "${rule.id}" threw: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	const score = calculateScore(flags);
	const level = levelForScore(score);

	return {
		score,
		pass: level === 'clean',
		flags,
		level,
	};
}

/**
 * The site a link's text shows, by the test behind the reader's own marker, or
 * null. One such link is enough for {@link hasPhishingSigns}, so the name of a
 * shared file ("Offer.pdf", "Photos.zip") must not count as a site. An address
 * written out with its scheme is no file name.
 */
function shownSite(text: string): string | null {
	// The URL parser keeps a comma or quote mark after the name as part of the host.
	const host = textClaimedHost(text)?.replace(/[^a-z0-9]+$/, '');
	if (!host) return null;
	if (/^https?:/i.test(text)) return host;
	const isFileName = host.endsWith('.zip') && !/[/?#:]/.test(text);
	return hasPublicSuffix(host) && !isFileName ? host : null;
}

/** A link address without what the URL parser drops: blanks and control characters. */
function cleanHref(href: string): string {
	return href.replace(/[\t\n\r]/g, '').replace(/^[\p{Cc}\s]+|[\p{Cc}\s]+$/gu, '');
}

/** Schemes that carry their own page or program instead of opening a site. */
const DANGEROUS_SCHEME = /^(?:javascript|vbscript|data):/i;

/**
 * The host a link opens, by the URL parser a browser uses, and the same host as
 * it is written, for look-alike letters that the parser turns into punycode.
 * Null for a link that opens no web page.
 */
function linkHost(href: string): { host: string; written: string } | null {
	try {
		const url = new URL(/^[/\\]{2}/.test(href) ? `https:${href}` : href);
		if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
		const authority = href.replace(/^(?:https?:)?[/\\]*/i, '').split(/[/\\?#]/)[0] ?? '';
		const written = authority.slice(authority.lastIndexOf('@') + 1);
		return { host: url.hostname.toLowerCase(), written: decodeURIComponent(written) };
	} catch {
		return null;
	}
}

/**
 * Whether the content tries to pass for someone else, for a caller that is
 * ready to overlook ordinary spam wording from a sender it can identify.
 *
 * Any one of these is enough:
 * - a link to a known phishing pattern or a dangerous scheme;
 * - look-alike letters in the domain a link opens or shows, or in the sender
 *   domain;
 * - a link that shows one organisation's domain and opens another's;
 * - a request for a password or payment data next to a link that leaves the
 *   sender's site, or two such requests.
 *
 * Letters of another alphabet in a link's wording, or in an internationalised
 * sender domain, are no sign by themselves.
 *
 * `content` is what a person can see, found by an HTML parser and with character
 * references decoded. This package has no parser, and a link that a browser
 * shows but a pattern over the markup misses would go unchecked.
 *
 * `ownDomain` is the domain the message is proven to come from. A link that
 * opens that organisation's site is not a disguise, and neither is a link that
 * names it and goes through a click tracker first; where such a link goes is
 * still checked.
 */
export function hasPhishingSigns(
	content: { text: string; links: ReadonlyArray<{ href: string; text: string }> },
	sender: { from?: string; ownDomain?: string }
): boolean {
	const own = organizationalDomain(sender.ownDomain ?? '');
	const links = content.links.map((link) => {
		// Invisible characters must not split a name that looks whole to the reader,
		// and a full stop after the name is the sentence's.
		const text = link.text
			.replace(/\p{Cf}/gu, '')
			.trim()
			.replace(/(?<!\.)\.+$/, '');
		const shown = shownSite(text);
		const href = cleanHref(link.href);
		const target = linkHost(href);
		return {
			isDangerous: DANGEROUS_SCHEME.test(href),
			// Only the host, since the rules below read a URL more loosely than a browser.
			href: `https://${target?.host ?? ''}/`,
			written: `https://${target?.written ?? ''}/`,
			// Only the site the text names. The rest is wording, in any alphabet.
			site: shown ? text.replace(/^https?:\/\//i, '').replace(/[/?#].*$/s, '') : '',
			shown: organizationalDomain(shown ?? ''),
			target: organizationalDomain(target?.host ?? ''),
		};
	});
	const foreign = links.filter((link) => own === '' || link.target !== own);
	const isDisguised =
		links.some((link) => link.isDangerous) ||
		scanHomoglyphs(links.map((link) => ({ href: link.written, text: link.site }))).length > 0 ||
		scanExtractedUrls(foreign.map((link) => ({ href: link.href, text: '' }))).some(
			(flag) => flag.type === 'phishing_url'
		) ||
		foreign.some(
			(link) =>
				link.shown !== '' && link.target !== '' && link.shown !== link.target && link.shown !== own
		) ||
		scanSenderImpersonation(sender.from).some(
			(flag) => flag.type === 'sender_impersonation' && flag.severity === 'high'
		);
	if (isDisguised) return true;
	const requests = scanProhibitedContent(content.text).length;
	return requests > 1 || (requests > 0 && foreign.some((link) => link.target !== ''));
}

// Pluggability primitives (the public extension surface)
export { contentRules, registerContentRule, unregisterContentRule } from './rule.js';
export type { ContentScanRule, ScanInput } from './rule.js';

// Re-export sub-scanners for individual use
export { scanSpamKeywords } from './spamKeywords.js';
export { scanPhishingUrls, extractUrls, extractDomain } from './phishingUrls.js';
export { scanHomoglyphs, deconfuse } from './homoglyphs.js';
export { scanProhibitedContent } from './prohibitedContent.js';
export { scanCapsAbuse, scanExcessivePunctuation } from './subjectAnalysis.js';
export {
	scanSenderImpersonation,
	extractHeaderDomain,
	registrableDomain,
} from './senderImpersonation.js';
