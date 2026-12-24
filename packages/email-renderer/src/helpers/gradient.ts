import type { CommonBlockProperties, EditorBlock, GradientBackground } from '@owlat/shared';
import { gradientToCss, gradientToCssOrUndefined } from '@owlat/shared';
import { childBlockLists } from '@owlat/shared/blockTree';
import type { RenderContext } from '../types';
import { applyThemeDefaults } from '../blocks/_theme';
import { getContrastRatio } from '../validators/registry';
import { getSectionBackground } from './padding';

// The gradient→CSS rule lives in @owlat/shared so the renderer and the editor
// preview agree. Re-exported so existing renderer call sites keep importing it
// from here.
export { gradientToCss };

/**
 * Emit a ready-to-concat `background:<gradient>;` CSS declaration, or `''` when
 * the gradient is absent or has fewer than two stops (a single-stop gradient
 * isn't a gradient). Used by blocks that build an inline `style` string by
 * concatenating declarations (hero, container). Blocks that push individual
 * declarations into a `;`-joined array use `gradientToCss` directly instead, to
 * avoid a doubled separator.
 */
export const gradientToCssOrEmpty = (gradient: GradientBackground | undefined): string => {
	const css = gradientToCssOrUndefined(gradient, 2);
	return css ? `background:${css};` : '';
};

const HEX_COLOR = /^#(?:[\da-f]{3}|[\da-f]{6})$/i;

/**
 * The solid colour for clients that drop CSS gradients, or `''` for none. Of
 * the gradient's stops it is the one on which the least readable of
 * `textColors` reads best, and the first stop when no text colour is known.
 *
 * Only a gradient of opaque hex colours gets one. Where the page shows through
 * a stop, a solid colour could hide text that is readable on the page.
 *
 * Write it before the gradient: the `background` shorthand then resets it in
 * clients that follow the gradient.
 */
export const gradientFallbackColor = (
	gradient: GradientBackground | undefined,
	textColors: readonly (string | undefined)[]
): string => {
	const stops = gradient?.stops;
	if (!Array.isArray(stops) || stops.length < 2) return '';
	const colors = stops
		.slice()
		.sort((a, b) => a.position - b.position)
		.map((stop) => stop.color);
	if (!colors.every((color) => HEX_COLOR.test(color))) return '';
	const texts = textColors.filter((color) => color !== undefined && HEX_COLOR.test(color));
	const contrast = (color: string): number =>
		Math.min(...texts.map((text) => getContrastRatio(text!, color)));
	return colors.reduce((best, color) => (contrast(color) > contrast(best) ? color : best));
};

/** Whether a nested item's text stands on a background the item itself paints. */
const paintsOwnBackground = ({ type, content }: EditorBlock): boolean => {
	// Columns draw their shared background at the root only.
	if (type === 'columns') return false;
	if (getSectionBackground(content)) return true;
	return type === 'container' && !!(content.backgroundImage || content.backgroundGradient);
};

/** The colours of the text that stands directly on the block's background. */
const textColorsOn = (block: EditorBlock, ctx: RenderContext): string[] => {
	const itemColors = (items: EditorBlock[]): string[] =>
		items
			.map((item) => applyThemeDefaults(item, ctx))
			.filter((item) => !paintsOwnBackground(item))
			.flatMap((item) => textColorsOn(item, ctx));
	switch (block.type) {
		case 'text':
		case 'menu':
			return [block.content.textColor || ctx.theme.bodyTextColor || '#333333'];
		case 'list':
			return [block.content.textColor || '#333333'];
		case 'columns': {
			const { columnStyles } = block.content;
			return childBlockLists(block).flatMap((items, column) => {
				const { backgroundColor, backgroundImage } = columnStyles?.[column] ?? {};
				const painted = (backgroundColor && backgroundColor !== 'transparent') || backgroundImage;
				return painted ? [] : itemColors(items);
			});
		}
		case 'container':
		case 'hero':
			return childBlockLists(block).flatMap(itemColors);
		default:
			return [];
	}
};

/**
 * The solid colour under a block's gradient (see `gradientFallbackColor`), or
 * `''` when the author set a background colour, which always wins.
 */
export const gradientFallback = (block: EditorBlock, ctx: RenderContext): string => {
	const { backgroundGradient } = block.content as CommonBlockProperties;
	return getSectionBackground(block.content)
		? ''
		: gradientFallbackColor(backgroundGradient, textColorsOn(block, ctx));
};
