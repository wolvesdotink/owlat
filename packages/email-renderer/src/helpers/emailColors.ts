/**
 * Colours as every mail client reads them. Outlook on Windows, GMX, Web.de and
 * Orange drop a declaration with an alpha channel, and Gmail drops the whole
 * `style` attribute over the space-separated `rgb()` notation.
 *
 * - A solid colour is written as six-digit hex.
 * - A see-through colour in a `style` is written twice: as hex, blended with
 *   what lies under it, and after it as `rgba()` for the clients that read it.
 *   So nothing changes where alpha works, in dark mode either.
 * - An attribute (`bgcolor`, VML) holds one value, which is the blended hex.
 * - Over a picture there is nothing to blend with. Text, and a fill or border
 *   of at least half opacity, take their own colour without the alpha. A
 *   fainter fill or border gets no hex, so the picture stays visible.
 *
 * Head styles for dark mode keep `rgba()` alone: every client that follows
 * them reads it. Shadows, gradients and notations `parseCssColor` does not
 * know stay as they are.
 */

import {
	WHITE,
	composite,
	normalizeCssColor,
	parseCssColor,
	systemColorHex,
	toCss,
	type Rgba,
} from '@owlat/shared/cssColor';
import { HTML_TOKENS, VOID_TAGS } from '../minify';
import { splitDeclarations } from '../simulators/css';
import { appliesToWord } from '../simulators/word';

/** One colour as hex, `rgba()` or `transparent`; anything else unchanged. */
const emailColor = (value: string): string =>
	/^#[\da-f]{6}$/i.test(value) || systemColorHex(value)
		? value
		: (normalizeCssColor(value) ?? value);

const isBlock = (value: object): boolean =>
	'type' in value && 'content' in value && typeof value.content === 'object';

/**
 * A theme or a block's content with every colour field in it as `emailColor`
 * writes it. Nested blocks are left to the Walker, which hands each one in.
 * What needs no change is returned as the same object.
 */
export const withEmailColors = <T>(value: T): T => {
	if (typeof value !== 'object' || value === null) return value;
	let copy: Record<string, unknown> | undefined;
	for (const [key, field] of Object.entries(value)) {
		let next: unknown = field;
		if (typeof field === 'string') {
			if (/colou?r$/i.test(key)) next = emailColor(field);
		} else if (field && typeof field === 'object' && !isBlock(field)) {
			next = withEmailColors(field);
		}
		if (next === field) continue;
		copy ??= (Array.isArray(value) ? [...value] : { ...value }) as Record<string, unknown>;
		copy[key] = next;
	}
	return (copy ?? value) as T;
};

/** What lies under an element where alpha is not read; null for a picture. */
type Surface = Rgba | null;

/** Who reads the markup: everyone, or one side of an Outlook conditional comment. */
type Audience = 'all' | 'word' | 'other';

/** An open element, with its surface in Outlook on Windows and in the other clients. */
interface OpenElement {
	name: string;
	audience: Audience;
	word: Surface;
	other: Surface;
}

/** Properties whose value is, or holds, a plain colour. */
const COLOR_PROPERTY =
	/^(?:color|background(?:-color)?|(?:border(?:-(?:top|right|bottom|left))?|outline|text-decoration)(?:-color)?)$/;
const COLOR_TOKEN = /(?<=^|\s)(?:#[\da-f]{3,8}|(?:rgba?|hsla?)\([^()]*\)|[a-z]+)(?=[\s!]|$)/gi;
const COLOR_ATTRIBUTE = /\s(bgcolor|color2?|fillcolor|strokecolor)="([^"]*)"/g;

/** `color` without its alpha over `under`, or null where no solid colour can stand in for it. */
const solidOver = (color: Rgba, under: Surface, isFill: boolean): Rgba | null => {
	if (under) return composite(color, under);
	return isFill && color.a < 0.5 ? null : { ...color, a: 1 };
};

/** The page as it looks on the white a mail client starts from. */
export const pageSurface = (color: string): Rgba => {
	const page = parseCssColor(color);
	return page ? composite(page, WHITE) : WHITE;
};

/** What a VML shape has in place of a colour it does not show. */
const VML_NONE: Partial<Record<string, string>> = {
	fillcolor: ' filled="false"',
	strokecolor: ' stroked="false"',
};

