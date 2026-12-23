/**
 * Block module: container.
 *
 * Wraps a group of items in an MSO-fixed-width table with background, border,
 * border-radius, and optional background image (VML for Outlook). At root
 * placement, the Walker's `wrapSection` draws the box, following `layout()`
 * for the width and the image. At container placement (nested), the module
 * emits the full nested wrapping itself.
 *
 * Children are dispatched via `args.walk` at the `container` placement.
 */

import { fullSupport, type ContainerBlockContent, type EditorBlock } from '@owlat/shared';
import { DEFAULT_BLOCK_MARGIN, DEFAULT_BLOCK_PADDING } from '@owlat/shared/emailDefaults';
import { itemToBlock, type BlockModule, type Placement } from '../_module';
import { walkItemsPlaintext, ampPaddedItems } from '../_items';
import { innerWidth } from '../../helpers/contentWidth';
import { toPixelWidth } from '../../helpers/dimensions';
import { gradientToCssOrEmpty } from '../../helpers/gradient';
import { centredBox, msoVmlBackground, msoVmlBackgroundClose } from '../../outlook';
import { escapeCss, escapeCssUrl } from '../../sanitize';
import { backgroundImageCss } from '../../helpers/inline-styles';
import { OWN_BACKGROUND_CLASS, SEPARATE_BORDERS } from '../../helpers/table';
import { getSectionBackground, px } from '../../helpers/padding';
import {
	checkShape,
	checkGradientStopLimit,
	isString,
	isNumber,
	isArray,
	isObject,
	isOneOf,
} from '../../helpers/validation';

const BORDER_STYLES = ['solid', 'dashed', 'dotted', 'none'] as const;

const paddingCss = (content: ContainerBlockContent): string =>
	[
		px(content.paddingTop, DEFAULT_BLOCK_PADDING.paddingTop),
		px(content.paddingRight, DEFAULT_BLOCK_PADDING.paddingRight),
		px(content.paddingBottom, DEFAULT_BLOCK_PADDING.paddingBottom),
		px(content.paddingLeft, DEFAULT_BLOCK_PADDING.paddingLeft),
	]
		.map((side) => `${side}px`)
		.join(' ');

const imageCss = (content: ContainerBlockContent): string =>
	content.backgroundImage
		? backgroundImageCss(
				escapeCssUrl(content.backgroundImage),
				content.backgroundPosition || 'center',
				content.backgroundSize || 'cover'
			)
		: '';

/**
 * What goes in the cell of a container with a background image: the image as
 * a VML shape for Outlook on Windows, and the padded children on it. The cell
 * itself is unpadded, so the shape covers the whole box. The colour belongs to
 * the table outside the shape, since a table inside would paint over the image.
 */
const paddedOnImage = (content: ContainerBlockContent, width: number, childHtml: string): string =>
	[
		msoVmlBackground(
			content.backgroundImage ?? '',
			width,
			px(content.paddingTop, DEFAULT_BLOCK_PADDING.paddingTop) +
				px(content.paddingBottom, DEFAULT_BLOCK_PADDING.paddingBottom) +
				200,
			getSectionBackground(content) || '#ffffff'
		),
		`<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"><tr><td style="padding:${paddingCss(content)}">${childHtml}</td></tr></table>`,
		msoVmlBackgroundClose(),
	].join('');

const insidePadding = (content: ContainerBlockContent, width: number): number =>
	innerWidth(
		width,
		px(content.paddingLeft, DEFAULT_BLOCK_PADDING.paddingLeft),
		px(content.paddingRight, DEFAULT_BLOCK_PADDING.paddingRight)
	);

type WalkItem = (child: EditorBlock, w: number, p: 'container') => string;

const renderItems = (content: ContainerBlockContent, width: number, walk: WalkItem): string =>
	content.items
		.map((item) => walk(itemToBlock(item), width, 'container'))
		.filter(Boolean)
		.join('');

const renderRoot = (content: ContainerBlockContent, width: number, walk: WalkItem): string =>
	content.backgroundImage
		? paddedOnImage(content, width, renderItems(content, insidePadding(content, width), walk))
		: renderItems(content, width, walk);

