/**
 * Block module: social.
 *
 * Renders enabled social-platform icons either as a horizontal row of
 * inline-block links (Apple Mail) wrapped in MSO conditional comments for
 * Outlook, or as a vertical stack, with the network names next to the icons
 * when `showLabels` is set.
 *
 * `iconColor` and `iconStyle` draw nothing. The hosted icons are images in one
 * style with fixed brand colours, so a colour behind them would show only at
 * their rounded corners, and mail clients cannot recolour an image. Both stay
 * in the content type because stored blocks and API callers send them.
 *
 * Accepted at `root` and `container` placement — the builder offers the social
 * block in the container/hero add-block menu (`canBeInContainer: true`), and
 * container/hero dispatch their children at the `container` placement. At
 * `container` placement the icons are wrapped in a padding cell so they get
 * vertical rhythm between sibling items (the container just concatenates
 * children). The historical `renderColumnItem` switch did not accept social
 * blocks, so `column` remains unsupported.
 */

import {
	fullSupport,
	SOCIAL_PLATFORMS,
	type SocialBlockContent,
	type SocialLink,
	type SocialPlatform,
} from '@owlat/shared';
import type { BlockModule, Placement } from '../_module';
import { cssColorOr, escapeAttr, escapeCss, sanitizeUrl } from '../../sanitize';
import { isBrandHexColor, readableTextColor } from '@owlat/shared/brandKit';
import { transformUrl } from '../../helpers/linkTransform';
import { px } from '../../helpers/padding';
import { nestedItemContentWidth } from '../../helpers/contentWidth';
import { checkShape, isString, isNumber, isArray, isOneOf } from '../../helpers/validation';

const SOCIAL_ALIGNS = ['left', 'center', 'right'] as const;
const SOCIAL_ICON_STYLES = ['filled', 'outline'] as const;
const DEFAULT_ICON_SIZE = 32;
const DEFAULT_ICON_SPACING = 12;

const PLATFORM_NAMES: Record<SocialPlatform, string> = Object.fromEntries(
	(Object.entries(SOCIAL_PLATFORMS) as [SocialPlatform, { label: string }][]).map(([value, m]) => [
		value,
		m.label,
	])
) as Record<SocialPlatform, string>;

/**
 * The image a link shows: the author's own, or the icon the web app serves
 * from `apps/web/public/social-icons`. `assetBaseUrl` is that app's absolute
 * origin ('' keeps the path site-relative for previews inside the app).
 *
 * The files in `social-icons/filled` next to `badge` must stay: delivered
 * emails load them from there, and an email in an inbox cannot be changed.
 */
export const socialIconUrl = (
	link: Pick<SocialLink, 'platform' | 'iconUrl'>,
	assetBaseUrl = ''
): string => link.iconUrl || `${assetBaseUrl}/social-icons/badge/${link.platform}.png`;

const LABEL_FONT_SIZE = 14;
const LABEL_GAP = 8;
/** Width of an average letter in Arial, as a share of the font size. */
const LETTER_WIDTH = 0.6;
const DEFAULT_TEXT_COLOR = '#333333';

/** What the block takes from the email around it. */
export interface SocialRenderContext {
	/** Pixels the row may take up; Outlook cannot wrap cells by itself. */
	width?: number;
	fontFamily?: string;
	textColor?: string;
	direction?: 'ltr' | 'rtl';
}

/** The colour of labels and alt text: the email's text colour, or white on a dark block. */
export const socialTextColor = (
	content: Pick<SocialBlockContent, 'backgroundColor'>,
	bodyTextColor?: string
): string => {
	const background: unknown = content.backgroundColor;
	return typeof background === 'string' &&
		isBrandHexColor(background) &&
		readableTextColor(background) === '#ffffff'
		? '#ffffff'
		: cssColorOr(bodyTextColor, DEFAULT_TEXT_COLOR);
};

/** Font size at which a blocked image's alt text fits the icon, if a readable one does. */
const altFontSize = (name: string, iconSize: number): number =>
	Math.min(14, Math.max(10, Math.floor(iconSize / (name.length * LETTER_WIDTH))));

const TABLE_ATTRS = 'cellpadding="0" cellspacing="0" border="0" role="presentation"';

/**
 * The inner social-icon HTML. Exported because XSS regression tests and the
 * legacy unit suite assert on its output directly.
 */
