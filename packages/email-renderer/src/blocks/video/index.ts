/**
 * Block module: video.
 *
 * The thumbnail is the background of a link, with a play button of plain
 * boxes centred on it. No client removes any part of that, and there is no
 * image that could break: Gmail drops `position` and `data:` images, so an
 * overlay on an `<img>` cannot work there. Outlook desktop has no background
 * images and gets the same picture as one linked VML group.
 *
 * A background has no height of its own, and the thumbnail's proportions are
 * not known here, so the block is always 16:9 and crops other thumbnails.
 */

import { fullSupport, type VideoBlockContent } from '@owlat/shared';
import type { BlockModule, Placement } from '../_module';
import { toPixelWidth } from '../../helpers/dimensions';
import { cssColorOr, escapeAttr, sanitizeUrl } from '../../sanitize';
import { hideFromOutlook } from '../../helpers/interactive';
import { px } from '../../helpers/padding';
import { SEPARATE_BORDERS } from '../../helpers/table';
import { transformUrl } from '../../helpers/linkTransform';
import { checkShape, isString, isNumber, isOneOf } from '../../helpers/validation';
import { roundedCorners, vmlBackgroundImage } from '../../helpers/clientSupport';

const VIDEO_ALIGNS = ['left', 'center', 'right'] as const;

const ASPECT_RATIO = 9 / 16;
const DEFAULT_PLAY_COLOR = 'rgba(255,255,255,0.9)';
const TRIANGLE_COLOR = '#333333';
/** Behind the thumbnail: what a reader who blocks images sees the button on. */
const PLACEHOLDER_COLOR = '#1f2937';

/**
 * The value of a CSS `url("…")` inside a `style` attribute. Single quotes stay
 * as they are: they are valid there, and a `{{token|'fallback'}}` that the send
 * resolves needs them unescaped.
 */
const cssUrl = (url: string): string =>
	escapeAttr(`"${url.replace(/["\\\r\n]/g, encodeURIComponent)}"`);

/** VML has no alpha in its colours, so an `rgba()` becomes a hex colour and an opacity. */
const vmlFill = (color: string): string => {
	const [, r, g, b, alpha] =
		/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(color.trim()) ?? [];
	if (r === undefined) return `<v:fill color="${escapeAttr(color)}" />`;
	const hex = [r, g, b].map((v) => Math.min(255, Number(v)).toString(16).padStart(2, '0')).join('');
	const opacity = Math.round(Math.min(1, px(alpha, 1)) * 100);
	return `<v:fill color="#${hex}" opacity="${opacity}%" />`;
};

export const renderVideoContent = (content: VideoBlockContent, availableWidth: number): string => {
	if (!content.thumbnailUrl || !content.videoUrl) return '';

	const width = toPixelWidth(content.width, availableWidth);
	const height = Math.round(width * ASPECT_RATIO);
	const playSize = Math.min(px(content.playButtonSize, 64), height);
	const playColor = cssColorOr(content.playButtonColor, DEFAULT_PLAY_COLOR);
	const radius = px(content.borderRadius, 0);
	const align = isOneOf(content.align, VIDEO_ALIGNS) ? content.align : 'center';

	const thumbnailUrl = sanitizeUrl(content.thumbnailUrl);
	const href = escapeAttr(sanitizeUrl(content.videoUrl));
	const alt = escapeAttr(content.alt || 'Video');

	const triangleHeight = Math.round(playSize * 0.44);
	const triangleWidth = Math.round(playSize * 0.34);
	// The triangle's visual centre is left of its box's, so it sits a little to the right.
	const triangleShift = Math.round(playSize * 0.08);

	const left = Math.round((width - playSize) / 2);
	const top = Math.round((height - playSize) / 2);
	const vml =
		`<!--[if mso]><v:group xmlns:v="urn:schemas-microsoft-com:vml" coordorigin="0,0" coordsize="${width},${height}" href="${href}" alt="${alt}" style="width:${width}px;height:${height}px">` +
		`<v:rect fill="t" stroked="f" style="position:absolute;width:${width}px;height:${height}px"><v:fill type="frame" aspect="atleast" src="${escapeAttr(thumbnailUrl)}" color="${PLACEHOLDER_COLOR}" /></v:rect>` +
		`<v:oval fill="t" stroked="f" style="position:absolute;left:${left}px;top:${top}px;width:${playSize}px;height:${playSize}px">${vmlFill(playColor)}</v:oval>` +
		`<v:shape coordsize="100,100" path="m0,0l100,50,0,100xe" fillcolor="${TRIANGLE_COLOR}" stroked="f" style="position:absolute;left:${left + Math.round((playSize - triangleWidth) / 2) + triangleShift}px;top:${top + Math.round((playSize - triangleHeight) / 2)}px;width:${triangleWidth}px;height:${triangleHeight}px" />` +
		`</v:group><![endif]-->`;

	// The space around the button is a share of the width, so the 16:9 box
	// shrinks with the screen without a media query.
	const space = Math.max(0, Math.round(((height - playSize) / 2 / width) * 10000) / 100);
	const triangle = `<span style="display:inline-block;width:0;height:0;margin-left:${2 * triangleShift}px;vertical-align:middle;border-style:solid;border-width:${triangleHeight / 2}px 0 ${triangleHeight / 2}px ${triangleWidth}px;border-color:transparent transparent transparent ${TRIANGLE_COLOR}"></span>`;
	const button = `<div style="width:${playSize}px;height:${playSize}px;margin:0 auto;border-radius:50%;background-color:${playColor};font-size:0px;line-height:${playSize}px;text-align:center">${triangle}</div>`;
	const link = hideFromOutlook(
		`<a href="${href}" target="_blank" title="${alt}" aria-label="${alt}" style="display:block;text-decoration:none"><div style="padding:${space}% 0">${button}</div></a>`
	);

	const image = thumbnailUrl
		? `background-image:url(${cssUrl(thumbnailUrl)});background-position:center;background-size:cover;background-repeat:no-repeat;`
		: '';
	const rounded = radius ? `border-radius:${radius}px;` : '';
	return `<table width="${width}" cellpadding="0" cellspacing="0" border="0" role="presentation" align="${align}" style="width:100%;max-width:${width}px;${SEPARATE_BORDERS}"><tr><td style="padding:0;background-color:${PLACEHOLDER_COLOR};${image}${rounded}">${vml}${link}</td></tr></table>`;
};