const renderNested = (content: ContainerBlockContent, width: number, walk: WalkItem): string => {
	const marginTop = px(content.marginTop, 0);
	const marginBottom = px(content.marginBottom, 0);
	const borderWidth = px(content.borderWidth, 0);
	const borderStyle = escapeCss(content.borderStyle ?? 'none');
	const borderColor = content.borderColor ?? '#000000';
	const borderRadius = px(content.borderRadius, 0);
	const bgColor = content.backgroundColor || 'transparent';
	const maxWidthPercent = px(content.maxWidth, 100);

	const pixelWidth = toPixelWidth(maxWidthPercent, width);
	const hasBorder = borderWidth > 0 && borderStyle !== 'none';
	const widthInBorder = innerWidth(pixelWidth, hasBorder ? 2 * borderWidth : 0);
	const childHtml = renderItems(content, insidePadding(content, widthInBorder), walk);

	const borderCss = hasBorder
		? `border:${borderWidth}px ${borderStyle} ${escapeCss(borderColor)};`
		: '';
	const bgCss = bgColor !== 'transparent' ? `background-color:${escapeCss(bgColor)};` : '';
	const gradientCss = escapeCss(gradientToCssOrEmpty(content.backgroundGradient));
	const radiusCss = borderRadius > 0 ? `border-radius:${borderRadius}px;${SEPARATE_BORDERS};` : '';
	const bgImageCss = imageCss(content);

	const tableStyle = [bgCss, gradientCss, bgImageCss, borderCss, radiusCss]
		.filter(Boolean)
		.join('');
	const classAttr = bgCss || gradientCss || bgImageCss ? ` class="${OWN_BACKGROUND_CLASS}"` : '';
	const cell = bgImageCss
		? `<td>${paddedOnImage(content, widthInBorder, childHtml)}</td>`
		: `<td style="padding:${paddingCss(content)}">${childHtml}</td>`;

	return centredBox(
		`<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"${classAttr}${tableStyle ? ` style="${tableStyle}"` : ''}><tr>${cell}</tr></table>`,
		maxWidthPercent,
		pixelWidth,
		marginTop > 0 || marginBottom > 0
			? `margin:${marginTop}px auto ${marginBottom}px auto;`
			: undefined
	);
};

