/** One element with a pixel or percentage width, and the space its parents leave for it. */
export interface MeasuredBox {
	tag: string;
	width: number;
	available: number;
}

interface Frame {
	tag: string;
	/** Width left for the element's children. */
	inner: number;
	/** For a row: what the cells so far take up. */
	used: number;
}

const VOID_TAGS = new Set(['img', 'br', 'hr', 'input', 'col', 'wbr', 'v:fill', 'v:stroke']);
const SHAPES = new Set(['v:rect', 'v:roundrect', 'v:group', 'v:oval', 'v:shape']);

/** The body as Outlook on Windows reads it: its conditional markup in, everyone else's out. */
const resolveOutlookComments = (html: string): string =>
	html
		.slice(html.indexOf('<body'))
		.replace(/<!--\[if !mso\]><!-->[\s\S]*?<!--<!\[endif\]-->/g, '')
		.replace(/<!--\[if (?:gte )?mso(?: 9)?\]>([\s\S]*?)<!\[endif\]-->/g, '$1')
		.replace(/<!--[\s\S]*?-->/g, '');

const styleOf = (attrs: Record<string, string>): Record<string, string> =>
	Object.fromEntries(
		(attrs['style'] ?? '')
			.split(';')
			.map((declaration) => declaration.split(/:(.*)/s).map((part) => part.trim()))
			.filter(([name, value]) => name && value)
	);

const pixels = (value: string | undefined): number => Math.max(0, Number.parseFloat(value ?? '0'));

/** A declared width in pixels, or `undefined` when the element declares none. */
const toPixels = (value: string | undefined, available: number): number | undefined => {
	if (!value || !/^[\d.]+(px|%)?$/.test(value)) return undefined;
	const number = Number.parseFloat(value);
	return value.endsWith('%') ? (available * number) / 100 : number;
};

const sidePadding = (style: Record<string, string>): number => {
	const sides = (style['mso-padding-alt'] ?? style['padding'] ?? '0').split(/\s+/);
	const right = sides[1] ?? sides[0];
	return pixels(right) + pixels(sides[3] ?? right);
};

/**
 * Walks a rendered email the way Outlook on Windows lays it out, taking each
 * ancestor's padding and border off the space its children get. It throws on
 * tags that do not nest, since the widths would mean nothing then.
 */
export const measureOutlookLayout = (html: string, viewport: number): MeasuredBox[] => {
	const boxes: MeasuredBox[] = [];
	const stack: Frame[] = [{ tag: 'viewport', inner: viewport, used: 0 }];
	const tags = resolveOutlookComments(html).matchAll(
		/<(\/?)([a-z][\w:]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>/gi
	);

	for (const [, closing, name, rawAttrs, selfClosing] of tags) {
		const tag = name!.toLowerCase();
		if (closing) {
			if (tag === 'html') break;
			const open = stack.pop();
			if (open?.tag !== tag) throw new Error(`</${tag}> closes <${open?.tag}>`);
			continue;
		}
		const attrs = Object.fromEntries(
			[...rawAttrs!.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value])
		) as Record<string, string>;
		const style = styleOf(attrs);
		const parent = stack.at(-1)!;
		const border = 2 * pixels(/^([\d.]+)px/.exec(style['border'] ?? '')?.[1]);

		let inner = parent.inner;
		if (tag === 'table' || tag === 'img' || SHAPES.has(tag)) {
			// Word reads the width of a table or image from the attribute, a shape's from its style.
			const declared = SHAPES.has(tag) ? style['width'] : (attrs['width'] ?? style['width']);
			const width = toPixels(declared, parent.inner);
			if (width !== undefined) boxes.push({ tag, width, available: parent.inner });
			inner = (width ?? parent.inner) - border;
		} else if (tag === 'td' || tag === 'th') {
			const available = parent.inner - parent.used;
			const width = toPixels(attrs['width'] ?? style['width'], parent.inner);
			if (width !== undefined) boxes.push({ tag, width, available });
			parent.used += width ?? 0;
			inner = (width ?? available) - sidePadding(style) - border;
		} else if (tag === 'div') {
			inner = parent.inner - border;
		}
		if (!selfClosing && !VOID_TAGS.has(tag)) stack.push({ tag, inner, used: 0 });
	}
	return boxes;
};

/** The boxes that do not fit, one readable line each. */
export const overflowingBoxes = (boxes: readonly MeasuredBox[]): string[] =>
	boxes
		.filter(({ width, available }) => width > available + 0.01)
		.map(({ tag, width, available }) => `<${tag}> is ${width}px wide in ${available}px`);