export const videoModule: BlockModule<'video'> = {
	type: 'video',
	placements: ['root'] as readonly Placement[],

	isEmpty(content) {
		return !content.thumbnailUrl || !content.videoUrl;
	},

	html({ block, content, ctx, width }) {
		const transformed = ctx.linkTransform
			? { ...content, videoUrl: transformUrl(content.videoUrl, 'video', block.id, ctx) }
			: content;
		return renderVideoContent(transformed, width);
	},

	amp({ content }) {
		// AMP4Email forbids raw <img> and position:absolute overlays, so the
		// video degrades to a clickable <amp-img> thumbnail linking to the
		// video URL. The play-button overlay is dropped.
		if (!content.thumbnailUrl || !content.videoUrl) return '';
		const src = escapeAttr(sanitizeUrl(content.thumbnailUrl));
		const alt = escapeAttr(content.alt || 'Video thumbnail');
		const href = escapeAttr(sanitizeUrl(content.videoUrl));
		const img = `<amp-img src="${src}" alt="${alt}" width="600" height="338" layout="responsive"></amp-img>`;
		return `<a href="${href}">${img}</a>`;
	},

	plaintext({ content }) {
		return `[Video: ${content.alt || 'Watch video'}] ${content.videoUrl}`;
	},

	createDefault() {
		return {
			thumbnailUrl: '',
			videoUrl: '',
			alt: 'Video',
			width: 100,
			align: 'center',
			playButtonColor: 'rgba(255,255,255,0.9)',
			playButtonSize: 64,
		};
	},

	compatibility: {
		features: [
			{
				feature: 'Play button overlay',
				description: 'Play button centred on the thumbnail',
				...vmlBackgroundImage,
				fallback:
					'Built from table cells and a background image; Outlook desktop gets the same picture as VML',
				owlatHandled: true,
			},
			{
				feature: '16:9 thumbnail',
				description: 'Thumbnail shown at 16:9',
				support: { ...fullSupport, gmailApp: 'partial' },
				canIEmailSlug: 'css-background-size',
				canIEmailDifferences: { outlookDesktop: 'Owlat draws the thumbnail as a VML shape' },
				fallback: 'A thumbnail with other proportions is cropped to 16:9 around its centre',
				owlatHandled: true,
			},
			{
				feature: 'Link to video',
				description: 'Clickable thumbnail linking to video URL',
				support: fullSupport,
				fallback: 'N/A — supported everywhere',
				owlatHandled: false,
			},
		],
		properties: [
			{
				property: 'playButtonColor',
				description: 'Fill colour of the play button',
				support: fullSupport,
				severity: 'info',
				recommendation:
					'Pick a colour that stands out from the thumbnail and from the dark triangle',
				owlatHandled: true,
				degradationImpact: 'visual',
			},
			{
				property: 'borderRadius',
				description: 'Rounded corners on video thumbnail',
				support: roundedCorners.support,
				severity: 'info',
				recommendation: 'Square corners in Outlook on Windows — acceptable for video thumbnails',
				owlatHandled: false,
				degradationImpact: 'visual',
			},
		],
	},

	validate({ block, content, ctx }) {
		// Shape
		checkShape(
			content as unknown as Record<string, unknown>,
			[
				{
					field: 'thumbnailUrl',
					check: isString,
					code: 'VIDEO_THUMBNAIL_TYPE',
					message: 'thumbnailUrl must be a string',
				},
				{
					field: 'videoUrl',
					check: isString,
					code: 'VIDEO_URL_TYPE',
					message: 'videoUrl must be a string',
				},
				{ field: 'alt', check: isString, code: 'VIDEO_ALT_TYPE', message: 'alt must be a string' },
				{
					field: 'width',
					check: isNumber,
					code: 'VIDEO_WIDTH_TYPE',
					message: 'width must be a number',
				},
				{
					field: 'align',
					check: (v) => isOneOf(v, VIDEO_ALIGNS),
					code: 'VIDEO_ALIGN_INVALID',
					message: 'align must be left, center, or right',
				},
			],
			block.id,
			'video',
			ctx.issues
		);

		// Semantic
		if (!content.thumbnailUrl || content.thumbnailUrl.trim() === '') {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'video',
				severity: 'error',
				code: 'VIDEO_NO_THUMBNAIL',
				message: 'Video block has no thumbnail URL',
			});
		}
		if (!content.videoUrl || content.videoUrl.trim() === '') {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'video',
				severity: 'error',
				code: 'VIDEO_NO_URL',
				message: 'Video block has no video URL',
			});
		}
	},
};
