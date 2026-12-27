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
import { organizationalDomain } from '@owlat/shared/spfAlignment';
import { extractUrls, scanExtractedUrls, textUrlsBeyond } from './phishingUrls.js';
import { isExtensionAllowed } from '../files/filePolicy.js';
import { decodeHtmlEntities } from './htmlEntities.js';
import { contentScanParts, removeSpans, replaceTags } from './htmlScan.js';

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
 * @param htmlContent - Email HTML body content. Over MAX_CONTENT_SCAN_CHARS
 *   code units only its start and its end are scanned, and a flag that alone
 *   makes the message `suspicious` says so
 * @param message - What else the message carries: the headers (`from`,
 *   `replyTo`) for the header-aware rules (sender-impersonation), which no-op
 *   without them, and the stored `plainText` part, capped like the HTML. The
 *   two parts are one message, so wording or a link in both counts once.
 * @returns ContentScanResult with score, flags, and level
 */
export function scanContent(
	subject: string,
	htmlContent: string,
	message?: { from?: string; replyTo?: string; plainText?: string }
): ContentScanResult {
	const htmlParts = contentScanParts(htmlContent);
	const textParts = contentScanParts(message?.plainText ?? '');
	const htmlUrls = htmlParts.flatMap(extractUrls);
	const input: ScanInput = {
		subject,
		html: htmlParts.join('\n'),
		// No rule's pattern matches a NUL, so no phrase spans two parts.
		text: [
			...htmlParts.map(stripHtml),
			...textParts.map((part) => part.replace(/\s+/g, ' ').trim()),
		]
			.filter(Boolean)
			.join('\u0000'),
		urls: [...htmlUrls, ...textUrlsBeyond(textParts.join('\n'), htmlUrls)],
		from: message?.from,
		replyTo: message?.replyTo,
	};

	const flags: ContentFlag[] = [];
	if (htmlParts.length > 1 || textParts.length > 1) {
		flags.push({
			type: 'suspicious_pattern',
			severity: 'high',
			description: 'The body is too long to scan: only its start and its end were read',
		});
	}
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

/** Schemes that carry their own page or program instead of opening a site. */
const DANGEROUS_SCHEME = /^(?:javascript|vbscript|data):/i;

/**
 * Whether the content tries to pass for someone else, for a caller that is
 * ready to overlook ordinary spam wording from a sender it can identify.
 *
 * Any one of these is enough:
 * - a link that shows one organisation's address and opens another's;
 * - a link to a known phishing pattern or a dangerous scheme;
 * - look-alike letters in the domain a link opens, or in the sender domain;
 * - a request for a password or payment data next to a link that leaves the
 *   sender's site, or two such requests.
 *
 * `links` carry the verdict of the reader's own marker (`judgedLinks` in
 * `@owlat/shared/postboxLinkTransparency`), so the two cannot disagree. The name
 * of a shared document ("Offer.pdf") is the one address that does not count.
 *
 * `ownDomain` is the domain the message is proven to come from. A link that
 * opens that organisation's site is not a disguise, and neither is a link that
 * names it and goes through a click tracker first; where such a link goes is
 * still checked.
 */
export function hasPhishingSigns(
	content: {
		text: string;
		links: ReadonlyArray<{ href: string; host: string | null; shownHost: string | null }>;
	},
	sender: { from?: string; ownDomain?: string }
): boolean {
	const own = organizationalDomain(sender.ownDomain ?? '');
	const foreign = content.links.flatMap(({ host, shownHost }) => {
		const opens = organizationalDomain(host ?? '');
		return host && opens !== own ? [{ host, opens, shownHost }] : [];
	});
	const isDisguised =
		foreign.some(({ opens, shownHost }) => {
			if (!shownHost || isExtensionAllowed(shownHost)) return false;
			const shows = organizationalDomain(shownHost);
			return shows !== opens && shows !== own;
		}) ||
		content.links.some(({ href }) => DANGEROUS_SCHEME.test(href)) ||
		// Only the host, since these patterns read a URL more loosely than a browser.
		scanExtractedUrls(foreign.map(({ host }) => ({ href: `https://${host}/`, text: '' }))).some(
			(flag) => flag.type === 'phishing_url'
		) ||
		scanHomoglyphs(content.links.map(({ href }) => ({ href, text: '' }))).length > 0 ||
		scanSenderImpersonation(sender.from).some(
			(flag) => flag.type === 'sender_impersonation' && flag.severity === 'high'
		);
	if (isDisguised) return true;
	const requests = scanProhibitedContent(content.text).length;
	return requests > 1 || (requests > 0 && foreign.length > 0);
}

// Pluggability primitives (the public extension surface)
export { contentRules, registerContentRule, unregisterContentRule } from './rule.js';
export type { ContentScanRule, ScanInput } from './rule.js';
export { MAX_CONTENT_SCAN_CHARS } from './htmlScan.js';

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
