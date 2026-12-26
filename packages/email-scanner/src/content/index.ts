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
import {
	extractUrls,
	linkTargetDomain,
	linkTextDomain,
	scanExtractedUrls,
} from './phishingUrls.js';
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
 * Whether the content tries to pass for someone else, for a caller that is
 * ready to overlook ordinary spam wording from a sender it can identify.
 *
 * One sign that has no innocent reading is enough: a link to a known phishing
 * pattern or a dangerous scheme, look-alike letters in a link or in the sender
 * domain. The signs honest mail shows too (a link whose text names another site,
 * a request to confirm a password) count together, against the same threshold
 * that marks content as spam. An internationalised sender domain is no sign by
 * itself.
 *
 * `ownDomain` is the domain the message is proven to come from. A link that
 * opens that organisation's site is not a disguise, and neither is a link that
 * names it and goes through a click tracker first; where such a link goes is
 * still checked.
 */
export function hasPhishingSigns(
	htmlContent: string,
	sender: { from?: string; ownDomain?: string }
): boolean {
	const html = capContentScanInput(htmlContent);
	const own = organizationalDomain(sender.ownDomain ?? '');
	const isOwn = (domain: string | null) =>
		own !== '' && domain !== null && organizationalDomain(domain) === own;
	const links = extractUrls(html);
	const foreign = links
		.filter((link) => !isOwn(linkTargetDomain(link.href)))
		.map((link) => (isOwn(linkTextDomain(link.text)) ? { ...link, text: '' } : link));
	const linkFlags = scanExtractedUrls(foreign);
	const isDisguised =
		scanHomoglyphs(links).length > 0 ||
		linkFlags.some((flag) => flag.type === 'phishing_url') ||
		scanSenderImpersonation(sender.from).some(
			(flag) => flag.type === 'sender_impersonation' && flag.severity === 'high'
		);
	if (isDisguised) return true;
	const weak = [
		...linkFlags.filter((flag) => flag.type === 'url_mismatch'),
		...scanProhibitedContent(stripHtml(html)),
	];
	return levelForScore(calculateScore(weak)) === 'blocked';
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
