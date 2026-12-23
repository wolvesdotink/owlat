/**
 * Block module: spacer.
 *
 * Emits vertical whitespace via a height-styled table cell — the only reliable
 * way to force vertical space in Outlook (margin/padding on empty divs is
 * unreliable). The cell IS the spacer, exactly as tall as the author set, so
 * the shared default padding of a block does not apply to it.
 */

import { fullSupport, type EditorBlock, type SpacerBlockContent } from '@owlat/shared';
import type { BlockModule, Placement } from '../_module';
import { checkShape, isNumber } from '../../helpers/validation';
import { DEFAULT_BLOCK_PADDING } from '@owlat/shared/emailDefaults';
import {
	getSectionBackground,
	getSectionBorder,
	getSectionMargin,
	px,
} from '../../helpers/padding';
import { wrapNestedItem } from '../../helpers/table';

const DEFAULT_SPACER_HEIGHT = 20;

const PADDING_SIDES = ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'] as const;
const NO_PADDING = { paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0 };

/**
 * The padding the author set around the gap; an unset side has none. The
 * editor wrote the shared block default into spacers without showing it, so
 * that exact set is read as unset too.
 */
export const spacerPadding = (content: SpacerBlockContent): number[] => {
	const isEditorDefault = PADDING_SIDES.every(
		(side) => px(content[side], undefined) === DEFAULT_BLOCK_PADDING[side]
	);
	return PADDING_SIDES.map((side) => (isEditorDefault ? 0 : px(content[side], 0)));
};

const toCss = (padding: number[]): string => padding.map((side) => `${side}px`).join(' ');

const renderSpacer = (content: SpacerBlockContent): string => {
	const height = Math.max(0, px(content.height, DEFAULT_SPACER_HEIGHT));
	return `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" aria-hidden="true"><tr><td height="${Math.round(height)}" style="height:${height}px;mso-height-rule:exactly;line-height:${height}px;mso-line-height-rule:exactly;font-size:1px">&nbsp;</td></tr></table>`;
};

/** A nested spacer has no section around it, so it draws its own box when it has one. */
const renderNested = (content: SpacerBlockContent): string => {
	const padding = spacerPadding(content);
	const spacer = renderSpacer(content);
	const inner = padding.some((side) => side > 0)
		? `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"><tr><td style="padding:${toCss(padding)}">${spacer}</td></tr></table>`
		: spacer;
	const border = getSectionBorder({ content } as EditorBlock);
	const hasBox =
		!!getSectionBackground(content) ||
		!!getSectionMargin(content) ||
		(border.width > 0 && border.style !== 'none');
	return hasBox ? wrapNestedItem({ ...content, ...NO_PADDING }, inner) : inner;
};

export const spacerModule: BlockModule<'spacer'> = {
	type: 'spacer',
	placements: ['root', 'column', 'container'] as readonly Placement[],

	layout(content) {
		return { padding: toCss(spacerPadding(content)) };
	},

	html({ content, placement }) {
		return placement === 'root' ? renderSpacer(content) : renderNested(content);
	},

	/** Spacer is purely visual — no plain text contribution. */
	plaintext() {
		return '';
	},

	amp({ content }) {
		return `<div style="height:${px(content.height, DEFAULT_SPACER_HEIGHT)}px"></div>`;
	},

	createDefault() {
		return { height: DEFAULT_SPACER_HEIGHT };
	},

	compatibility: {
		features: [
			{
				feature: 'Fixed height spacing',
				description: 'Precise vertical spacing',
				support: fullSupport,
				canIEmailSlug: 'css-height',
				canIEmailDifferences: {
					outlookDesktop: 'Word follows a height on a table cell, which Owlat uses',
					yahooMail: 'Yahoo turns the height into a minimum height, which is as tall',
				},
				fallback: 'Owlat sets mso-height-rule:exactly for precise Outlook spacing',
				owlatHandled: true,
			},
		],
		properties: [
			{
				property: 'height',
				description: 'Spacer height with mso-height-rule',
				support: fullSupport,
				severity: 'info',
				recommendation: 'Owlat sets mso-height-rule:exactly for precise Outlook rendering',
				owlatHandled: true,
			},
		],
	},

	validate({ block, content, ctx }) {
		checkShape(
			content as unknown as Record<string, unknown>,
			[
				{
					field: 'height',
					check: isNumber,
					code: 'SPACER_HEIGHT_TYPE',
					message: 'height must be a number',
				},
			],
			block.id,
			'spacer',
			ctx.issues
		);
	},
};
