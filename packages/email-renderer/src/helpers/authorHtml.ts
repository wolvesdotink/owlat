import { parseCssColor, type Rgba } from '@owlat/shared/cssColor';
import type { CommonBlockProperties, RawHtmlBlockContent, TextBlockContent } from '@owlat/shared';
import type { RenderContext } from '../types';
import { sanitizeRawHtml } from '../sanitize';
import { splitDeclarations } from '../simulators/css';
import { forcedTextReadsBetter } from '../styles';
import { copyImportantStyles } from './important';
import { OWN_BACKGROUND_CLASS, OWN_DARK_BACKGROUND_CLASS } from './table';

/**
 * A start tag of sanitized HTML. The dark styles find a `span` with a
 * background by themselves, and an element without an end tag holds no text.
 */
const START_TAG = /<(?!(?:span|img|hr|br|source)\b)[a-z][a-z0-9]*((?:[^>"]|"[^"]*")*)>/gi;

/** The tags of highlighted words, apart from `span`, and of a link shown as a button. */
const INLINE_TAG = /^<(?:a|b|strong|i|em|u|s|strike|small|sub|sup|code|font|mark)\b/i;

/** Below this opacity the dark page behind the background decides what is readable. */
const MIN_OPACITY = 0.5;

const COLOR_TOKEN = /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?)\([^()]*\)|\b[a-z]+\b/gi;

/** The first colour in a `background` value, which for a gradient is its first stop. */
const firstColor = (value: string): Rgba | null => {
	for (const [token] of value.replace(/url\([^)]*\)/gi, '').matchAll(COLOR_TOKEN)) {
		const color = parseCssColor(token);
		if (color) return color;
	}
	return null;
};

/** The classes of an element with these attributes, if it paints a background. A `<mark>` is yellow. */
const surfaceClass = (attributes: string, isMark: boolean, ctx: RenderContext): string => {
	const attribute = (name: string) =>
		new RegExp(` ${name}="([^"]*)"`, 'i').exec(attributes)?.[1] ?? '';
	let color = parseCssColor(attribute('bgcolor'));
	let hasPicture = attribute('background') !== '';
	let hasTextColor = false;
	for (const declaration of splitDeclarations(attribute('style'))) {
		const [, property, value] = /^\s*([a-z-]+)\s*:([\s\S]*)$/i.exec(declaration) ?? [];
		if (!property || !value) continue;
		if (/^color$/i.test(property)) hasTextColor = true;
		if (!/^background(?:-color|-image)?$/i.test(property)) continue;
		color = firstColor(value) ?? color;
		if (/url\(/i.test(value)) hasPicture = true;
	}
	if (!color && isMark && !/background/i.test(attribute('style'))) return OWN_BACKGROUND_CLASS;
	// What a picture looks like is unknown, so only a text colour set for it is kept.
	if (!color || color.a < MIN_OPACITY)
		return hasPicture && hasTextColor ? OWN_BACKGROUND_CLASS : '';
	return !hasTextColor && forcedTextReadsBetter(color, ctx)
		? `${OWN_BACKGROUND_CLASS} ${OWN_DARK_BACKGROUND_CLASS}`
		: OWN_BACKGROUND_CLASS;
};

/**
 * Marks the elements of sanitized `html` that paint a background, such as a
 * coloured table cell, so dark mode leaves the text colours on them alone. With
 * `onlyInline`, marks highlighted words and no larger surface.
 */
const markSurfaces = (html: string, onlyInline: boolean, ctx: RenderContext): string =>
	html.replace(START_TAG, (tag, attributes: string) => {
		const isMark = /^<mark\b/i.test(tag);
		if (!isMark && !/background|bgcolor/i.test(attributes)) return tag;
		if (onlyInline && !INLINE_TAG.test(tag)) return tag;
		const className = surfaceClass(attributes, isMark, ctx);
		if (!className) return tag;
		return / class="/i.test(tag)
			? tag.replace(/ class="/i, ` class="${className} `)
			: `${tag.slice(0, -1)} class="${className}">`;
	});

/** HTML an author wrote or pasted, held to the allowlist and with styles every client reads. */
export const authorMarkup = (html: string): string => copyImportantStyles(sanitizeRawHtml(html));

/**
 * `html` without table rows and cells that stand outside a table. A parser
 * would end the email's own cell at them, and with it the block. Their text
 * stays, set apart by a space.
 */
const dropLooseCells = (html: string): string => {
	let depth = 0;
	return html.replace(
		/<(\/?)(table|thead|tbody|tfoot|tr|td|th)\b(?:[^>"]|"[^"]*")*>/gi,
		(tag, slash: string, name: string) => {
			if (name.toLowerCase() !== 'table') return depth > 0 ? tag : ' ';
			depth += slash ? -1 : 1;
			return tag;
		}
	);
};

/**
 * The HTML an author wrote in a block, as the email carries it. It is emitted
 * into outbound email and into the editor canvas, which is not sandboxed, so it
 * goes through the allowlist sanitizer here, at the render boundary.
 *
 * An author who gives a block a dark text colour, or writes dark styles in the
 * custom CSS, has chosen the text colours for dark mode, so only highlighted words
 * keep theirs.
 */
export const renderAuthorHtml = (
	content: TextBlockContent | RawHtmlBlockContent,
	ctx: RenderContext
): string => {
	const html = dropLooseCells(authorMarkup(content.html || ''));
	const { darkTextColor } = content as CommonBlockProperties;
	const hasDarkText = !!darkTextColor || /prefers-color-scheme/i.test(ctx.customCss);
	return markSurfaces(html, hasDarkText, ctx);
};
