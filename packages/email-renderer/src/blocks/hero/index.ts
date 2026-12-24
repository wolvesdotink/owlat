/**
 * Block module: hero.
 *
 * Background-image hero with overlaid content. Uses VML `v:rect` so Outlook
 * gets the background image too; non-Outlook clients use a CSS
 * `background-image` on the wrapper div. The hero stretches to either a
 * fixed `height` (locked) or a `min-height` (fluid).
 *
 * Children are dispatched at the `container` placement so primitives use the
 * same column-cell shell they do inside accordions and nested containers.
 */

import { fullSupport } from '@owlat/shared';
import { itemToBlock, type BlockModule, type Placement } from '../_module';
import { walkItemsPlaintext, ampPaddedItems } from '../_items';
import { innerWidth } from '../../helpers/contentWidth';
import { gradientFallback, gradientToCssOrEmpty } from '../../helpers/gradient';
import { msoTableClose, msoVmlBackground, msoVmlBackgroundClose } from '../../outlook';
import { escapeAttr, escapeCssUrl, escapeCss } from '../../sanitize';
import { backgroundImageCss } from '../../helpers/inline-styles';
import { px } from '../../helpers/padding';
import { OWN_BACKGROUND_CLASS } from '../../helpers/table';
import {
	checkShape,
	checkGradientStopLimit,
	isString,
	isNumber,
	isArray,
	isOneOf,
} from '../../helpers/validation';
import { vmlBackgroundImage } from '../../helpers/clientSupport';

const HERO_BG_POSITIONS = ['top', 'center', 'bottom'] as const;
const HERO_BG_SIZES = ['cover', 'contain'] as const;
const HERO_MODES = ['fixed-height', 'fluid-height'] as const;
const HERO_V_ALIGNS = ['top', 'middle', 'bottom'] as const;