/** The email's HTML with the colours in its tags written as described above. */
export const writeEmailColors = (html: string, page = '#ffffff'): string => {
	const canvas = pageSurface(page);
	const open: OpenElement[] = [{ name: '', audience: 'all', word: canvas, other: canvas }];
	let audience: Audience = 'all';

	const surfaceOf = ({ word, other }: OpenElement): Surface =>
		audience === 'other' ? other : audience === 'word' || other ? word : null;
	const paint = (element: OpenElement, surface: Surface): void => {
		if (audience !== 'other') element.word = surface;
		if (audience !== 'word') element.other = surface;
	};

	const writeStyle = (
		css: string,
		element: OpenElement,
		under: Surface,
		hasPicture: boolean
	): string => {
		const declarations = splitDeclarations(css).map((text) => {
			const start = text.indexOf(':') + 1;
			const name = text.slice(0, start);
			return { property: name.slice(0, -1).trim().toLowerCase(), name, value: text.slice(start) };
		});
		// A solid colour in front of a see-through one is already its fallback.
		const settled = new Set<string>();
		const write = (declaration: (typeof declarations)[number], on: Surface): void => {
			const { property, name, value } = declaration;
			// A placeholder's name may be the name of a colour.
			if (value.includes('{{')) return;
			let shown: Rgba | null = null;
			let isSeeThrough = false;
			let isSolid = false;
			const own = value.replace(COLOR_TOKEN, emailColor);
			const solid = own.replace(COLOR_TOKEN, (token) => {
				const color = parseCssColor(token);
				if (color?.a && color.a < 1) isSeeThrough = true;
				else if (color) isSolid = true;
				if (!color?.a) return token;
				shown = solidOver(color, on, property !== 'color');
				return shown && color.a < 1 ? toCss(shown) : token;
			});
			declaration.value = own;
			if (isSeeThrough && (!shown || settled.has(property))) return;
			if (isSeeThrough) declaration.name = `${name}${solid};${name}`;
			else if (isSolid) settled.add(property);
			if (shown && property.startsWith('background')) paint(element, shown);
		};
		// The background first, wherever it stands: text and borders lie on it.
		for (const declaration of declarations) {
			const { property, value } = declaration;
			if (!property.startsWith('background') || !COLOR_PROPERTY.test(property)) continue;
			if (!/\burl\(|-gradient\(/i.test(value)) write(declaration, under);
		}
		// Outlook on Windows ignores a CSS picture and shows the colour under it.
		if (hasPicture && audience !== 'word') element.other = null;
		for (const declaration of declarations) {
			const { property } = declaration;
			if (COLOR_PROPERTY.test(property) && !property.startsWith('background')) {
				write(declaration, surfaceOf(element));
			}
		}
		return declarations.map(({ name, value }) => name + value).join(';');
	};

	const writeTag = (tag: string, element: OpenElement, parent: OpenElement): string => {
		const isShapeFill = element.name === 'v:fill';
		// A `v:fill` paints the shape around it, which lies on what is under that.
		const painted = isShapeFill ? open[open.length - 1]! : element;
		const under = surfaceOf(isShapeFill ? (open[open.length - 2] ?? parent) : parent);
		const withAttributes = tag.replace(
			COLOR_ATTRIBUTE,
			(attribute, name: string, value: string) => {
				const color = systemColorHex(value) ? null : parseCssColor(value);
				if (!color) return attribute;
				const isFill = name === 'bgcolor' || name === 'fillcolor';
				const canBeNone = isFill || name === 'strokecolor';
				const solid = canBeNone && color.a === 0 ? null : solidOver(color, under, canBeNone);
				if (!solid) return VML_NONE[name] ?? '';
				if (isFill || (isShapeFill && name === 'color')) paint(painted, solid);
				return ` ${name}="${color.a === 1 ? emailColor(value) : toCss(solid)}"`;
			}
		);
		if (isShapeFill && /\ssrc="[^"]/.test(tag)) paint(painted, null);
		if (element.name.includes(':')) return withAttributes;
		const hasPicture = /\sbackground="[^"]|\bbackground(?:-image)?\s*:[^;"]*\burl\(/i.test(tag);
		if (hasPicture && audience !== 'word') element.other = null;
		return withAttributes.replace(
			/(\sstyle=")([^"]*)"/i,
			(_match, start: string, css: string) =>
				`${start}${writeStyle(css, element, under, hasPicture)}"`
		);
	};

	let out = '';
	for (const [token] of html.matchAll(HTML_TOKENS)) {
		const condition = /^<!--\[if([^\]]*)\]/i.exec(token)?.[1];
		if (condition !== undefined) audience = appliesToWord(condition) ? 'word' : 'other';
		else if (/^<!(?:--<!)?\[endif/i.test(token)) audience = 'all';

		const name = /^<\/?([a-z][^\s/>]*)/i.exec(token)?.[1]?.toLowerCase();
		if (!name || name === 'style' || name === 'script') {
			out += token;
		} else if (token.startsWith('</')) {
			out += token;
			let index = open.length - 1;
			while (index > 0 && !(open[index]!.name === name && open[index]!.audience === audience)) {
				index--;
			}
			if (index > 0) open.length = index;
		} else {
			const parent = open[open.length - 1]!;
			const element: OpenElement = { ...parent, name, audience };
			out += writeTag(token, element, parent);
			if (!VOID_TAGS.has(name) && !token.endsWith('/>')) open.push(element);
		}
	}
	return out;
};
