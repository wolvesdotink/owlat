/**
 * Block module: carousel.
 *
 * Without the head CSS the block is its first image. The CSS shows the dots and
 * optional thumbnails where they work (see `addInteractiveRules`) and switches
 * slides through one hidden radio input each. Outlook desktop gets the first
 * image only: it ignores `display:none` on images and nested tables.
 */

import { type CarouselBlockContent } from '@owlat/shared';
import type { BlockModule, Placement } from '../_module';
import type { RenderContext } from '../../types';
import { cssColorOr, escapeAttr, sanitizeUrl } from '../../sanitize';
import { transformUrl } from '../../helpers/linkTransform';
import {
	addInteractiveRules,
	checkedToggleDifferences,
	checkedToggleSupport,
	hideFromOutlook,
} from '../../helpers/interactive';
import { px } from '../../helpers/padding';
import { checkShape, isString, isArray, isObject } from '../../helpers/validation';
import { roundedCorners } from '../../helpers/clientSupport';

/** The rules for carousels of `count` slides; they hold no id or colour, so carousels share them. */
const carouselRules = (count: number): string => {
	const perSlide = (target: string): string =>
		Array.from(
			{ length: count },
			(_, i) => `.owlat-car-${i}:checked~div .owlat-car-${target}${i}`
		).join(',');
	return (
		`.owlat-car-radio:checked~div .owlat-car-slide{display:none!important}` +
		`${perSlide('s')}{display:block!important;max-height:none!important}` +
		`.owlat-car-radio:checked~.owlat-car-nav{display:block!important}` +
		`${perSlide('c')}{border-color:currentColor!important}`
	);
};

const renderCarouselContent = (
	content: CarouselBlockContent,
	ctx: RenderContext,
	blockId: string,
	imageWidth: number
): string => {
	const images = content.images;
	if (!images || images.length === 0) return '';

	const carouselId = `owlat-car-${escapeAttr(blockId)}`;
	const iconColor = cssColorOr(content.iconColor, cssColorOr(ctx.theme.primaryColor, '#333333'));
	const inactiveColor = cssColorOr(content.iconInactiveColor, '#cccccc');
	const iconWidth = px(content.iconWidth, 0) || 12;
	const radius = px(content.borderRadius, 0);
	const borderRadius = radius ? `border-radius:${radius}px;` : '';
	const thumbnailWidth = px(content.thumbnailWidth, 0);

	const radios = images
		.map(
			(_, i) =>
				`<input type="radio" id="${carouselId}-${i}" name="${carouselId}" class="owlat-car-radio owlat-car-${i}" style="display:none"${i === 0 ? ' checked="checked"' : ''} />`
		)
		.join('');

	const slides = images.map((img, i) => {
		const linkOpen = img.linkUrl
			? `<a href="${escapeAttr(sanitizeUrl(img.linkUrl))}" target="_blank">`
			: '';
		const linkClose = img.linkUrl ? '</a>' : '';
		const hidden = i === 0 ? '' : ' style="display:none;max-height:0;overflow:hidden"';
		const safeSrc = escapeAttr(sanitizeUrl(img.src));
		const safeAlt = escapeAttr(img.alt || '');
		return `<div class="owlat-car-slide owlat-car-s${i}"${hidden}>${linkOpen}<img src="${safeSrc}" alt="${safeAlt}" width="${imageWidth}" style="display:block;width:100%;height:auto;${borderRadius}" border="0" />${linkClose}</div>`;
	});
	const [firstSlide, ...otherSlides] = slides;
	if (otherSlides.length === 0) return `<div>${firstSlide}</div>`;

	addInteractiveRules(ctx, carouselRules(images.length));

	// The active colour waits in `color`, so one shared rule can switch any
	// control of any carousel to it. A dot is all border for the same reason.
	const nav = (controls: string): string =>
		`<div class="owlat-car-nav" style="display:none;text-align:center;padding-top:8px">${controls}</div>`;
	const dots = images
		.map(
			(_, i) =>
				`<label for="${carouselId}-${i}" class="owlat-car-c${i}" style="display:inline-block;width:0;height:0;margin:0 4px;border:${iconWidth / 2}px solid ${inactiveColor};border-radius:50%;color:${iconColor};cursor:pointer"></label>`
		)
		.join('');
	const thumbs =
		thumbnailWidth > 0
			? images
					.map((img, i) => {
						const safeThumbSrc = escapeAttr(sanitizeUrl(img.thumbnailSrc || img.src));
						return `<label for="${carouselId}-${i}" class="owlat-car-c${i}" style="display:inline-block;margin:0 2px;cursor:pointer;border:2px solid transparent;color:${iconColor};${borderRadius}"><img src="${safeThumbSrc}" alt="" width="${thumbnailWidth}" style="display:block;width:${thumbnailWidth}px;height:auto;${borderRadius}" border="0" /></label>`;
					})
					.join('')
			: '';

	const controls = hideFromOutlook(nav(dots) + (thumbs ? nav(thumbs) : ''));
	return `${hideFromOutlook(radios)}<div>${firstSlide}${hideFromOutlook(otherSlides.join(''))}</div>${controls}`;
};

