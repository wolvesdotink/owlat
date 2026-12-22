import type { CommonBlockProperties, EditorBlock } from '@owlat/shared';
import { DEFAULT_BLOCK_MARGIN, DEFAULT_BLOCK_PADDING } from '@owlat/shared/emailDefaults';
import { getSectionBorder, px } from './padding';

/**
 * Pixels left for a root block's own content once its section has drawn the
 * block's padding, margin and border. Outlook desktop needs this number: it
 * sizes images and VML in pixels and ignores `max-width` on them.
 */
export const sectionContentWidth = (content: EditorBlock['content'], baseWidth: number): number => {
	const c = content as CommonBlockProperties;
	const border = getSectionBorder({ content } as EditorBlock);
	const used =
		px(c.paddingLeft, DEFAULT_BLOCK_PADDING.paddingLeft) +
		px(c.paddingRight, DEFAULT_BLOCK_PADDING.paddingRight) +
		px(c.marginLeft, DEFAULT_BLOCK_MARGIN.marginLeft) +
		px(c.marginRight, DEFAULT_BLOCK_MARGIN.marginRight) +
		(border.style === 'none' ? 0 : 2 * border.width);
	return Math.max(1, Math.round(baseWidth - used));
};
