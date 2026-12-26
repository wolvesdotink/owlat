/**
 * Text contrast in the light rendering and in dark mode, Block by Block.
 *
 * Light: each text in its own colour (`blockTexts`) against what lies under it:
 * a fill the Block paints there, else the surface the Block sits on (its own
 * fill, an enclosing Block's or column's, else the theme's background).
 *
 * Dark: what the renderer's dark-mode styles leave on that surface
 * (`packages/email-renderer/src/styles.ts`, `wrapSection` and
 * `coveringCellClass` in `helpers/table.ts`):
 *
 * - A surface that paints a fill of its own keeps it, and all text on it keeps
 *   its light-mode colour.
 * - A root Block with a dark-mode background or text colour is restyled instead:
 *   text on it takes the Block's dark-mode text colour, else the theme's. So are
 *   a nested container and a column; on other nested Blocks those two fields do
 *   nothing.
 * - Everything else is the theme's text on the theme's dark background.
 * - Links, menu and social labels among them, take the theme's link colour
 *   wherever they do not stand on a fill that is kept.
 * - What a Block paints under one of its texts (a table cell, an accordion
 *   header) stays, and so does the colour on it. A button label keeps its colour
 *   even where the button is see-through. `blockTexts` lists these texts.
 *
 * The theme's own pairs (text and links on the dark background) are checked once,
 * without a Block.
 *
 * Only `#rgb` / `#rrggbb` colours are measured; anything else (a gradient, an
 * image, a see-through colour) is skipped rather than guessed. The Blocks are
 * read with the theme's defaults, which write a named colour as hex.
 */
import {
	applyThemeDefaults,
	getContrastRatio,
	moduleFor,
	plainColor,
	type Placement,
} from '@owlat/email-renderer';
import { childBlockLists } from '@owlat/shared/blockTree';
import type { EditorBlock } from '@owlat/shared';
import { blockTexts, DEFAULT_INK, type BlockText } from './blockTexts';
import type { RenderedTheme } from './input';
import type { PresendItem } from './types';
import { WCAG_AA_CONTRAST } from './types';

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

const solid = (value: unknown): string | null =>
	typeof value === 'string' && HEX.test(value.trim()) ? value.trim().toLowerCase() : null;

/**
 * A fill as the renderer paints it: `undefined` for none, `null` when it cannot be
 * measured. `cover` is what lies on the colour: a gradient, an image, an overlay.
 */
function fillOf(color: unknown, cover?: unknown): string | null | undefined {
	if (cover) return null;
	return !color || color === 'transparent' ? undefined : solid(color);
}

/** What text sits on, and the colour it takes there. */
interface Surface {
	/** `null` when it cannot be measured. */
	background: string | null;
	/** The colour dark mode gives the text here; `undefined` where text keeps its own. */
	forcedText?: string | null;
	/** The same for links, which can differ: a dark text colour alone leaves them out. */
	forcedLink?: string | null;
}

/** `surface` with a fill painted over it. Text on such a fill keeps its own colour. */
const painted = (surface: Surface, fill: string | null | undefined): Surface =>
	fill === undefined ? surface : { background: fill };

const hasDarkColors = (content: Record<string, unknown>): boolean =>
	!!(content['darkBackgroundColor'] || content['darkTextColor']);

/**
 * What dark mode makes of a nested container or a column: only plain colours
 * count there, and a dark background takes the place of a gradient.
 */
function nestedInDark(content: Record<string, unknown>): Record<string, unknown> {
	const plain = (value: unknown) =>
		typeof value === 'string' ? (plainColor(value) ?? undefined) : undefined;
	const darkBackgroundColor = plain(content['darkBackgroundColor']);
	return {
		...content,
		darkBackgroundColor,
		darkTextColor: plain(content['darkTextColor']),
		backgroundGradient: darkBackgroundColor ? undefined : content['backgroundGradient'],
	};
}

/**
 * The surface a Block or column makes of the one around it. `restyledBy` is the
 * page, with the theme's dark-mode colours, for one dark mode restyles.
 */
