/**
 * Reading single elements of pasted HTML for `../pastedHtml.ts`: which marks and
 * structure a tag and its style stand for, and which tables and pictures count.
 */
import { escapeHtml } from '@owlat/shared/html';
import type { ListItem, PasteTarget } from './lines';

/** What applies to a node from the elements around it. */
export interface Context {
	bold: boolean;
	italic: boolean;
	underline: boolean;
	strike: boolean;
	sub: boolean;
	sup: boolean;
	code: boolean;
	href: string | null;
	heading: 'h1' | 'h2' | 'h3' | null;
	item: ListItem | undefined;
	listLevel: number;
	isOrdered: boolean;
	list: unknown;
	/** The number of the next item of the `<ol>` this is in. */
	numbering: { next: number };
	keepsSpaces: boolean;
	isSymbolFont: boolean;
	isBlock: boolean;
}

export const ROOT: Context = {
	bold: false,
	italic: false,
	underline: false,
	strike: false,
	sub: false,
	sup: false,
	code: false,
	href: null,
	heading: null,
	item: undefined,
	listLevel: 0,
	isOrdered: false,
	list: undefined,
	numbering: { next: 1 },
	keepsSpaces: false,
	isSymbolFont: false,
	isBlock: false,
};

export const words = (list: string) => new Set(list.split(' '));

export const SKIPPED = words(
	'style script title template noscript select textarea svg math iframe object xml audio video canvas source'
);
/** Blocks that stand apart from their neighbours; the other blocks only start a new line. */
export const PARAGRAPHS = words(
	'p h1 h2 h3 h4 h5 h6 blockquote pre ul ol li dl table td th caption figure'
);
export const LINES = words(
	'address article aside body center dd details div dt fieldset figcaption footer form header main nav section summary tbody tfoot thead tr'
);
export const MARKS: Readonly<Record<string, Partial<Context>>> = {
	b: { bold: true },
	strong: { bold: true },
	i: { italic: true },
	em: { italic: true },
	u: { underline: true },
	ins: { underline: true },
	s: { strike: true },
	strike: { strike: true },
	del: { strike: true },
	sub: { sub: true },
	sup: { sup: true },
	code: { code: true },
	kbd: { code: true },
	samp: { code: true },
	pre: { keepsSpaces: true },
};
export const HEADINGS: Readonly<Record<string, Context['heading']>> = {
	h1: 'h1',
	h2: 'h2',
	h3: 'h3',
	h4: 'h3',
	h5: 'h3',
	h6: 'h3',
};

