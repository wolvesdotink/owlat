/**
 * Block module: text.
 *
 * Rich-text content. A heading is a semantic `<h1>`/`<h2>`/`<h3>` at every
 * placement. A paragraph is a `<div>` at root placement, and fused inline
 * styles on the item's `<td>` at column/container placement. Link transforms
 * apply to every `<a href>` in the html field.
 */

import { fullSupport, type EmailTheme, type TextBlockContent } from '@owlat/shared';
import { POSTAL_ADDRESS_BLOCK_ATTRIBUTE } from '@owlat/shared/brandKitBlocks';
import type { BlockModule, Placement } from '../_module';
import { transformHtmlLinks } from '../../helpers/linkTransform';
import { stripHtml, extractLinks, underlineHeading } from '../../helpers/text';
import { escapeCss, sanitizeRawHtml } from '../../sanitize';
import { checkShape, isString, isNumber, isOneOf } from '../../helpers/validation';
import { px } from '../../helpers/padding';
import { wrapNestedItem } from '../../helpers/table';
import { mobileRules, roundedCorners } from '../../helpers/clientSupport';

const LOGICAL_ALIGNMENT = 'Only values Owlat does not write are missing, such as start and end';

const DEFAULT_FONT_SIZE = 16;
const DEFAULT_LINE_HEIGHT = 1.5;

const TEXT_BLOCK_TYPES = ['paragraph', 'h1', 'h2', 'h3'] as const;
const VAGUE_LINK_PATTERNS: ReadonlySet<string> = new Set([
	'click here',
	'here',
	'read more',
	'link',
	'learn more',
	'more',
	'details',
	'find out',
	'find out more',
	'go',
	'continue',
	'see more',
	'view',
	'this',
	'more info',
]);

/** Build the inline style list shared by both placements. */
const baseStyles = (
	content: TextBlockContent,
	includeMsoRule: boolean,
	alignAllValues: boolean
): string[] => {
	const lineHeight = px(content.lineHeight, DEFAULT_LINE_HEIGHT);
	const styles: string[] = [
		`font-size:${px(content.fontSize, DEFAULT_FONT_SIZE)}px`,
		`color:${escapeCss(content.textColor)}`,
		`line-height:${lineHeight}`,
	];
	if (includeMsoRule) styles.push('mso-line-height-rule:exactly');
	// At root placement, `text-align:left` is omitted (the default of a left-to-right document).
	// At column placement, and in a right-to-left document, every textAlign is emitted
	// (Outlook needs explicit alignment in column cells).
	if (
		alignAllValues ? !!content.textAlign : !!(content.textAlign && content.textAlign !== 'left')
	) {
		styles.push(`text-align:${escapeCss(content.textAlign)}`);
	}
	if (content.fontFamily) styles.push(`font-family:${escapeCss(content.fontFamily)}`);
	const fontWeight = px(content.fontWeight, 0);
	if (fontWeight) styles.push(`font-weight:${fontWeight}`);
	const letterSpacing = px(content.letterSpacing, 0);
	if (letterSpacing) styles.push(`letter-spacing:${letterSpacing}px`);
	if (content.textTransform && content.textTransform !== 'none')
		styles.push(`text-transform:${escapeCss(content.textTransform)}`);
	if (content.textDecoration && content.textDecoration !== 'none')
		styles.push(`text-decoration:${escapeCss(content.textDecoration)}`);
	return styles;
};

/** The marker the send-time footer reads to skip its own copy of the address. */
const postalAddressAttribute = (content: TextBlockContent): string =>
	content.postalAddress === true ? ` ${POSTAL_ADDRESS_BLOCK_ATTRIBUTE}` : '';

/**
 * The class and rule of a mobile font size, or `null` without one. A class,
 * because Gmail removes rules with an attribute selector. It is named after
 * the size, so blocks of one size share a rule and the head CSS stays small.
 */
const mobileSize = (content: TextBlockContent): { className: string; rule: string } | null => {
	const size = px(content.mobileFontSize, 0);
	if (size <= 0) return null;
	const className = `owlat-fs-${String(size).replace(/[^0-9a-z]/gi, '_')}`;
	return { className, rule: `.${className}{font-size:${size}px!important}` };
};

/** Attributes of the element that carries the text's font size. */
const textAttributes = (content: TextBlockContent): string => {
	const mobile = mobileSize(content);
	return `${postalAddressAttribute(content)}${mobile ? ` class="${mobile.className}"` : ''}`;
};

/**
 * The theme's font for headings, or `undefined` when headings inherit the body
 * font, which the section around them names.
 */
const headingFont = (theme: EmailTheme): string | undefined =>
	theme.headingFontFamily !== theme.fontFamily ? theme.headingFontFamily : undefined;