export const heroModule: BlockModule<'hero'> = {
	type: 'hero',
	placements: ['root'] as readonly Placement[],

	layout() {
		// Hero paints its background image directly on the section's outer wrap
		// and emits its own inner padding inside `html()`. The Walker must
		// leave the section's <td> unpadded, or the bg image would be inset by
		// the padding.
		return { sectionMode: 'outer-only' };
	},

	html({ block, content, ctx, walk, width }) {
		const bgPosition = content.backgroundPosition || 'center';
		const bgSize = content.backgroundSize || 'cover';
		const height = px(content.height, 0) || 400;
		const vAlign = escapeCss(content.verticalAlign || 'middle');
		const overlayColor = content.overlayColor;

		const paddingTop = px(content.paddingTop, 40);
		const paddingRight = px(content.paddingRight, 24);
		const paddingBottom = px(content.paddingBottom, 40);
		const paddingLeft = px(content.paddingLeft, 24);

		const childWidth = innerWidth(width, paddingLeft, paddingRight);
		const childHtml = content.items
			.map((item) => walk(itemToBlock(item), childWidth, 'container'))
			.filter(Boolean)
			.join('');

		const heightStyle =
			content.mode === 'fixed-height' ? `height:${height}px;` : `min-height:${height}px;`;
		// The table's `height:100%` resolves against a height only, not against
		// `min-height`. A cell grows past its height when the content is taller.
		const cellHeight =
			content.mode === 'fixed-height'
				? ''
				: `;height:${Math.max(0, height - paddingTop - paddingBottom)}px`;
		// Over the image, the `transparent` keeps clients without alpha from getting
		// a solid box in place of a see-through overlay (`writeEmailColors`).
		const overlayStyle = overlayColor
			? `${content.backgroundImage && overlayColor.startsWith('rgba(') ? 'background-color:transparent;' : ''}background-color:${escapeCss(overlayColor)};`
			: '';
		const gradientCss = escapeCss(gradientToCssOrEmpty(content.backgroundGradient));
		const fallback = gradientFallback(block, ctx);
		// The section around the hero paints the fallback, except a full-width
		// one, which paints no gradient either.
		const fallbackCss = content.fullWidth && fallback ? `background-color:${fallback};` : '';

		const parts: string[] = [];
		// VML with an empty `src` shows a broken picture over the section's
		// colour, so without an image Outlook gets a cell of the same size.
		parts.push(
			content.backgroundImage
				? msoVmlBackground(content.backgroundImage, width, height, fallback || '#ffffff')
				: `<!--[if mso]><table width="${width}" cellpadding="0" cellspacing="0" border="0" role="presentation"><tr><td height="${height}" valign="${escapeAttr(vAlign)}"${fallbackCss && ` style="${fallbackCss}"`}><![endif]-->`
		);
		parts.push(`<!--[if !mso]><!-->`);
		const bgImageCss = content.backgroundImage
			? backgroundImageCss(escapeCssUrl(content.backgroundImage), bgPosition, bgSize)
			: '';
		const divStyle = [fallbackCss, gradientCss, bgImageCss, heightStyle].filter(Boolean).join('');
		parts.push(`<div style="${divStyle}">`);
		parts.push(`<!--<![endif]-->`);
		// The section wrapper marks a hero only for its background colour; the
		// image, gradient and overlay are painted here.
		const paintsBackground = !!(content.backgroundImage || gradientCss || overlayColor);
		const ownBackground =
			paintsBackground && !content.darkBackgroundColor && !content.darkTextColor
				? ` class="${OWN_BACKGROUND_CLASS}"`
				: '';
		parts.push(
			`<table width="100%" height="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"${ownBackground}${overlayStyle ? ` style="${overlayStyle}height:100%"` : ' style="height:100%"'}>`
		);
		parts.push(
			`<tr><td valign="${vAlign}" style="padding:${paddingTop}px ${paddingRight}px ${paddingBottom}px ${paddingLeft}px;vertical-align:${vAlign}${cellHeight}">`
		);
		parts.push(childHtml);
		parts.push(`</td></tr></table>`);
		parts.push(`<!--[if !mso]><!--></div><!--<![endif]-->`);
		parts.push(content.backgroundImage ? msoVmlBackgroundClose() : msoTableClose());
		return parts.join('');
	},

	plaintext({ content, walk }) {
		return walkItemsPlaintext(content.items, walk);
	},

	amp({ content, walk }) {
		// AMP4Email forbids VML and is unreliable with CSS background-image, so
		// the hero degrades to a padded block carrying the overlay/background
		// color. Its child blocks still recurse via `walk` instead of being
		// dropped to an empty comment.
		return ampPaddedItems(
			{
				items: content.items,
				background: content.overlayColor || content.backgroundColor,
				padding: {
					top: px(content.paddingTop, 40),
					right: px(content.paddingRight, 24),
					bottom: px(content.paddingBottom, 40),
					left: px(content.paddingLeft, 24),
				},
			},
			walk
		);
	},

	createDefault() {
		return {
			backgroundImage: '',
			backgroundPosition: 'center',
			backgroundSize: 'cover',
			height: 400,
			mode: 'fixed-height',
			verticalAlign: 'middle',
			items: [],
		};
	},

	compatibility: {
		features: [
			{
				feature: 'Background image',
				description: 'Full-width background image',
				...vmlBackgroundImage,
				fallback: 'Owlat uses VML v:rect background for Outlook hero sections',
				owlatHandled: true,
			},
			{
				feature: 'background-size: cover',
				description: 'Background image covers full area',
				support: { ...fullSupport, gmailApp: 'partial', outlookDesktop: 'partial' },
				canIEmailSlug: 'css-background-size',
				canIEmailDifferences: { outlookDesktop: 'The VML shape stretches the image to a frame' },
				fallback:
					'Outlook on Windows fills the area with the image as a VML frame. The Gmail app shows it at its own size with an account of another provider.',
				owlatHandled: false,
			},
			{
				feature: 'background-position',
				description: 'Background image positioning',
				support: { ...fullSupport, outlookDesktop: 'none' },
				fallback: 'VML centers by default',
				owlatHandled: false,
				canIEmailSlug: 'css-background-position',
			},
			{
				feature: 'Overlay color',
				description: 'Semi-transparent overlay on background',
				support: { ...fullSupport, outlookDesktop: 'partial' },
				fallback: 'Outlook on Windows shows the image without the overlay',
				owlatHandled: false,
			},
			{
				feature: 'Fluid height mode',
				description: 'Hero height adjusts to content',
				support: { ...fullSupport, outlookDesktop: 'partial' },
				fallback: 'Fixed height is more reliable in Outlook',
				owlatHandled: false,
			},
		],
		properties: [
			{
				property: 'backgroundImage',
				description: 'Full-width background image',
				support: fullSupport,
				severity: 'info',
				recommendation: 'Owlat provides VML fallback for Outlook — safe to use',
				owlatHandled: true,
			},
			{
				property: 'backgroundSize',
				description: 'Background image sizing (cover/contain)',
				support: { ...fullSupport, gmailApp: 'partial', outlookDesktop: 'partial' },
				severity: 'info',
				recommendation:
					'VML approximates cover behavior. Center your subject in the image for best results.',
				owlatHandled: false,
			},
			{
				property: 'backgroundPosition',
				description: 'Background image positioning',
				support: { ...fullSupport, outlookDesktop: 'none' },
				severity: 'info',
				recommendation: 'VML centers by default — design around centered positioning',
				owlatHandled: false,
			},
			{
				property: 'overlayColor',
				description: 'Semi-transparent overlay on background',
				support: { ...fullSupport, outlookDesktop: 'partial' },
				severity: 'info',
				recommendation:
					'Outlook on Windows shows the image without the overlay. Ensure text is readable on both.',
				owlatHandled: false,
			},
		],
	},

	validate({ block, content, ctx }) {
		// Shape
		checkShape(
			content as unknown as Record<string, unknown>,
			[
				{
					field: 'backgroundImage',
					check: isString,
					code: 'HERO_BG_IMAGE_TYPE',
					message: 'backgroundImage must be a string',
				},
				{
					field: 'backgroundPosition',
					check: (v) => isOneOf(v, HERO_BG_POSITIONS),
					code: 'HERO_BG_POSITION_INVALID',
					message: 'backgroundPosition must be top, center, or bottom',
				},
				{
					field: 'backgroundSize',
					check: (v) => isOneOf(v, HERO_BG_SIZES),
					code: 'HERO_BG_SIZE_INVALID',
					message: 'backgroundSize must be cover or contain',
				},
				{
					field: 'height',
					check: isNumber,
					code: 'HERO_HEIGHT_TYPE',
					message: 'height must be a number',
				},
				{
					field: 'mode',
					check: (v) => isOneOf(v, HERO_MODES),
					code: 'HERO_MODE_INVALID',
					message: 'mode must be fixed-height or fluid-height',
				},
				{
					field: 'verticalAlign',
					check: (v) => isOneOf(v, HERO_V_ALIGNS),
					code: 'HERO_VALIGN_INVALID',
					message: 'verticalAlign must be top, middle, or bottom',
				},
				{
					field: 'items',
					check: isArray,
					code: 'HERO_ITEMS_TYPE',
					message: 'items must be an array',
				},
			],
			block.id,
			'hero',
			ctx.issues
		);

		// Semantic
		const hasImage = !!content.backgroundImage?.trim();
		if (!hasImage && !content.backgroundColor && !content.backgroundGradient) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'hero',
				severity: 'warning',
				code: 'HERO_NO_BG',
				message: 'Hero block has no background image, color or gradient',
			});
		}

		// Outlook
		if (content.mode === 'fluid-height' && hasImage) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'hero',
				severity: 'warning',
				code: 'OUTLOOK_HERO_FLUID',
				message:
					'Outlook on Windows draws the background image at the set height, so content that grows past it leaves the image. Use fixed-height, or a background color close to the image.',
			});
		}
		checkGradientStopLimit(content.backgroundGradient, block.id, 'hero', ctx.issues);

		// Recurse into items
		for (const item of content.items) {
			ctx.recurse(itemToBlock(item), ctx.depth + 1);
		}
	},
};