export const renderSocialContent = (
	content: SocialBlockContent,
	assetBaseUrl = '',
	around: SocialRenderContext = {}
): string => {
	const enabledLinks = content.links.filter((link) => link.enabled && link.url);
	if (enabledLinks.length === 0) return '';

	const halfSpacing = Math.floor(px(content.iconSpacing, DEFAULT_ICON_SPACING) / 2);
	const iconSize = px(content.iconSize, DEFAULT_ICON_SIZE);
	const align = escapeAttr(content.align);
	const showLabels = content.showLabels === true;
	const color = socialTextColor(content, around.textColor);
	const fontFamily = escapeCss(around.fontFamily || 'Arial, sans-serif');
	const labelSide = around.direction === 'rtl' ? 'right' : 'left';

	const items = enabledLinks.map((link) => {
		const name = PLATFORM_NAMES[link.platform] || link.platform;
		const src = escapeAttr(sanitizeUrl(socialIconUrl(link, assetBaseUrl)));
		const href = escapeAttr(sanitizeUrl(link.url));
		const image = (alt: string, altStyle = '') =>
			`<img src="${src}" alt="${alt}" width="${iconSize}" height="${iconSize}" style="display:block;border:0;outline:none;margin:0 auto;width:${iconSize}px;height:${iconSize}px${altStyle}" border="0" />`;
		const anchor = (style: string, inner: string, attrs = '') =>
			`<a href="${href}" target="_blank" rel="noopener noreferrer"${attrs} style="${style}">${inner}</a>`;

		if (!showLabels) {
			// The row has a font size of 0, which would hide a blocked image's alt
			// text, so the image sets its own text style.
			const altStyle = `;font-size:${altFontSize(name, iconSize)}px;line-height:1.2;word-break:break-word;font-family:${fontFamily};color:${color}`;
			return {
				cells: '',
				html: anchor('text-decoration:none', image(escapeAttr(name), altStyle)),
				width: iconSize,
			};
		}
		// The label names the network, so the icon's own link is left out for
		// screen readers and the keyboard.
		const icon = anchor('text-decoration:none', image(''), ' aria-hidden="true" tabindex="-1"');
		const label = anchor(`color:${color};text-decoration:none`, escapeAttr(name));
		const cells = `<td width="${iconSize}" valign="middle" style="vertical-align:middle;width:${iconSize}px">${icon}</td><td valign="middle" style="vertical-align:middle;padding-${labelSide}:${LABEL_GAP}px;font-size:${LABEL_FONT_SIZE}px;line-height:20px;white-space:nowrap;text-align:${labelSide};font-family:${fontFamily};color:${color}">${label}</td>`;
		return {
			cells,
			html: `<table ${TABLE_ATTRS}><tr>${cells}</tr></table>`,
			width: iconSize + LABEL_GAP + Math.ceil(name.length * LABEL_FONT_SIZE * LETTER_WIDTH),
		};
	});

	if (content.mode === 'vertical') {
		const rows = items
			.map(({ html }) => {
				return `<tr><td style="padding:${halfSpacing}px 0;text-align:${align}">${html}</td></tr>`;
			})
			.join('');
		return `<table ${TABLE_ATTRS} align="${align}">${rows}</table>`;
	}

	// Every other client wraps the inline blocks; Outlook gets its rows here.
	const available = around.width ?? Infinity;
	const rows: string[][] = [[]];
	let used = 0;
	for (const { html, width } of items) {
		const itemWidth = width + 2 * halfSpacing;
		if (used > 0 && used + itemWidth > available) {
			rows.push([]);
			used = 0;
		}
		used += itemWidth;
		rows[rows.length - 1]!.push(
			`<!--[if mso | IE]><td style="vertical-align:top;padding:0 ${halfSpacing}px"><![endif]--><div style="display:inline-block;vertical-align:top;text-align:center;padding:0 ${halfSpacing}px">${html}</div><!--[if mso | IE]></td><![endif]-->`
		);
	}

	const alignStyle =
		content.align === 'left'
			? 'text-align:left'
			: content.align === 'right'
				? 'text-align:right'
				: 'text-align:center';
	const [open, between, close] =
		rows.length === 1
			? [`<table ${TABLE_ATTRS} align="${align}"><tr>`, '', '</tr></table>']
			: [
					`<table width="100%" ${TABLE_ATTRS}><tr><td align="${align}"><table ${TABLE_ATTRS}><tr>`,
					`<!--[if mso | IE]></tr></table></td></tr><tr><td align="${align}"><table ${TABLE_ATTRS}><tr><![endif]-->`,
					'</tr></table></td></tr></table>',
				];
	return `<div style="${alignStyle};font-size:0;word-spacing:normal"><!--[if mso | IE]>${open}<![endif]-->${rows.map((row) => row.join('')).join(between)}<!--[if mso | IE]>${close}<![endif]--></div>`;
};

