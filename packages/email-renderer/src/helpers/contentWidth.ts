import type { CommonBlockProperties, EditorBlock } from '@owlat/shared';
import type { BlockLayout } from '../blocks/_module';
import { toPixelWidth } from './dimensions';
import {
	getNestedItemPadding,
	getSectionBorder,
	getSectionMargin,
	getSectionPadding,
	px,
} from './padding';

/** The CSS padding of a root block's section cell. */
export const getLayoutPadding = (content: EditorBlock['content'], layout?: BlockLayout): string =>
	layout?.padding ??
	(layout?.sectionMode === 'outer-only' ? '0px 0px 0px 0px' : getSectionPadding(content));

/** Left plus right of a CSS padding shorthand written in pixels. */
const sidesOf = (padding: string | null): number => {
	if (!padding) return 0;
	const sides = padding.trim().split(/\s+/);
	const right = sides[1] ?? sides[0];
	return [right, sides[3] ?? right].reduce(
		(total, side) => total + Math.max(0, px(side?.replace(/px$/, ''), 0)),
		0
	);
};

/**
 * Whole pixels left inside a box of `outerWidth`. Rounded down, so the parts
 * inside never add up to more than the box.
 */
export const innerWidth = (outerWidth: number, ...taken: readonly number[]): number =>
	Math.max(1, Math.floor(taken.reduce((left, pixels) => left - Math.max(0, pixels), outerWidth)));

const bordersOf = (content: EditorBlock['content']): number => {
	const { width, style } = getSectionBorder({ content } as EditorBlock);
	return style === 'none' ? 0 : 2 * width;
};

/** Pixel width of a root block's section inside its margin, border and padding included. */
export const sectionWidth = (
	content: EditorBlock['content'],
	outerWidth: number,
	layout?: BlockLayout
): number =>
	toPixelWidth(layout?.maxWidthPercent, innerWidth(outerWidth, sidesOf(getSectionMargin(content))));

/**
 * Pixels left for a root block's own HTML once its section (`wrapSection`) has
 * drawn the margin, border and padding. Outlook on Windows needs this number:
 * it sizes tables, images and VML in pixels and ignores `max-width` on them.
 */
export const sectionContentWidth = (
	content: EditorBlock['content'],
	outerWidth: number,
	layout?: BlockLayout
): number =>
	innerWidth(
		sectionWidth(content, outerWidth, layout),
		sidesOf(getLayoutPadding(content, layout)),
		// A full-width section draws no border.
		(content as CommonBlockProperties).fullWidth === true ? 0 : bordersOf(content)
	);

/** The same for a nested item inside the cell that `wrapNestedItem` draws. */
export const nestedItemContentWidth = (
	content: EditorBlock['content'],
	outerWidth: number
): number =>
	innerWidth(
		outerWidth,
		sidesOf(getSectionMargin(content)),
		sidesOf(getNestedItemPadding(content)),
		bordersOf(content)
	);
