/**
 * Text contrast in the light rendering and in dark mode, Block by Block.
 *
 * Light: a text Block's colour against the surface it sits on (its own fill, an
 * enclosing Block's or column's, else the theme's background), and a button's
 * label against its fill.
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
 *
 * The theme's own pairs (text and links on the dark background) are checked once,
 * without a Block.
 *
 * Only `#rgb` / `#rrggbb` colours are measured; anything else (a gradient, an
 * image, a named colour) is skipped rather than guessed.
 */
import { getContrastRatio, plainColor } from '@owlat/email-renderer';
import { childBlockLists } from '@owlat/shared/blockTree';
import type { EditorBlock, EmailTheme } from '@owlat/shared';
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
 * The surface a Block or column makes of the one around it. `themeText` is the
 * theme's dark-mode text colour for one dark mode restyles, else `undefined`.
 */
function surfaceOf(
	content: Record<string, unknown>,
	around: Surface,
	themeText: Surface['forcedText']
): Surface {
	const cover =
		content['backgroundGradient'] || content['backgroundImage'] || content['overlayColor'];
	const fill = fillOf(content['backgroundColor'], cover);
	if (themeText === undefined) return painted(around, fill);
	const { darkBackgroundColor, darkTextColor } = content;
	const background = cover
		? null
		: darkBackgroundColor
			? solid(darkBackgroundColor)
			: fill === undefined
				? around.background
				: fill;
	return { background, forcedText: darkTextColor ? solid(darkTextColor) : themeText };
}

/** The surface under child list `index` of `node`: a column or an accordion section paints its own. */
function childSurface(
	node: EditorBlock,
	index: number,
	own: Surface,
	restyled: boolean,
	pageText: Surface['forcedText']
): Surface {
	if (node.type === 'columns') {
		const style = { ...node.content.columnStyles?.[index] };
		const column = pageText === undefined ? style : nestedInDark(style);
		return surfaceOf(column, own, hasDarkColors(column) ? pageText : undefined);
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

/** Calls `visit` for every Block with the surface it makes, starting from the page. */
function walkSurfaces(
	blocks: readonly EditorBlock[],
	page: Surface,
	visit: (node: EditorBlock, surface: Surface) => void
) {
	const dark = page.forcedText !== undefined;
	const walk = (nodes: readonly EditorBlock[], around: Surface, root: boolean) => {
		for (const node of nodes) {
			const nestedContainer = !root && node.type === 'container';
			const stored = node.content as unknown as Record<string, unknown>;
			const content = dark && nestedContainer ? nestedInDark(stored) : stored;
			const restyled = dark && (root || nestedContainer) && hasDarkColors(content);
			// Columns draw their shared background at the root only.
			const surface =
				node.type === 'columns' && !root
					? around
					: surfaceOf(content, around, restyled ? page.forcedText : undefined);
			visit(node, surface);
			for (const [index, children] of childBlockLists(node).entries()) {
				walk(children, childSurface(node, index, surface, restyled, page.forcedText), false);
			}
		}
	};
	walk(blocks, page, true);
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
	theme: Required<EmailTheme>
): PresendItem[] {
	if (node.type !== 'text' || !background) return [];
	const color =
		forcedText === undefined ? solid(node.content.textColor || theme.bodyTextColor) : forcedText;
	if (!color) return [];
	const ratio = getContrastRatio(color, background);
	return ratio < WCAG_AA_CONTRAST ? [item(`${color} / ${background}`, ratio, node.id)] : [];
}

/** Text Blocks and buttons whose colour fails AA against their background in the light rendering. */
export function lightContrastItems(
	blocks: readonly EditorBlock[],
	theme: Required<EmailTheme>
): PresendItem[] {
	const items: PresendItem[] = [];
	walkSurfaces(blocks, { background: solid(theme.backgroundColor) }, (node, surface) => {
		items.push(...textItem(node, surface, theme));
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

/** The dark-mode pairs that fail AA: the theme's own, then text Blocks on their surfaces. */
export function darkContrastItems(
	blocks: readonly EditorBlock[],
	theme: Required<EmailTheme>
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
	walkSurfaces(blocks, { background: darkBg, forcedText: darkText }, (node, surface) => {
		items.push(...textItem(node, surface, theme));
	});
	return items;
}