/** A URL a mail client can open, or one a variable fills in. */
export const MAIL_URL = /^(?:https?:\/\/|mailto:|tel:|\{\{)/i;
/** Emoji, with their modifiers and joiners; flags; and digits on a key. */
export const EMOJI_ALT =
	/^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u200d|\ufe0f|[\u{e0020}-\u{e007f}]|[\d#*]\ufe0f?\u20e3)+$/u;
export const VARIABLE = /^\{\{[^{}]+\}\}$/;
/** `1.`, `a)`, `(iv)`, `2.1.`, `2.1`: a number, where a bullet is any other glyph. */
export const NUMBER_MARKER = /^(?:\(?(?:\d+|[a-z]{1,4})(?:\.\d+)*[.)]|\d+(?:\.\d+)+)$/i;
/** The number a typed marker counts with: 3 for `3.` and for `2.3)`, none for a letter. */
export const markerNumber = (marker: string) =>
	Number(/(\d{1,9})[.)]?$/.exec(marker)?.[1]) || undefined;
/**
 * A bullet or number typed in front of the text, with the wide gap Word puts
 * after it. A word is no number: "Yes.  We agree" starts a sentence.
 */
export const TYPED_MARKER =
	/^\s*([·•§▪o\uf0b7\uf0a7-]|\(?(?:\d{1,3}|[a-z]|(?=[ivx])x{0,3}(?:ix|iv|v?i{0,3}))(?:\.\d+)*[.)])\s{2,}/i;
/** Values that leave a property to the element around it. */
export const NOT_SET = /^(?:inherit|unset|revert|var\()/;

export function readStyle(el: Element): Readonly<Record<string, string>> {
	const style: Record<string, string> = {};
	for (const declaration of (el.getAttribute('style') ?? '').split(';')) {
		const colon = declaration.indexOf(':');
		if (colon === -1) continue;
		const value = declaration
			.slice(colon + 1)
			.replace(/!important/i, '')
			.trim()
			.toLowerCase();
		if (!NOT_SET.test(value)) style[declaration.slice(0, colon).trim().toLowerCase()] = value;
	}
	return style;
}

export const isHidden = (style: Readonly<Record<string, string>>) =>
	style['display'] === 'none' || style['mso-hide'] === 'all';

/** `em` and `rem` at the browser's own text size, which is close enough for an indent or an icon. */
export const PX_PER_UNIT: Readonly<Record<string, number>> = {
	px: 1,
	pt: 4 / 3,
	in: 96,
	cm: 37.8,
	em: 16,
	rem: 16,
};
export function toPx(length: string | undefined): number {
	const match = /^(-?[\d.]+)(px|pt|in|cm|r?em)/.exec(length ?? '');
	return match ? Number(match[1]) * PX_PER_UNIT[match[2]!]! : 0;
}

/** The marks an element sets by its tag, then by its style, which wins. */
export function marksOf(tag: string, el: Element, style: Readonly<Record<string, string>>) {
	const marks: Partial<Context> = { ...MARKS[tag] };
	const weight = style['font-weight'];
	if (weight) marks.bold = weight === 'bold' || weight === 'bolder' || Number(weight) >= 600;
	const slant = style['font-style'];
	if (slant) marks.italic = slant.startsWith('italic') || slant.startsWith('oblique');
	const decoration = style['text-decoration'] ?? style['text-decoration-line'];
	if (decoration?.includes('underline')) marks.underline = true;
	if (decoration?.includes('line-through')) marks.strike = true;
	if (decoration?.startsWith('none')) marks.underline = marks.strike = undefined;
	const align = style['vertical-align'];
	if (align === 'super' || align === 'sub') {
		marks.sup = align === 'super';
		marks.sub = align === 'sub';
	}
	const space = style['white-space'] ?? style['white-space-collapse'];
	if (space) marks.keepsSpaces = space.startsWith('pre');
	const font = style['font-family'];
	if (font) marks.isSymbolFont = font.includes('wingdings');
	if (tag === 'a') {
		const href = (el.getAttribute('href') ?? '').trim();
		marks.href = MAIL_URL.test(href) ? href : null;
	}
	return marks;
}

export function openTags(ctx: Context): string[] {
	const open: string[] = [];
	if (ctx.href) open.push(`a href="${escapeHtml(ctx.href)}"`);
	// Mail clients show headings bold and links underlined by themselves.
	if (ctx.bold && (ctx.item || !ctx.heading)) open.push('strong');
	if (ctx.italic) open.push('em');
	if (ctx.underline && !ctx.href) open.push('u');
	if (ctx.strike) open.push('s');
	if (ctx.sub) open.push('sub');
	if (ctx.sup) open.push('sup');
	if (ctx.code) open.push('code');
	return open;
}

export const isWebUrl = (url: string) => /^https?:\/\//i.test(url);

/** What there is to show of a picture. A single pixel is only there to be loaded. */
export function readImage(el: Element) {
	const src = (el.getAttribute('src') ?? '').trim();
	const alt = el.getAttribute('alt') ?? '';
	const style = readStyle(el);
	// A browser copies the size a stylesheet gave the picture as a style.
	const [width, height] = ['width', 'height'].map((name) => {
		if (/^[\d.]+(?:px|pt|in|cm|r?em)$/.test(style[name] ?? ''))
			return Math.round(toPx(style[name]));
		const value = el.getAttribute(name) ?? '';
		return /^\d+$/.test(value) ? Number(value) : Infinity;
	});
	const isEmoji = EMOJI_ALT.test(alt);
	return {
		src,
		alt,
		width: width!,
		isEmoji,
		isPicture: !isEmoji && !!src && width! > 1 && height! > 1,
	};
}

/** Pictures up to this width are icons, such as the flag next to a country's name. */
export const ICON_WIDTH = 32;

/** A table of values, as opposed to one that lays out a page or a newsletter. */
export function dataRows(table: Element, target: PasteTarget): Element[][] | null {
	if (table.getAttribute('role') === 'presentation') return null;
	if (table.querySelector('table, ul, ol, h1, h2, h3, h4, h5, h6, hr')) return null;
	// A row of cells cannot hold a picture. An icon is not worth the rows.
	for (const el of target === 'inline' ? [] : table.querySelectorAll('img')) {
		const { src, width, isPicture } = readImage(el);
		if (isPicture && width > ICON_WIDTH && isWebUrl(src)) return null;
	}
	const rows = Array.from(table.querySelectorAll('tr'), (row) =>
		isHidden(readStyle(row)) || isHidden(readStyle(row.parentElement!))
			? []
			: Array.from(row.children).filter(
					(cell) =>
						(cell.localName === 'td' || cell.localName === 'th') && !isHidden(readStyle(cell))
				)
	).filter((cells) => cells.length > 0);
	const isGrid = rows.length > 1 && rows.some((cells) => cells.length > 1);
	return isGrid ? rows : null;
}
