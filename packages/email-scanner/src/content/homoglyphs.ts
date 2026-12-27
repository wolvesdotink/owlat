/**
 * Homoglyph / Unicode Spoofing Detection
 *
 * Detects mixed-script content and confusable characters in URLs and link text.
 * These techniques are commonly used in sophisticated phishing attacks where
 * Latin characters are replaced with visually identical Cyrillic, Greek, or
 * other Unicode characters to spoof domain names.
 *
 * Examples:
 * - Cyrillic 'а' (U+0430) vs Latin 'a' (U+0061)
 * - Cyrillic 'о' (U+043E) vs Latin 'o' (U+006F)
 * - Greek 'ο' (U+03BF) vs Latin 'o' (U+006F)
 */

import type { ContentFlag } from '../types.js';
import { decodeHtmlEntities } from './htmlEntities.js';
import { linkHost } from './phishingUrls.js';
import { decodeLabel } from './punycode.js';
import { registerContentRule } from './rule.js';

// ============ UNICODE SCRIPT RANGES ============

interface ScriptRange {
	name: string;
	ranges: Array<[number, number]>;
}

const SCRIPT_RANGES: ScriptRange[] = [
	{
		name: 'Cyrillic',
		ranges: [
			[0x0400, 0x04ff], // Cyrillic
			[0x0500, 0x052f], // Cyrillic Supplement
			[0x2de0, 0x2dff], // Cyrillic Extended-A
			[0xa640, 0xa69f], // Cyrillic Extended-B
		],
	},
	{
		name: 'Greek',
		ranges: [
			[0x0370, 0x03ff], // Greek and Coptic
			[0x1f00, 0x1fff], // Greek Extended
		],
	},
	{
		name: 'Armenian',
		ranges: [
			[0x0530, 0x058f], // Armenian
		],
	},
	{
		name: 'Georgian',
		ranges: [
			[0x10a0, 0x10ff], // Georgian
		],
	},
];

// ============ CONFUSABLE CHARACTER MAP ============

/**
 * Map of Unicode characters that are visually confusable with Latin characters.
 * Key: confusable codepoint, Value: the Latin character it mimics.
 */
const CONFUSABLE_MAP: Map<number, string> = new Map([
	// Cyrillic → Latin lookalikes
	[0x0430, 'a'], // а → a
	[0x0441, 'c'], // с → c
	[0x0435, 'e'], // е → e
	[0x04bb, 'h'], // һ → h
	[0x0456, 'i'], // і → i
	[0x0458, 'j'], // ј → j
	[0x043a, 'k'], // к → k (lowercase)
	[0x043e, 'o'], // о → o
	[0x0440, 'p'], // р → p
	[0x0455, 's'], // ѕ → s
	[0x0443, 'y'], // у → y (visually closer to 'y' in most sans-serif fonts)
	[0x0445, 'x'], // х → x
	[0x04cf, 'l'], // ӏ → l
	[0x0501, 'd'], // ԁ → d
	[0x051b, 'q'], // ԛ → q
	[0x051d, 'w'], // ԝ → w
	[0x0475, 'v'], // ѵ → v
	[0x0410, 'A'], // А → A
	[0x0412, 'B'], // В → B
	[0x0421, 'C'], // С → C
	[0x0415, 'E'], // Е → E
	[0x041d, 'H'], // Н → H
	[0x0406, 'I'], // І → I
	[0x041a, 'K'], // К → K
	[0x041c, 'M'], // М → M
	[0x041e, 'O'], // О → O
	[0x0420, 'P'], // Р → P
	[0x0405, 'S'], // Ѕ → S
	[0x0422, 'T'], // Т → T
	[0x0425, 'X'], // Х → X

	// Greek → Latin lookalikes
	[0x03bf, 'o'], // ο → o
	[0x03b1, 'a'], // α → a (close enough in many fonts)
	[0x03b5, 'e'], // ε → e (similar)
	[0x03b9, 'i'], // ι → i
	[0x03ba, 'k'], // κ → k
	[0x03bd, 'v'], // ν → v
	[0x03c1, 'p'], // ρ → p
	[0x03c4, 't'], // τ → t (similar in sans-serif)
	[0x03c5, 'u'], // υ → u
	[0x039f, 'O'], // Ο → O
	[0x0391, 'A'], // Α → A
	[0x0392, 'B'], // Β → B
	[0x0395, 'E'], // Ε → E
	[0x0397, 'H'], // Η → H
	[0x0399, 'I'], // Ι → I
	[0x039a, 'K'], // Κ → K
	[0x039c, 'M'], // Μ → M
	[0x039d, 'N'], // Ν → N
	[0x03a1, 'P'], // Ρ → P
	[0x03a4, 'T'], // Τ → T
	[0x03a5, 'Y'], // Υ → Y
	[0x0396, 'Z'], // Ζ → Z
]);

// ============ DETECTION FUNCTIONS ============