function surfaceOf(
	content: Record<string, unknown>,
	around: Surface,
	restyledBy: Surface | undefined,
	root: boolean
): Surface {
	const cover =
		content['backgroundGradient'] || content['backgroundImage'] || content['overlayColor'];
	const fill = fillOf(content['backgroundColor'], cover);
	if (!restyledBy) return painted(around, fill);
	const { darkBackgroundColor, darkTextColor } = content;
	const background = cover
		? null
		: darkBackgroundColor
			? solid(darkBackgroundColor)
			: fill === undefined
				? around.background
				: fill;
	// A nested surface with a dark-mode text colour alone keeps its fill, and with
	// it the colour of its links.
	const keepsLinks = !root && !darkBackgroundColor;
	return {
		background,
		forcedText: darkTextColor ? solid(darkTextColor) : restyledBy.forcedText,
		forcedLink: keepsLinks ? painted(around, fill).forcedLink : restyledBy.forcedLink,
	};
}

/** The surface under child list `index` of `node`: a column or an accordion section paints its own. */
function childSurface(
	node: EditorBlock,
	index: number,
	own: Surface,
	restyled: boolean,
	page: Surface
): Surface {
	if (node.type === 'columns') {
		const style = { ...node.content.columnStyles?.[index] };
		const dark = page.forcedText !== undefined;
		const column = dark ? nestedInDark(style) : style;
		return surfaceOf(column, own, dark && hasDarkColors(column) ? page : undefined, false);
	}
	if (node.type === 'accordion') {
		const fill = fillOf(node.content.contentBackgroundColor || '#ffffff');
		if (!restyled) return painted(own, fill);
		// The section takes the Block's dark-mode background; a dark-mode text
		// colour alone goes on the section's own fill.
		const { darkBackgroundColor } = node.content as { darkBackgroundColor?: string };
		return darkBackgroundColor || fill === undefined ? own : { ...own, background: fill };
	}
	return own;
}

/** A Block's content with the background of its section. A button's own fields paint the button. */
function sectionContent(node: EditorBlock): Record<string, unknown> {
	const content = node.content as unknown as Record<string, unknown>;
	return node.type === 'button'
		? {
				...content,
				backgroundColor: content['blockBackgroundColor'],
				backgroundGradient: undefined,
			}
		: content;
}

/**
 * Calls `visit` for every Block with the surface it makes, starting from the page.
 * The Blocks are read with the defaults of `theme` in them.
 */
function walkSurfaces(
	blocks: readonly EditorBlock[],
	page: Surface,
	theme: RenderedTheme,
	visit: (node: EditorBlock, surface: Surface) => void
) {
	const dark = page.forcedText !== undefined;
	const walk = (nodes: readonly EditorBlock[], around: Surface, placement: Placement) => {
		const root = placement === 'root';
		for (const saved of nodes) {
			const node = applyThemeDefaults(saved, { theme });
			// The renderer leaves out a Block of a type that may not stand here.
			if (!(moduleFor(node.type)?.placements ?? ['root']).includes(placement)) continue;
			const nestedContainer = !root && node.type === 'container';
			const stored = sectionContent(node);
			const content = dark && nestedContainer ? nestedInDark(stored) : stored;
			const restyled = dark && (root || nestedContainer) && hasDarkColors(content);
			const surface = surfaceOf(content, around, restyled ? page : undefined, root);
			visit(node, surface);
			for (const [index, children] of childBlockLists(node).entries()) {
				walk(
					children,
					childSurface(node, index, surface, restyled, page),
					node.type === 'columns' ? 'column' : 'container'
				);
			}
		}
	};
	walk(blocks, page, 'root');
}

/** A ratio rounded down to one decimal, so 4.47 never reads as "4.5". */
export const formatRatio = (ratio: number) => (Math.floor(ratio * 10) / 10).toFixed(1);

function item(label: string, ratio: number, blockId?: string): PresendItem {
	return {
		label,
		reason: {
			key: 'components.campaigns.presendChecks.reasons.lowContrast',
			params: { ratio: formatRatio(ratio), required: WCAG_AA_CONTRAST },
		},
		...(blockId ? { blockId } : {}),
	};
}