export const carouselModule: BlockModule<'carousel'> = {
	type: 'carousel',
	placements: ['root'] as readonly Placement[],

	isEmpty(content) {
		return !content.images || content.images.length === 0;
	},

	preflight({ ctx }) {
		ctx.warnings.push(
			'Carousel slides only change in Apple Mail, iOS Mail and Samsung Mail. Other clients, Gmail and Outlook among them, show the first image without dots or thumbnails.'
		);
	},

	html({ block, content, ctx, width }) {
		const transformed = ctx.linkTransform
			? {
					...content,
					images: content.images.map((img) => ({
						...img,
						linkUrl: img.linkUrl
							? transformUrl(img.linkUrl, 'carousel', block.id, ctx)
							: img.linkUrl,
					})),
				}
			: content;
		return renderCarouselContent(transformed, ctx, block.id, width);
	},

	plaintext({ content }) {
		return content.images
			.map((img, i) => {
				const alt = img.alt ? `[Image ${i + 1}: ${img.alt}]` : `[Image ${i + 1}]`;
				return img.linkUrl ? `${alt} (${img.linkUrl})` : alt;
			})
			.join('\n');
	},

	amp({ content }) {
		const slides = content.images
			.map((img) => {
				const src = sanitizeUrl(img.src);
				if (!src) return '';
				const alt = escapeAttr(img.alt || '');
				const tag = `<amp-img src="${escapeAttr(src)}" alt="${alt}" width="600" height="400" layout="responsive"></amp-img>`;
				if (img.linkUrl) {
					const href = sanitizeUrl(img.linkUrl);
					return href ? `<a href="${escapeAttr(href)}">${tag}</a>` : tag;
				}
				return tag;
			})
			.join('\n');
		return `<amp-carousel width="600" height="400" layout="responsive" type="slides">${slides}</amp-carousel>`;
	},

	createDefault(theme) {
		return {
			images: [],
			iconWidth: 12,
			iconColor: theme.primaryColor ?? '#000000',
			iconInactiveColor: '#cccccc',
			thumbnailWidth: 0,
		};
	},

	compatibility: {
		features: [
			{
				feature: 'CSS-only sliding',
				description: 'Image carousel using radio button + :checked CSS pattern',
				support: checkedToggleSupport,
				fallback: 'The first image is shown on its own',
				owlatHandled: true,
				canIEmailSlug: 'css-pseudo-class-checked',
				canIEmailDifferences: checkedToggleDifferences,
			},
			{
				feature: 'Navigation dots',
				description: 'Clickable navigation indicators below carousel',
				support: checkedToggleSupport,
				fallback: 'Dots are hidden',
				owlatHandled: true,
			},
			{
				feature: 'Thumbnail strip',
				description: 'Thumbnail images for navigation',
				support: checkedToggleSupport,
				fallback: 'Thumbnails are hidden',
				owlatHandled: true,
			},
		],
		properties: [
			{
				property: 'thumbnailWidth',
				description: 'Thumbnail strip width for navigation',
				support: checkedToggleSupport,
				severity: 'info',
				recommendation:
					'Put the most important image first: clients without the toggle show only that one',
				owlatHandled: true,
				degradationImpact: 'functional',
			},
			{
				property: 'borderRadius',
				description: 'Rounded corners on carousel images',
				support: roundedCorners.support,
				severity: 'info',
				recommendation: 'Square corners in Outlook on Windows',
				owlatHandled: false,
				degradationImpact: 'visual',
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
					field: 'images',
					check: isArray,
					code: 'CAROUSEL_IMAGES_TYPE',
					message: 'images must be an array',
				},
			],
			block.id,
			'carousel',
			ctx.issues
		);

		if (isArray(ic['images'])) {
			for (let i = 0; i < (ic['images'] as unknown[]).length; i++) {
				const img = (ic['images'] as unknown[])[i];
				if (!isObject(img) || !isString(img['src']) || !isString(img['alt'])) {
					ctx.issues.push({
						blockId: block.id,
						blockType: 'carousel',
						severity: 'error',
						code: 'CAROUSEL_IMAGE_SHAPE',
						message: `image ${i} must have src and alt strings`,
					});
				}
			}
		}

		// Semantic
		ctx.issues.push({
			blockId: block.id,
			blockType: 'carousel',
			severity: 'info',
			code: 'GMAIL_FORM_ELEMENTS',
			message:
				'Carousel slides cannot be changed in Gmail, which does not support :checked: only the first image is shown',
		});

		if (!content.images || content.images.length === 0) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'carousel',
				severity: 'error',
				code: 'CAROUSEL_NO_IMAGES',
				message: 'Carousel block has no images',
			});
		} else if (content.images.length === 1) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'carousel',
				severity: 'info',
				code: 'CAROUSEL_SINGLE_IMAGE',
				message: 'Carousel has only one image — consider using an image block instead',
			});
		}
		if (content.images && content.images.length > 8) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'carousel',
				severity: 'warning',
				code: 'CAROUSEL_MANY_IMAGES',
				message: `Carousel has ${content.images.length} images — more than 8 increases email size significantly and may cause slow loading`,
			});
		}
		for (const img of content.images || []) {
			if (!img.src || img.src.trim() === '') {
				ctx.issues.push({
					blockId: block.id,
					blockType: 'carousel',
					severity: 'error',
					code: 'CAROUSEL_IMAGE_NO_SRC',
					message: 'Carousel image has no source URL',
				});
			}
			if (ctx.options?.accessibilityAudit && (!img.alt || img.alt.trim() === '')) {
				ctx.issues.push({
					blockId: block.id,
					blockType: 'carousel',
					severity: 'warning',
					code: 'A11Y_CAROUSEL_IMAGE_NO_ALT',
					message: 'Carousel image is missing alt text',
				});
			}
		}
	},
};
