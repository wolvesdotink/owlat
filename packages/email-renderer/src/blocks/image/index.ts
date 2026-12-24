/**
 * Block module: image.
 *
 * Renders an `<img>` with optional link wrapping and dark-mode swap
 * (prefers-color-scheme via two stacked images). At column/container
 * placement the image is wrapped in a padding cell + an alignment table so it
 * sits correctly inside the column flow.
 */

import { fullSupport, type ImageBlockContent } from '@owlat/shared';
import type { BlockModule, Placement } from '../_module';
import { nestedItemContentWidth } from '../../helpers/contentWidth';
import { toPixelWidth } from '../../helpers/dimensions';
import { escapeAttr, sanitizeUrl } from '../../sanitize';
import { px } from '../../helpers/padding';
import { wrapNestedItem } from '../../helpers/table';
import { notMso } from '../../outlook';
import { transformUrl } from '../../helpers/linkTransform';
import { checkShape, isString, isNumber, isOneOf } from '../../helpers/validation';
import { darkRulesSupport, mobileRules, roundedCorners } from '../../helpers/clientSupport';

const ALIGNS = ['left', 'center', 'right'] as const;

/** Lets an image with a fixed height keep its proportions once a phone makes it narrower. */
const FIXED_HEIGHT_CLASS = 'owlat-img-height';
const FIXED_HEIGHT_RULE = `.${FIXED_HEIGHT_CLASS}{height:auto!important}`;

/** Build the bare `<img>` element + optional `<a>` wrap, no surrounding table. */
const renderImgElement = (
	content: ImageBlockContent,
	widthPx: number,
	fillsParent: boolean
): string => {
	const imgStyles: string[] = [
		'display:block',
		...(fillsParent ? ['width:100%'] : [`width:${widthPx}px`, 'max-width:100%']),
		'border:0',
		'outline:none',
	];
	const height = px(content.height, 0);
	if (height) imgStyles.push(`height:${height}px`);
	else imgStyles.push('height:auto');
	const borderRadius = px(content.borderRadius, 0);
	if (borderRadius) imgStyles.push(`border-radius:${borderRadius}px`);

	const mobileClass = content.fluidOnMobile ? 'owlat-fluid-img' : height ? FIXED_HEIGHT_CLASS : '';
	const titleAttr = content.title ? ` title="${escapeAttr(content.title)}"` : '';
	const srcsetAttr = content.srcset ? ` srcset="${escapeAttr(content.srcset)}"` : '';
	const sizesAttr = content.sizes ? ` sizes="${escapeAttr(content.sizes)}"` : '';
	const safeSrc = escapeAttr(sanitizeUrl(content.src));
	// A decorative image is intentionally hidden from assistive tech: empty alt
	// plus role="presentation", whatever alt text may still be stored.
	const isDecorative = content.decorative === true;
	const safeAlt = isDecorative ? '' : escapeAttr(content.alt || '');
	const roleAttr = isDecorative ? ' role="presentation"' : '';

	const safeDarkSrc = escapeAttr(sanitizeUrl(content.darkSrc ?? ''));
	let imageHtml: string;
	if (safeDarkSrc) {
		const lightClasses = [mobileClass, 'owlat-light-img'].filter(Boolean).join(' ');
		const darkClasses = [mobileClass, 'owlat-dark-img'].filter(Boolean).join(' ');
		const lightImg = `<img src="${safeSrc}" alt="${safeAlt}"${roleAttr}${titleAttr} width="${widthPx}" border="0" class="${lightClasses}"${srcsetAttr}${sizesAttr} style="${imgStyles.join(';')}" />`;
		// No `srcset`: it lists sizes of the light picture, and a client that reads
		// it prefers it to `src`.
		const darkImg = `<img src="${safeDarkSrc}" alt="${safeAlt}"${roleAttr}${titleAttr} width="${widthPx}" border="0" class="${darkClasses}" style="${[...imgStyles, 'display:none'].join(';')}" />`;
		// Outlook on Windows ignores `display:none` on an image and would draw both.
		imageHtml = lightImg + notMso(darkImg);
	} else {
		imageHtml = `<img src="${safeSrc}" alt="${safeAlt}"${roleAttr}${titleAttr} width="${widthPx}" border="0"${mobileClass ? ` class="${mobileClass}"` : ''}${srcsetAttr}${sizesAttr} style="${imgStyles.join(';')}" />`;
	}

	const linkAriaLabel = !isDecorative && content.alt ? ` aria-label="${safeAlt}"` : '';
	if (content.linkUrl) {
		return `<a href="${escapeAttr(sanitizeUrl(content.linkUrl))}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;border:0;display:block"${linkAriaLabel}>${imageHtml}</a>`;
	}
	return imageHtml;
};