/** The font of the heading tags inside a text block's `html`, unless they inherit the block's. */
export const innerHeadingFont = (
	content: Pick<TextBlockContent, 'fontFamily'>,
	theme: EmailTheme
): string | undefined => (content.fontFamily ? undefined : headingFont(theme));

/** `tag` with `style` in front of its own styles, so what the author set wins. */
const withDefaultStyle = (tag: string, style: string): string =>
	/ style="/.test(tag)
		? tag.replace(' style="', () => ` style="${style};`)
		: `${tag.slice(0, -1)} style="${style}">`;

/** Writes `font` on every heading tag of sanitized `html`. */
const withHeadingFont = (html: string, font: string | undefined): string =>
	font
		? html.replace(/<h[1-6]\b(?:[^>"]|"[^"]*")*>/gi, (tag) =>
				withDefaultStyle(tag, `font-family:${escapeCss(font)}`)
			)
		: html;

/**
 * Writes the margins browsers give paragraphs and lists on those tags of
 * sanitized `html`, for clients with a stylesheet of their own. The canvas
 * editor shows the text with the browser's margins, so the values must stay
 * those. In `em`, they follow a phone font size.
 *
 * A list names no left or right margin: Outlook on Windows draws the bullets in
 * that margin, and cuts them off at 0.
 */
const withTextMargins = (html: string): string => {
	let listDepth = 0;
	return html.replace(
		/<(\/?)(p|ul|ol)\b(?:[^>"]|"[^"]*")*>/gi,
		(tag, slash: string, name: string) => {
			const isList = name.toLowerCase() !== 'p';
			if (slash) {
				if (isList) listDepth--;
				return tag;
			}
			const isNested = isList && listDepth++ > 0;
			if (/ style="(?:[^"]*;)?\s*margin\s*:/i.test(tag)) return tag;
			const margin = isNested ? '0' : '1em';
			return withDefaultStyle(
				tag,
				isList ? `margin-top:${margin};margin-bottom:${margin}` : `margin:${margin} 0`
			);
		}
	);
};

const isHeading = (
	content: TextBlockContent
): content is TextBlockContent & { blockType: 'h1' | 'h2' | 'h3' } =>
	content.blockType === 'h1' || content.blockType === 'h2' || content.blockType === 'h3';

/** The text in an element of its own. */
const renderElement = (content: TextBlockContent, alignAllValues: boolean): string => {
	const styles = baseStyles(content, true, alignAllValues);
	const tag = isHeading(content) ? content.blockType : 'div';
	if (tag !== 'div') styles.push('margin:0', 'padding:0');
	return `<${tag}${textAttributes(content)} style="${styles.join(';')}">${content.html}</${tag}>`;
};

const renderInColumn = (content: TextBlockContent): string => {
	// A heading tag in the text would end the one around it, and with it the
	// block's styles. Such a text has its own headings, so the cell carries the
	// styles, and the bold the tag would bring.
	if (isHeading(content) && !/<h[1-6]\b/i.test(content.html)) {
		return wrapNestedItem(content, renderElement(content, true));
	}
	const styles = baseStyles(content, false, true);
	if (isHeading(content) && !px(content.fontWeight, 0)) styles.push('font-weight:bold');
	return wrapNestedItem(content, content.html, {
		cellStyle: styles.join(';'),
		cellAttrs: textAttributes(content),
	});
};

export const textModule: BlockModule<'text'> = {
	type: 'text',
	placements: ['root', 'column', 'container'] as readonly Placement[],

	applyTheme(content, theme) {
		// Headings draw from `theme.headingDefaults[h1|h2|h3]` and
		// `theme.headingFontFamily`. Paragraphs draw from `theme.bodyFontSize`
		// and `theme.bodyTextColor`. Block-level fields always win — we never
		// overwrite an explicit value.
		if (isHeading(content)) {
			const d = theme.headingDefaults?.[content.blockType] ?? {};
			return {
				...content,
				fontSize: content.fontSize ?? d.fontSize ?? content.fontSize,
				fontWeight: content.fontWeight ?? d.fontWeight,
				textColor: content.textColor || d.textColor || content.textColor,
				lineHeight: content.lineHeight ?? d.lineHeight,
				letterSpacing: content.letterSpacing ?? d.letterSpacing,
				fontFamily: content.fontFamily || headingFont(theme) || content.fontFamily,
			};
		}
		if (content.blockType === 'paragraph') {
			return {
				...content,
				fontSize: content.fontSize ?? theme.bodyFontSize ?? content.fontSize,
				textColor: content.textColor || theme.bodyTextColor || content.textColor,
			};
		}
		return content;
	},

	responsiveCss({ content, ctx }) {
		const rule = mobileSize(content)?.rule;
		return rule && !ctx.responsiveRules.includes(rule) ? [rule] : [];
	},

	html({ block, content, ctx, placement }) {
		// Rich-text `html` is author-supplied (contenteditable output or direct
		// SDK/API writes) and is emitted verbatim into outbound email HTML and
		// the in-app non-sandboxed editor canvas. Run it through the same
		// allowlist sanitiser as the rawHtml block so event-handler attributes
		// (onerror=…) and <script>/<iframe> are stripped at the render boundary.
		const sanitizedHtml = sanitizeRawHtml(content.html || '');
		// Custom CSS that sets margins keeps the say, which an inline style would take.
		const html = /\bmargin/i.test(ctx.customCss) ? sanitizedHtml : withTextMargins(sanitizedHtml);
		const sanitized = {
			...content,
			html: withHeadingFont(html, innerHeadingFont(content, ctx.theme)),
		};
		const transformed = ctx.linkTransform
			? { ...sanitized, html: transformHtmlLinks(sanitized.html, 'text', block.id, ctx) }
			: sanitized;
		return placement === 'root'
			? renderElement(transformed, ctx.direction === 'rtl')
			: renderInColumn(transformed);
	},

	plaintext({ content }) {
		// Same missing-html guard as html(): blocks written via SDK/API may omit it.
		const withLinks = extractLinks(content.html || '');
		const text = stripHtml(withLinks);
		// Headings keep their rank in the text part via a setext-style rule so a
		// text-only reader still sees the document's section structure.
		return underlineHeading(text, content.blockType ?? 'paragraph');
	},

	createDefault() {
		return {
			html: 'Enter your text here...',
			blockType: 'paragraph',
			fontSize: 16,
			textColor: '#374151',
			lineHeight: 1.5,
		};
	},

	compatibility: {
		features: [
			{
				feature: 'Web fonts',
				description: 'Custom web fonts loaded from a <link>',
				support: {
					...fullSupport,
					gmail: 'none',
					gmailApp: 'none',
					outlookDesktop: 'none',
					outlook365: 'none',
					outlookNew: 'none',
					outlookMac: 'none',
					yahooMail: 'none',
					samsungMail: 'none',
					thunderbird: 'none',
					protonMail: 'none',
				},
				canIEmailSlug: 'html-link',
				canIEmailDifferences: { outlookDesktop: 'Word follows the link but loads no font from it' },
				fallback:
					'Clients other than Apple Mail show the next font of the stack (Arial, sans-serif, etc.)',
				owlatHandled: false,
			},
			{
				feature: 'letter-spacing',
				description: 'CSS letter-spacing property',
				support: { ...fullSupport, outlookDesktop: 'partial' },
				fallback: 'May render slightly differently in Outlook',
				owlatHandled: false,
				canIEmailSlug: 'css-letter-spacing',
			},
			{
				feature: 'line-height',
				description: 'CSS line-height property',
				support: { ...fullSupport, outlookDesktop: 'buggy' },
				fallback: 'Outlook may add extra spacing',
				owlatHandled: false,
				canIEmailSlug: 'css-line-height',
			},
			{
				feature: 'text-align: justify',
				description: 'Justified text alignment',
				support: fullSupport,
				canIEmailSlug: 'css-text-align',
				canIEmailDifferences: {
					gmailApp: LOGICAL_ALIGNMENT,
					outlookDesktop: LOGICAL_ALIGNMENT,
					yahooMail: LOGICAL_ALIGNMENT,
					samsungMail: LOGICAL_ALIGNMENT,
				},
				fallback: 'N/A — supported everywhere',
				owlatHandled: false,
			},
			{
				feature: 'mobileFontSize',
				description: 'Responsive font size on mobile via media query',
				...mobileRules,
				fallback:
					'Outlook on Windows, Thunderbird and the Gmail app with a non-Google account show the desktop size',
				owlatHandled: true,
			},
		],
		properties: [
			{
				property: 'fontFamily',
				description: 'Web font family (non-system)',
				support: {
					...fullSupport,
					gmail: 'none',
					gmailApp: 'none',
					outlookDesktop: 'none',
					outlook365: 'none',
					outlookNew: 'none',
					outlookMac: 'none',
					yahooMail: 'none',
					samsungMail: 'none',
					thunderbird: 'none',
					protonMail: 'none',
				},
				severity: 'warning',
				recommendation: 'Always include a fallback font stack (e.g., "Roboto, Arial, sans-serif")',
				owlatHandled: false,
			},
			{
				property: 'letterSpacing',
				description: 'CSS letter-spacing property',
				support: { ...fullSupport, outlookDesktop: 'partial' },
				severity: 'info',
				recommendation: 'May render differently in Outlook — test critical headings',
				owlatHandled: false,
			},
			{
				property: 'lineHeight',
				description: 'CSS line-height property',
				support: { ...fullSupport, outlookDesktop: 'buggy' },
				severity: 'warning',
				recommendation:
					'Outlook may add extra spacing. Use unitless values (e.g., 1.5) for best results.',
				owlatHandled: false,
			},
			{
				property: 'textTransform',
				description: 'CSS text-transform property',
				support: fullSupport,
				severity: 'info',
				recommendation: 'Safe to use everywhere',
				owlatHandled: false,
			},
			{
				property: 'textDecoration',
				description: 'CSS text-decoration property',
				support: fullSupport,
				severity: 'info',
				recommendation: 'Safe to use everywhere',
				owlatHandled: false,
			},
			{
				property: 'mobileFontSize',
				description: 'Responsive font size on mobile via media query',
				support: mobileRules.support,
				severity: 'info',
				recommendation:
					'Works on phones in Apple Mail, Gmail and most modern clients. Outlook on Windows, Thunderbird and the Gmail app with a non-Google account show the desktop size.',
				owlatHandled: true,
			},
			{
				property: 'borderRadius',
				description: 'Border radius on text block wrapper',
				support: roundedCorners.support,
				severity: 'info',
				recommendation: 'Square corners in Outlook on Windows — acceptable for most designs',
				owlatHandled: false,
			},
		],
	},

	validate({ block, content, ctx }) {
		ctx.state.hasTextBlock = true;

		// Shape
		checkShape(
			content as unknown as Record<string, unknown>,
			[
				{
					field: 'html',
					check: isString,
					code: 'TEXT_HTML_TYPE',
					message: 'html must be a string',
				},
				{
					field: 'blockType',
					check: (v) => isOneOf(v, TEXT_BLOCK_TYPES),
					code: 'TEXT_BLOCKTYPE_INVALID',
					message: 'blockType must be paragraph, h1, h2, or h3',
				},
				{
					field: 'fontSize',
					check: isNumber,
					code: 'TEXT_FONTSIZE_TYPE',
					message: 'fontSize must be a number',
				},
				{
					field: 'textColor',
					check: isString,
					code: 'TEXT_TEXTCOLOR_TYPE',
					message: 'textColor must be a string',
				},
			],
			block.id,
			'text',
			ctx.issues
		);

		// Semantic
		if (!content.html || content.html.trim() === '') {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'text',
				severity: 'warning',
				code: 'TEXT_EMPTY',
				message: 'Text block has empty content',
			});
		}
		if (content.fontSize && content.fontSize < 12) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'text',
				severity: 'warning',
				code: 'TEXT_SMALL_FONT',
				message: `Font size ${content.fontSize}px is hard to read on a phone — use 12px or more`,
			});
		}

		// Accessibility (audit mode)
		if (ctx.options?.accessibilityAudit && content.blockType !== 'paragraph') {
			const level = parseInt(content.blockType.replace('h', ''), 10);
			ctx.state.headingLevels.push(level);
		}
		if (ctx.options?.accessibilityAudit && content.html) {
			const linkMatches = content.html.match(/<a[^>]*>([^<]*)<\/a>/gi);
			if (linkMatches) {
				for (const link of linkMatches) {
					const textMatch = link.match(/>([^<]*)</);
					const text = textMatch?.[1]?.trim().toLowerCase() || '';
					if (VAGUE_LINK_PATTERNS.has(text)) {
						ctx.issues.push({
							blockId: block.id,
							blockType: 'text',
							severity: 'warning',
							code: 'A11Y_VAGUE_LINK_TEXT',
							message: `Link text "${text}" is vague — use descriptive link text for screen readers`,
						});
					}
				}
			}
		}

		// Outlook
		if (content.lineHeight && content.lineHeight > 3) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'text',
				severity: 'warning',
				code: 'OUTLOOK_LINE_HEIGHT_LARGE',
				message: `Line height ${content.lineHeight} is unusually large — Outlook may add excessive extra spacing. Use unitless values like 1.5.`,
			});
		}
		// Word shows every weight below 600 as normal and the others as bold.
		if (content.fontWeight && ![400, 600, 700].includes(content.fontWeight)) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'text',
				severity: 'info',
				code: 'OUTLOOK_TEXT_FONT_WEIGHT',
				message: `Outlook on Windows shows font weight ${content.fontWeight} as ${content.fontWeight < 600 ? 'normal' : 'bold'}, because it knows only those two`,
			});
		}
	},
};

/** The weight and underline a text block gives all of its text. */
export const blockEmphasis = (
	content: TextBlockContent,
	theme: EmailTheme
): { fontWeight: string; textDecoration: string } => {
	const themed = textModule.applyTheme?.(content, theme) ?? content;
	const fontWeight = px(themed.fontWeight, 0);
	return {
		fontWeight: fontWeight ? String(fontWeight) : isHeading(themed) ? 'bold' : 'normal',
		textDecoration: themed.textDecoration ?? 'none',
	};
};