export const socialModule: BlockModule<'social'> = {
	type: 'social',
	placements: ['root', 'container'] as readonly Placement[],

	isEmpty(content) {
		return content.links.every((link) => !link.enabled || !link.url);
	},

	html({ block, content, ctx, placement, width }) {
		const transformed = ctx.linkTransform
			? {
					...content,
					links: content.links.map((link) => ({
						...link,
						url: link.url ? transformUrl(link.url, 'social', block.id, ctx) : link.url,
					})),
				}
			: content;
		const inner = renderSocialContent(transformed, ctx.assetBaseUrl, {
			width: placement === 'root' ? width : nestedItemContentWidth(content, width),
			fontFamily: ctx.theme.fontFamily,
			textColor: ctx.theme.bodyTextColor,
			direction: ctx.direction,
		});
		if (placement === 'container' && inner) {
			// Wrap in a padding cell so nested icons get vertical rhythm between
			// sibling container items (the container concatenates children raw).
			return `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"><tr><td style="padding:8px 0">${inner}</td></tr></table>`;
		}
		return inner;
	},

	plaintext({ content }) {
		return content.links
			.filter((link) => link.enabled && link.url)
			.map((link) => `${link.platform}: ${link.url}`)
			.join('\n');
	},

	amp({ content }) {
		// AMP4Email forbids raw <img>, so each icon becomes an <amp-img>. We use
		// a single-row table of linked icons rather than the MSO inline-block
		// markup, which AMP does not need.
		const enabledLinks = content.links.filter((link) => link.enabled && link.url);
		if (enabledLinks.length === 0) return '';

		const size = px(content.iconSize, DEFAULT_ICON_SIZE);
		const halfSpacing = Math.floor(px(content.iconSpacing, DEFAULT_ICON_SPACING) / 2);

		const cells = enabledLinks
			.map((link) => {
				const name = escapeAttr(PLATFORM_NAMES[link.platform] || link.platform);
				const iconSrc = escapeAttr(sanitizeUrl(socialIconUrl(link)));
				const safeUrl = escapeAttr(sanitizeUrl(link.url));
				const img = `<amp-img src="${iconSrc}" alt="${name}" width="${size}" height="${size}" layout="fixed"></amp-img>`;
				const cell = `<td style="padding:0 ${halfSpacing}px"><a href="${safeUrl}">${img}</a></td>`;
				if (content.showLabels !== true) return cell;
				return `${cell}<td style="padding-right:${halfSpacing}px;font-size:${LABEL_FONT_SIZE}px"><a href="${safeUrl}" style="color:${DEFAULT_TEXT_COLOR};text-decoration:none">${name}</a></td>`;
			})
			.join('');

		return `<table cellpadding="0" cellspacing="0" border="0" role="presentation" align="${escapeAttr(content.align)}"><tr>${cells}</tr></table>`;
	},

	createDefault() {
		return {
			links: [
				{ platform: 'twitter', url: '', enabled: true },
				{ platform: 'facebook', url: '', enabled: true },
				{ platform: 'instagram', url: '', enabled: true },
				{ platform: 'linkedin', url: '', enabled: true },
				{ platform: 'youtube', url: '', enabled: false },
			],
			iconStyle: 'filled',
			align: 'center',
			iconSize: DEFAULT_ICON_SIZE,
			iconSpacing: DEFAULT_ICON_SPACING,
			iconColor: '#374151',
		};
	},

	compatibility: {
		features: [
			{
				feature: 'Icon rendering',
				description: 'Social media icons display',
				support: fullSupport,
				fallback:
					'Social icons rendered as img tags with a pixel size; a blocked image shows the network name',
				owlatHandled: true,
				canIEmailSlug: 'html-img',
			},
			{
				feature: 'Vertical mode',
				description: 'Social icons stacked vertically',
				support: fullSupport,
				fallback: 'N/A — supported everywhere',
				owlatHandled: false,
			},
			{
				feature: 'Show labels',
				description: 'Platform name text labels next to icons',
				support: fullSupport,
				fallback: 'Real text in a table cell next to the icon',
				owlatHandled: true,
			},
		],
		properties: [
			{
				property: 'mode',
				description: 'Layout mode (horizontal or vertical)',
				support: fullSupport,
				severity: 'info',
				recommendation: 'Safe to use everywhere',
				owlatHandled: false,
			},
			{
				property: 'showLabels',
				description: 'Show platform name text labels',
				support: fullSupport,
				severity: 'info',
				recommendation: 'Safe to use everywhere',
				owlatHandled: false,
			},
			{
				property: 'iconUrl',
				description: 'Custom icon URL for social links',
				support: fullSupport,
				severity: 'info',
				recommendation: 'Use PNG icons at 32x32px or larger for retina clarity',
				owlatHandled: false,
			},
		],
	},

	validate({ block, content, ctx }) {
		checkShape(
			content as unknown as Record<string, unknown>,
			[
				{
					field: 'links',
					check: isArray,
					code: 'SOCIAL_LINKS_TYPE',
					message: 'links must be an array',
				},
				{
					field: 'iconStyle',
					check: (v) => isOneOf(v, SOCIAL_ICON_STYLES),
					code: 'SOCIAL_ICON_STYLE_INVALID',
					message: 'iconStyle must be filled or outline',
				},
				{
					field: 'align',
					check: (v) => isOneOf(v, SOCIAL_ALIGNS),
					code: 'SOCIAL_ALIGN_INVALID',
					message: 'align must be left, center, or right',
				},
				{
					field: 'iconSize',
					check: isNumber,
					code: 'SOCIAL_ICON_SIZE_TYPE',
					message: 'iconSize must be a number',
				},
				{
					field: 'iconSpacing',
					check: isNumber,
					code: 'SOCIAL_ICON_SPACING_TYPE',
					message: 'iconSpacing must be a number',
				},
				{
					field: 'iconColor',
					check: isString,
					code: 'SOCIAL_ICON_COLOR_TYPE',
					message: 'iconColor must be a string',
				},
			],
			block.id,
			'social',
			ctx.issues
		);
	},
};