export const containerModule: BlockModule<'container'> = {
	type: 'container',
	placements: ['root', 'container'] as readonly Placement[],

	isEmpty(content) {
		return !content.items || content.items.length === 0;
	},

	layout(content) {
		const maxWidth = px(content.maxWidth, 100);
		return {
			maxWidthPercent: maxWidth > 0 ? Math.min(100, maxWidth) : 100,
			// The image runs under the padding, which `paddedOnImage` draws.
			...(content.backgroundImage
				? { backgroundImage: imageCss(content), padding: '0px 0px 0px 0px' }
				: {}),
		};
	},

	html({ content, placement, walk, width }) {
		if (placement === 'root') {
			return renderRoot(content, width, walk);
		}
		return renderNested(content, width, walk);
	},

	plaintext({ content, walk }) {
		return walkItemsPlaintext(content.items, walk);
	},

	amp({ content, walk }) {
		// Same padding defaults as the HTML path (renderNested / getSectionPadding).
		return ampPaddedItems(
			{
				items: content.items,
				background: content.backgroundColor,
				padding: {
					top: px(content.paddingTop, DEFAULT_BLOCK_PADDING.paddingTop),
					right: px(content.paddingRight, DEFAULT_BLOCK_PADDING.paddingRight),
					bottom: px(content.paddingBottom, DEFAULT_BLOCK_PADDING.paddingBottom),
					left: px(content.paddingLeft, DEFAULT_BLOCK_PADDING.paddingLeft),
				},
			},
			walk
		);
	},

	createDefault() {
		return {
			items: [],
			maxWidth: 100,
			...DEFAULT_BLOCK_PADDING,
			...DEFAULT_BLOCK_MARGIN,
			borderWidth: 0,
			borderColor: '#e5e5e5',
			borderStyle: 'solid',
			borderRadius: 8,
		};
	},

	compatibility: {
		features: [
			{
				feature: 'Dark mode overrides',
				description:
					'Per-block dark background/text color via CSS custom properties and prefers-color-scheme',
				support: {
					...fullSupport,
					gmail: 'none',
					gmailApp: 'none',
					outlookDesktop: 'none',
					outlook365: 'none',
					yahooMail: 'none',
					protonMail: 'none',
				},
				fallback: 'Light mode colors used. Outlook Desktop does not support dark mode.',
				owlatHandled: true,
				canIEmailSlug: 'css-at-media-prefers-color-scheme',
			},
			{
				feature: 'border-radius',
				description: 'Rounded corners on container',
				support: { ...fullSupport, outlookDesktop: 'none', outlook365: 'none' },
				fallback: 'Square corners in Outlook',
				owlatHandled: false,
				canIEmailSlug: 'css-border-radius',
			},
			{
				feature: 'Background image',
				description: 'Background image on container',
				support: fullSupport,
				fallback: 'Owlat uses VML v:rect with v:fill for Outlook background images',
				owlatHandled: true,
				canIEmailSlug: 'css-background-image',
			},
			{
				feature: 'Nested containers',
				description: 'Containers within containers',
				support: fullSupport,
				fallback: 'N/A — supported everywhere',
				owlatHandled: false,
			},
		],
	},

	validate({ block, content, ctx }) {
		const ic = content as unknown as Record<string, unknown>;

		// Shape
		checkShape(
			ic,
			[
				{
					field: 'items',
					check: isArray,
					code: 'CONTAINER_ITEMS_TYPE',
					message: 'items must be an array',
				},
				{
					field: 'maxWidth',
					check: isNumber,
					code: 'CONTAINER_MAX_WIDTH_TYPE',
					message: 'maxWidth must be a number',
				},
				{
					field: 'paddingTop',
					check: isNumber,
					code: 'CONTAINER_PADDING_TOP_TYPE',
					message: 'paddingTop must be a number',
				},
				{
					field: 'paddingRight',
					check: isNumber,
					code: 'CONTAINER_PADDING_RIGHT_TYPE',
					message: 'paddingRight must be a number',
				},
				{
					field: 'paddingBottom',
					check: isNumber,
					code: 'CONTAINER_PADDING_BOTTOM_TYPE',
					message: 'paddingBottom must be a number',
				},
				{
					field: 'paddingLeft',
					check: isNumber,
					code: 'CONTAINER_PADDING_LEFT_TYPE',
					message: 'paddingLeft must be a number',
				},
				{
					field: 'borderWidth',
					check: isNumber,
					code: 'CONTAINER_BORDER_WIDTH_TYPE',
					message: 'borderWidth must be a number',
				},
				{
					field: 'borderColor',
					check: isString,
					code: 'CONTAINER_BORDER_COLOR_TYPE',
					message: 'borderColor must be a string',
				},
				{
					field: 'borderStyle',
					check: (v) => isOneOf(v, BORDER_STYLES),
					code: 'CONTAINER_BORDER_STYLE_INVALID',
					message: 'borderStyle must be solid, dashed, dotted, or none',
				},
				{
					field: 'borderRadius',
					check: isNumber,
					code: 'CONTAINER_BORDER_RADIUS_TYPE',
					message: 'borderRadius must be a number',
				},
			],
			block.id,
			'container',
			ctx.issues
		);

		if (isArray(ic['items'])) {
			for (let i = 0; i < (ic['items'] as unknown[]).length; i++) {
				const item = (ic['items'] as unknown[])[i];
				if (!isObject(item) || !isString(item['id']) || !isString(item['type'])) {
					ctx.issues.push({
						blockId: block.id,
						blockType: 'container',
						severity: 'error',
						code: 'CONTAINER_ITEM_SHAPE',
						message: `container item ${i} must have id and type strings`,
					});
				}
			}
		}

		// Semantic
		if (ctx.depth > 3) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'container',
				severity: 'warning',
				code: 'CONTAINER_DEEP_NESTING',
				message: `Container nesting depth (${ctx.depth}) exceeds recommended maximum of 3`,
			});
		}

		// Outlook: nested border-radius warning, gradient multi-stop, maxWidth note
		if (content.borderRadius && content.borderRadius > 0) {
			for (const item of content.items) {
				const itemContent = item.content as { borderRadius?: unknown };
				if (typeof itemContent.borderRadius === 'number' && itemContent.borderRadius > 0) {
					ctx.issues.push({
						blockId: item.id,
						blockType: item.type,
						severity: 'info',
						code: 'OUTLOOK_NESTED_BORDER_RADIUS',
						message:
							'Nested border-radius inside a container with border-radius — Outlook ignores both. Visual degradation only.',
					});
				}
			}
		}
		if (content.maxWidth && !content.backgroundImage) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'container',
				severity: 'info',
				code: 'OUTLOOK_MAX_WIDTH_ONLY',
				message:
					'Container uses maxWidth — Outlook ignores max-width CSS but Owlat sets width attribute on the table, so this is handled.',
			});
		}
		checkGradientStopLimit(content.backgroundGradient, block.id, 'container', ctx.issues);

		// Recurse into items via the validator's ctx.recurse
		for (const item of content.items) {
			ctx.recurse(itemToBlock(item), ctx.depth + 1);
		}
	},
};