/**
 * The image in its alignment table. An image at 100% fills whatever box it is
 * in, so it grows with a column that stacks on a phone; its pixel width is only
 * the attribute Outlook reads. A narrower one was sized on purpose (a logo, an
 * icon) and keeps that size unless it opts into `fluidOnMobile`.
 */
const renderAlignedImage = (content: ImageBlockContent, availableWidth: number): string => {
	if (!content.src) return '';
	const widthPx = toPixelWidth(content.width, availableWidth);
	const fillsParent = widthPx === availableWidth;
	const tableAlign = isOneOf(content.align, ALIGNS) ? content.align : 'center';
	// Without a width the table shrinks to the picture file's own size, and a
	// percentage width on the image then resolves against that.
	const tableWidth = fillsParent
		? ' width="100%"'
		: content.fluidOnMobile
			? ' class="owlat-col-table"'
			: '';
	return `<table${tableWidth} cellpadding="0" cellspacing="0" border="0" role="presentation" align="${tableAlign}"><tr><td>${renderImgElement(content, widthPx, fillsParent)}</td></tr></table>`;
};

export const imageModule: BlockModule<'image'> = {
	type: 'image',
	placements: ['root', 'column', 'container'] as readonly Placement[],

	isEmpty(content) {
		return !content.src;
	},

	html({ block, content, ctx, placement, width }) {
		const transformed =
			ctx.linkTransform && content.linkUrl
				? { ...content, linkUrl: transformUrl(content.linkUrl, 'image', block.id, ctx) }
				: content;
		const isFixedHeight = !content.fluidOnMobile && px(content.height, 0) !== 0;
		if (isFixedHeight && !ctx.responsiveRules.includes(FIXED_HEIGHT_RULE)) {
			ctx.responsiveRules.push(FIXED_HEIGHT_RULE);
		}
		if (placement === 'root') return renderAlignedImage(transformed, width);
		const image = renderAlignedImage(transformed, nestedItemContentWidth(content, width));
		return image && wrapNestedItem(content, image);
	},

	plaintext({ content }) {
		// An image the author marked decorative carries nothing a text-only reader
		// can act on (unless it links somewhere), so it is skipped rather than
		// emitting a bare `[Image]` placeholder between paragraphs. A content
		// image whose alt text is merely missing still gets the placeholder —
		// dropping it would hide from the text part that anything was there.
		if (content.decorative && !content.linkUrl) return '';
		const alt = content.alt ? `[Image: ${content.alt}]` : '[Image]';
		return content.linkUrl ? `${alt} (${content.linkUrl})` : alt;
	},

	amp({ content }) {
		if (!content.src) return '';
		const src = sanitizeUrl(content.src);
		if (!src) return '';
		const width = px(content.width, 0) || 600;
		const height = px(content.height, 0) || Math.round(width * 0.6);
		const alt = escapeAttr(content.alt || '');
		const imgTag = `<amp-img src="${escapeAttr(src)}" alt="${alt}" width="${width}" height="${height}" layout="responsive"></amp-img>`;
		if (content.linkUrl) {
			const href = sanitizeUrl(content.linkUrl);
			return href ? `<a href="${escapeAttr(href)}">${imgTag}</a>` : imgTag;
		}
		return imgTag;
	},

	createDefault() {
		return {
			src: '',
			alt: '',
			width: 100,
			align: 'center',
			storageId: undefined,
			linkUrl: undefined,
		};
	},

	compatibility: {
		features: [
			{
				feature: 'border-radius',
				description: 'Rounded corners on images',
				...roundedCorners,
				fallback: 'Square corners in Outlook on Windows',
				owlatHandled: false,
			},
			{
				feature: 'Fluid on mobile',
				description: 'Image scales to 100% width on small screens',
				support: mobileRules.support,
				fallback: 'Outlook on Windows and Thunderbird keep the set width',
				owlatHandled: false,
			},
			{
				feature: 'Animated GIF',
				description: 'Animated GIF playback',
				support: { ...fullSupport, outlookDesktop: 'partial' },
				canIEmailSlug: 'image-gif',
				fallback: 'Outlook on Windows shows the first frame only, or stops after three rounds',
				owlatHandled: false,
			},
			{
				feature: 'srcset',
				description: 'Responsive image srcset for retina displays',
				support: {
					...fullSupport,
					gmail: 'none',
					gmailApp: 'none',
					outlookDesktop: 'none',
					outlook365: 'none',
					outlookNew: 'none',
					outlookMac: 'none',
					yahooMail: 'none',
					protonMail: 'none',
				},
				canIEmailSlug: 'html-srcset',
				fallback: 'Falls back to base src attribute in unsupported clients',
				owlatHandled: false,
			},
			{
				feature: 'SVG images',
				description: 'SVG image format support',
				support: { ...fullSupport, gmail: 'partial', gmailApp: 'partial' },
				canIEmailSlug: 'image-svg',
				fallback:
					'Gmail shows the image as a PNG. Outlook 2016 and older show none, so a PNG or JPG is safer.',
				owlatHandled: false,
			},
			{
				feature: 'Dark mode image swap',
				description: 'Alternative image source shown in dark mode via prefers-color-scheme CSS',
				support: darkRulesSupport,
				canIEmailSlug: 'css-at-media-prefers-color-scheme',
				fallback: 'Light mode image shown in all modes',
				owlatHandled: true,
			},
			{
				feature: 'max-width CSS',
				description: 'CSS max-width property for image sizing',
				support: fullSupport,
				canIEmailSlug: 'css-max-width',
				canIEmailDifferences: { outlookDesktop: 'Owlat also sets the width attribute' },
				fallback: 'Outlook on Windows follows the width attribute, which Owlat sets',
				owlatHandled: true,
			},
		],
		properties: [
			{
				property: 'borderRadius',
				description: 'Rounded corners on images',
				support: roundedCorners.support,
				severity: 'warning',
				recommendation: 'Use a PNG with baked-in corners if Outlook on Windows is critical',
				owlatHandled: false,
				degradationImpact: 'visual',
				fixes: [
					{
						action: 'remove-property',
						property: 'borderRadius',
						description: 'Remove border-radius for consistent square corners everywhere',
					},
				],
			},
			{
				property: 'fluidOnMobile',
				description: 'Image scales to full width on mobile',
				support: mobileRules.support,
				severity: 'info',
				recommendation:
					'Outlook on Windows and Thunderbird keep the set width, which suits a desktop client',
				owlatHandled: true,
			},
			{
				property: 'srcset',
				description: 'Responsive image srcset for retina/HiDPI',
				support: {
					...fullSupport,
					gmail: 'none',
					gmailApp: 'none',
					outlookDesktop: 'none',
					outlook365: 'none',
					outlookNew: 'none',
					outlookMac: 'none',
					yahooMail: 'none',
					protonMail: 'none',
				},
				severity: 'info',
				recommendation: 'Always provide a base src attribute as fallback',
				owlatHandled: true,
			},
			{
				property: 'darkSrc',
				description: 'Alternative image for dark mode',
				support: darkRulesSupport,
				severity: 'info',
				recommendation:
					'Gmail, Yahoo, Thunderbird, ProtonMail and Outlook on Windows always show the light image, so make it work on a dark background too',
				owlatHandled: true,
			},
		],
	},

	validate({ block, content, ctx }) {
		// Shape
		checkShape(
			content as unknown as Record<string, unknown>,
			[
				{ field: 'src', check: isString, code: 'IMAGE_SRC_TYPE', message: 'src must be a string' },
				{ field: 'alt', check: isString, code: 'IMAGE_ALT_TYPE', message: 'alt must be a string' },
				{
					field: 'width',
					check: isNumber,
					code: 'IMAGE_WIDTH_TYPE',
					message: 'width must be a number',
				},
				{
					field: 'align',
					check: (v) => isOneOf(v, ALIGNS),
					code: 'IMAGE_ALIGN_INVALID',
					message: 'align must be left, center, or right',
				},
			],
			block.id,
			'image',
			ctx.issues
		);

		// Semantic
		if (!content.src || content.src.trim() === '') {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'image',
				severity: 'error',
				code: 'IMAGE_NO_SRC',
				message: 'Image block has no source URL',
			});
		}
		// `decorative` is the explicit "empty alt is intentional" opt-out, so it
		// satisfies the alt-text requirement instead of tripping it.
		if (!content.decorative && (!content.alt || content.alt.trim() === '')) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'image',
				severity: 'warning',
				code: 'IMAGE_NO_ALT',
				message: 'Image block is missing alt text (accessibility)',
			});
		}
		if (content.src?.startsWith('data:')) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'image',
				severity: 'warning',
				code: 'IMAGE_DATA_URI',
				message:
					'Image uses a data URI — this increases email size significantly and some clients block data URIs. Use a hosted URL instead.',
			});
		}

		// Outlook
		if (!content.width || content.width <= 0) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'image',
				severity: 'warning',
				code: 'OUTLOOK_IMAGE_NO_WIDTH',
				message:
					'Image has no explicit width — Outlook may render at full size or 0px. Always set a width.',
			});
		}
	},
};
