/**
 * Shared link-transform helpers. Block modules that emit `<a href>` apply these
 * to give callers a single chokepoint for UTM injection, click tracking, etc.
 *
 * Both functions are no-ops when `ctx.linkTransform` is undefined.
 */

import type { RenderContext } from '../types';
import { sanitizeUrl, escapeAttr } from '../sanitize';

/** A comment, which may hold tags for Outlook on Windows only, or a tag. */
const MARKUP = /<!--[\s\S]*?-->|<(\/?)([a-z][^\s/>]*)((?:[^"'>]|"[^"]*"|'[^']*')*)>/gi;

/** A button label, or a surface or highlight that keeps its colours in dark mode. */
const keepsLinkColor = (name: string, attributes: string): boolean =>
	/ class="(?:[^"]* )?owlat-(?:button|own-bg)[ "]/.test(attributes) ||
	(name === 'span' &&
		/ style="[^"]*background/.test(attributes) &&
		!/ style="[^"]*transparent/.test(attributes));

/**
 * Names the links that take the dark link colour, for Outlook.com: it drops
 * `:not()`, with which the rules for other clients leave out the rest.
 */
export const markLinks = (html: string): string => {
	/** The open element whose links keep their colours, and how many of its name are open. */
	let kept: { name: string; open: number } | null = null;
	return html.replace(
		MARKUP,
		(tag, closing: string | undefined, rawName: string | undefined, attributes: string) => {
			if (!rawName) return tag;
			const name = rawName.toLowerCase();
			if (kept) {
				if (name === kept.name) kept.open += closing ? -1 : 1;
				if (kept.open === 0) kept = null;
				return tag;
			}
			if (closing) return tag;
			if (keepsLinkColor(name, attributes)) {
				kept = { name, open: 1 };
				return tag;
			}
			if (name !== 'a') return tag;
			return / class="/.test(tag)
				? tag.replace(' class="', ' class="owlat-link ')
				: `${tag.slice(0, -1)} class="owlat-link">`;
		}
	);
};

/**
 * Apply `ctx.linkTransform` to a URL if configured, then re-sanitize the result
 * to block javascript:/data: injection through a malicious transform.
 */
export const transformUrl = (
	url: string,
	blockType: string,
	blockId: string,
	ctx: RenderContext
): string => {
	if (!ctx.linkTransform || !url) return url;
	const transformed = ctx.linkTransform(url, { blockType, blockId });
	return sanitizeUrl(transformed);
};

/**
 * Walk every `href` in an HTML fragment (text-block rich-text output) through
 * `transformUrl`. Used by text/button/menu/social blocks that embed links.
 */
export const transformHtmlLinks = (
	html: string,
	blockType: string,
	blockId: string,
	ctx: RenderContext
): string => {
	if (!ctx.linkTransform) return html;
	return html.replace(/href="([^"]*)"/g, (_match, url: string) => {
		return `href="${escapeAttr(transformUrl(url, blockType, blockId, ctx))}"`;
	});
};
