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

/**
 * Whether the links in an element keep their colour in dark mode: those of a button
 * and of a surface or highlight that keeps its background do, those on a dark
 * background do not. `null` for an element that leaves it to the one around it.
 */
const keepsLinkColor = (name: string, attributes: string): boolean | null => {
	if (/ class="(?:[^"]* )?owlat-dark-box[ "]/.test(attributes)) return false;
	const keeps =
		/ class="(?:[^"]* )?owlat-(?:button|own-bg)[ "]/.test(attributes) ||
		(name === 'span' &&
			/ style="[^"]*background/.test(attributes) &&
			!/ style="[^"]*transparent/.test(attributes));
	return keeps || null;
};

/**
 * Names the links that take the dark link colour, for Outlook.com: it drops
 * `:not()`, with which the rules for other clients leave out the rest.
 */
export const markLinks = (html: string): string => {
	/** The open elements that change what links do, and how many of their name are open in each. */
	const surfaces: { name: string; open: number; keeps: boolean }[] = [];
	return html.replace(
		MARKUP,
		(tag, closing: string | undefined, rawName: string | undefined, attributes: string) => {
			if (!rawName) return tag;
			const name = rawName.toLowerCase();
			const around = surfaces[surfaces.length - 1];
			const isKept = around?.keeps ?? false;
			const keeps = closing ? null : keepsLinkColor(name, attributes);
			if (keeps !== null && keeps !== isKept) {
				surfaces.push({ name, open: 1, keeps });
				return tag;
			}
			if (around && name === around.name) {
				around.open += closing ? -1 : 1;
				if (around.open === 0) surfaces.pop();
			}
			if (closing || isKept || name !== 'a') return tag;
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