/** Detect which of the scripts with Latin look-alikes are present in a string. */
function detectScripts(text: string): Set<string> {
	const scripts = new Set<string>();

	for (let i = 0; i < text.length; i++) {
		const codePoint = text.codePointAt(i);
		if (codePoint === undefined) continue;

		// Skip ASCII and common punctuation/symbols
		if (codePoint < 0x0100) continue;

		for (const script of SCRIPT_RANGES) {
			for (const [start, end] of script.ranges) {
				if (codePoint >= start && codePoint <= end) {
					scripts.add(script.name);
					break;
				}
			}
		}

		// Handle surrogate pairs
		if (codePoint > 0xffff) i++;
	}

	return scripts;
}

/**
 * Convert a string by replacing confusable characters with their Latin equivalents.
 * This reveals what the text "looks like" to a human reader.
 */
export function deconfuse(text: string): string {
	let result = '';
	for (let i = 0; i < text.length; i++) {
		const codePoint = text.codePointAt(i);
		if (codePoint === undefined) {
			result += text[i];
			continue;
		}

		const mimic = CONFUSABLE_MAP.get(codePoint);
		if (mimic) {
			result += mimic;
		} else {
			result += String.fromCodePoint(codePoint);
		}

		// Handle surrogate pairs
		if (codePoint > 0xffff) i++;
	}
	return result;
}

// ============ LOOK-ALIKE DOMAINS ============

/**
 * Names worth imitating with a word that uses no Latin letter, or only accented
 * ones. Such a word may just as well be an honest one in its own language, so
 * it has to spell one of these before it counts.
 */
const IMITATED_NAMES = new Set([
	'amazon',
	'apple',
	'chase',
	'cisco',
	'facebook',
	'google',
	'microsoft',
	'paypal',
	'skype',
	'yahoo',
]);

/** The dots a browser accepts between the labels of a domain. */
const LABEL_SEPARATOR = /[.\u3002\uff0e\uff61]/;

const withoutAccents = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '');

/**
 * The Latin letters a word looks like, without accents and case. Some letters
 * look Latin only as capitals and some only in lower case, so both are read.
 */
function skeleton(word: string): string {
	return deconfuse(deconfuse(withoutAccents(word)).toLowerCase());
}

/**
 * How `domain` imitates another one, in words that follow its name, or
 * undefined when it does not. Punycode is decoded first, so a domain is judged
 * the same in either spelling.
 *
 * Each word of a label is judged by itself. An honest name keeps to one
 * alphabet, but may stand next to a Latin word or under a Latin top-level
 * domain.
 */
export function describeLookalike(domain: string): string | undefined {
	const labels = domain.split(LABEL_SEPARATOR).map(decodeLabel);
	let imitates = false;
	const mixed = new Set<string>();
	for (const word of labels.flatMap((label) => label.split('-'))) {
		const scripts = detectScripts(word);
		if (/\p{Script=Latin}/u.test(word)) scripts.add('Latin');
		if (scripts.size > 1) for (const script of scripts) mixed.add(script);
		else if (/\P{ASCII}/u.test(word) && IMITATED_NAMES.has(skeleton(word))) imitates = true;
	}
	if (!imitates && mixed.size === 0) return undefined;
	const shown = labels.join('.');
	const reads = imitates ? skeleton(shown) : deconfuse(shown);
	return reads === shown
		? `mixes alphabets (${Array.from(mixed).join(', ')})`
		: `uses look-alike characters: it reads as "${reads}"`;
}

// ============ MAIN SCANNER ============

/** The host of a link that no browser opens, as it is written. */
function writtenHost(href: string): string | undefined {
	const authority = /^(?:https?:)?\/\/([^/\\?#]+)/i.exec(decodeHtmlEntities(href).trim())?.[1];
	return authority?.slice(authority.lastIndexOf('@') + 1).split(':', 1)[0];
}

/** The runs of a link's text that a domain can be written with. */
const DOMAIN_LIKE = /[\p{L}\p{N}\p{M}.\u3002\uff0e\uff61-]+/gu;

/** Two labels with a dot between them. */
const HAS_LABELS = /[^.\u3002\uff0e\uff61][.\u3002\uff0e\uff61][^.\u3002\uff0e\uff61]/;

/**
 * Scan URLs and link text for domains that imitate another one with letters of
 * a different script.
 *
 * @param urls - Array of extracted URLs with their display text
 * @returns Array of content flags for detected spoofing attempts
 */
export function scanHomoglyphs(urls: Array<{ href: string; text: string }>): ContentFlag[] {
	const flags: ContentFlag[] = [];

	for (const { href, text } of urls) {
		const domain = linkHost(href) || writtenHost(href);
		if (!domain) continue;

		const lookalike = describeLookalike(domain);
		if (lookalike) {
			flags.push({
				type: 'homoglyph_spoofing',
				severity: 'high',
				description: `Domain "${domain}" ${lookalike}`,
				match: href,
			});
		}

		for (const [shown] of decodeHtmlEntities(text).matchAll(DOMAIN_LIKE)) {
			const shownLookalike = HAS_LABELS.test(shown) && describeLookalike(shown);
			if (!shownLookalike) continue;
			flags.push({
				type: 'homoglyph_spoofing',
				severity: 'high',
				description: `Link text "${text}" ${shownLookalike}`,
				match: text,
			});
			break;
		}
	}

	return flags;
}

registerContentRule({
	id: 'homoglyphs',
	scan: ({ urls }) => scanHomoglyphs(urls),
});