/** The finding for a text Block that fails AA on its surface. */
function textItem(
	node: EditorBlock,
	{ background, forcedText }: Surface,
	theme: RenderedTheme
): PresendItem[] {
	if (node.type !== 'text' || !background) return [];
	const color =
		forcedText === undefined
			? solid(node.content.textColor || theme.bodyTextColor || DEFAULT_INK)
			: forcedText;
	if (!color) return [];
	const ratio = getContrastRatio(color, background);
	return ratio < WCAG_AA_CONTRAST ? [item(`${color} / ${background}`, ratio, node.id)] : [];
}

/** The pairs that fail AA in the light rendering. */
export function lightContrastItems(
	blocks: readonly EditorBlock[],
	theme: RenderedTheme
): PresendItem[] {
	const items: PresendItem[] = [];
	walkSurfaces(blocks, { background: solid(theme.backgroundColor) }, theme, (node, surface) => {
		items.push(...textItem(node, surface, theme), ...blockItems(node, surface, theme, 'light'));
		if (node.type !== 'button') return;
		// The label on the button's own fill (`blockBackgroundColor` is the
		// section around it).
		const fill = node.content.backgroundGradient ? null : solid(node.content.backgroundColor);
		const label = solid(node.content.textColor);
		if (!fill || !label) return;
		const ratio = getContrastRatio(label, fill);
		if (ratio < WCAG_AA_CONTRAST) items.push(item(`${label} / ${fill}`, ratio, node.id));
	});
	return items;
}

/** The colours a Block's text has on `surface`, or `null` where one of them is unknown. */
function pairOf(text: BlockText, surface: Surface): { color: string; background: string } | null {
	const fill = fillOf(text.fill);
	const background = fill === undefined ? surface.background : fill;
	const forced =
		text.kind === 'forced'
			? surface.forcedText
			: text.kind === 'label' || fill !== undefined
				? undefined
				: text.kind === 'link'
					? surface.forcedLink
					: surface.forcedText;
	const color = forced === undefined ? solid(text.ink) : forced;
	return color && background ? { color, background } : null;
}

/** One finding for every pair of colours in a Block that fails AA on its surface. */
function blockItems(
	node: EditorBlock,
	surface: Surface,
	theme: RenderedTheme,
	mode: 'light' | 'dark'
): PresendItem[] {
	const items = new Map<string, PresendItem>();
	for (const text of blockTexts(node, theme, mode)) {
		const pair = pairOf(text, surface);
		if (!pair) continue;
		const ratio = getContrastRatio(pair.color, pair.background);
		const label = `${pair.color} / ${pair.background}`;
		if (ratio < WCAG_AA_CONTRAST) items.set(label, item(label, ratio, node.id));
	}
	return [...items.values()];
}

/** The dark-mode pairs that fail AA: the theme's own, then the Blocks' texts on their surfaces. */
export function darkContrastItems(
	blocks: readonly EditorBlock[],
	theme: RenderedTheme
): PresendItem[] {
	const items: PresendItem[] = [];
	const darkBg = solid(theme.darkModeBackgroundColor);
	const darkText = solid(theme.darkModeTextColor);
	const darkLink = solid(theme.darkModeLinkColor);
	if (darkBg && darkText) {
		const ratio = getContrastRatio(darkText, darkBg);
		if (ratio < WCAG_AA_CONTRAST) items.push(item(`${darkText} / ${darkBg}`, ratio));
	}
	if (darkBg && darkLink) {
		const ratio = getContrastRatio(darkLink, darkBg);
		if (ratio < WCAG_AA_CONTRAST) items.push(item(`${darkLink} / ${darkBg}`, ratio));
	}
	const page: Surface = { background: darkBg, forcedText: darkText, forcedLink: darkLink };
	walkSurfaces(blocks, page, theme, (node, surface) => {
		items.push(...textItem(node, surface, theme), ...blockItems(node, surface, theme, 'dark'));
	});
	return items;
}
