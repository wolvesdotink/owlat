/**
 * The email as a mail client shows it, near enough to design against. It works
 * on the rendered HTML as text, so the renderer and the builder's preview share
 * it. What it cannot show: a client's own default fonts, spacing and dark-mode colours.
 */

import { GMAIL_CSS_LIMIT_CHARS } from '@owlat/shared/emailLimits';
import type { TargetClient } from '../types';
import { wordFontWriter } from '../helpers/outlookFonts';
import { forceColorScheme } from './colorScheme';
import { filterDeclarations, filterRules } from './css';
import { gmailParses } from './gmailCss';
import { clipScrollBoxes, forceIosEngine } from './overflow';
import { clientProfiles, type ClientProfile } from './profiles';
import { drawVml, resolveConditionals, wordCellPadding } from './word';

/**
 * Why a client ignores a whole `<style>` element: it holds CSS the client
 * cannot parse, it crosses the client's size limit (or follows one that does),
 * or the client reads none at all.
 */
export type DroppedStyleReason = 'syntax' | 'limit' | 'none';

export interface ClientSimulation {
	html: string;
	/** Declarations left out, without vendor properties and variables. */
	removedCssDeclarations: number;
	removedElements: number;
	strippedAttributes: number;
	blockedImages: number;
	/** The reasons style elements were dropped, each once. */
	droppedStyles: DroppedStyleReason[];
}

export interface ClientSimulationOptions {
	/** Show the email with the client in this mode; the viewer's own when left out. */
	colorScheme?: 'light' | 'dark';
}

/**
 * Found in the renderer's own second `<style>` element, which Gmail is meant to
 * discard (see `buildStyleBlocks`), so its loss is no news to the author.
 */
const OWN_ENHANCEMENTS = '@keyframes owlat-fade-in';

/** A comment, a `<style>` element or a tag; an attribute value may hold a `>`. */
const MARKUP =
	/<!--[\s\S]*?-->|<style\b([^>]*)>([\s\S]*?)<\/style\s*>|<(\/?)([a-z][\w:-]*)((?:[^"'>]|"[^"]*"|'[^']*')*)>/gi;

const ATTRIBUTE = /(\s+)([^\s=>"'/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g;

const REMOTE_URL = /^\s*(?:https?:)?\/\//i;
const DATA_URL = /^\s*data:/i;

/** Rewrites one client's markup, tag by tag, and counts what it leaves out. */
const createRewriter = (profile: ClientProfile, html: string) => {
	const writeFonts = profile.word ? wordFontWriter(html) : null;
	const shownCss = profile.clipsOverflow ? clipScrollBoxes : (css: string) => css;
	const counts = {
		removedCssDeclarations: 0,
		removedElements: 0,
		strippedAttributes: 0,
		blockedImages: 0,
	};
	const dropped = new Set<DroppedStyleReason>();
	let inBody = false;
	let cssSize = 0;

	const dropStyle = (reason: DroppedStyleReason, css: string): string => {
		if (!css.includes(OWN_ENHANCEMENTS)) dropped.add(reason);
		return '';
	};

	const styleElement = (element: string, attributes: string, css: string): string => {
		if (profile.styles === 'none') {
			dropped.add('none');
			return '';
		}
		if (profile.styles === 'gmail') {
			if (inBody) return '';
			cssSize += css.length;
			if (cssSize > GMAIL_CSS_LIMIT_CHARS) return dropStyle('limit', css);
			if (!gmailParses(css)) return dropStyle('syntax', css);
		}
		const rules = filterRules(css, profile.rules);
		counts.removedCssDeclarations += rules.removed;
		return `<style${attributes}>${shownCss(rules.css)}</style>`;
	};

	/** The attribute's new value with its quotes, or null when it goes. */
	const attributeValue = (tag: string, name: string, quoted: string): string | null => {
		const quote = /^["']/.exec(quoted)?.[0] ?? '';
		const value = quote ? quoted.slice(1, -1) : quoted;
		if (name === 'style') {
			if (profile.rules.dropsCommented && value.includes('/*')) {
				counts.strippedAttributes++;
				return null;
			}
			const kept = filterDeclarations(value, (property, declared) =>
				profile.keepInline(tag, property, declared)
			);
			counts.removedCssDeclarations += kept.removed;
			if (!writeFonts) return `${quote}${shownCss(kept.css)}${quote}`;
			const isCell = tag === 'td' || tag === 'th';
			return `${quote}${writeFonts(isCell ? wordCellPadding(kept.css) : kept.css)}${quote}`;
		}
		if (name === 'srcset' && !profile.srcset) {
			counts.strippedAttributes++;
			return null;
		}
		if (tag === 'img' && (name === 'src' || name === 'srcset')) {
			const blocked = profile.blocksRemoteImages && REMOTE_URL.test(value);
			if (blocked || (!profile.dataImages && DATA_URL.test(value))) {
				if (name === 'src') counts.blockedImages++;
				return null;
			}
		}
		return quoted;
	};

	const tagMarkup = (element: string, closing: string, name: string, rest: string): string => {
		const tag = name.toLowerCase();
		if (tag === 'body' && !closing) inBody = true;
		if (profile.dropTags.has(tag)) {
			if (!closing) counts.removedElements++;
			return '';
		}
		if (tag === 'link' && !profile.fontLinks) return '';
		// `drawVml` reads the VML shapes, whose `style` is not CSS.
		if (closing || !rest || tag.startsWith('v:')) return element;
		let changed = false;
		const attributes = rest.replace(
			ATTRIBUTE,
			(attribute: string, space: string, attributeName: string, quoted?: string) => {
				if (quoted === undefined) return attribute;
				const value = attributeValue(tag, attributeName.toLowerCase(), quoted);
				if (value === quoted) return attribute;
				changed = true;
				return value === null ? '' : `${space}${attributeName}=${value}`;
			}
		);
		return changed ? `<${name}${attributes}>` : element;
	};

	return {
		run: (): string =>
			html.replace(
				MARKUP,
				(
					element: string,
					styleAttributes: string | undefined,
					css: string | undefined,
					closing: string | undefined,
					name: string | undefined,
					rest: string | undefined
				) => {
					if (css !== undefined) return styleElement(element, styleAttributes ?? '', css);
					return name === undefined ? element : tagMarkup(element, closing ?? '', name, rest ?? '');
				}
			),
		result: () => ({ ...counts, droppedStyles: [...dropped] }),
	};
};

export const simulateEmailClient = (
	html: string,
	client: TargetClient,
	{ colorScheme }: ClientSimulationOptions = {}
): ClientSimulation => {
	const profile = clientProfiles[client];
	const source = profile.word ? resolveConditionals(html) : html;
	const rewriter = createRewriter(profile, source);
	let shown = rewriter.run();
	if (profile.word) shown = drawVml(shown);
	shown = forceIosEngine(shown, profile.iosEngine ?? false);
	if (colorScheme) shown = forceColorScheme(shown, colorScheme);
	if (colorScheme === 'dark' && profile.outlookDarkMarkers) {
		shown = shown.replace(/<html\b/i, '<html data-ogsc data-ogsb');
	}
	return { html: shown, ...rewriter.result() };
};
