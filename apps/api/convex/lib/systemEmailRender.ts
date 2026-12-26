/**
 * Renders the sections of a system mail (`systemEmails.ts`) into its HTML and
 * its text part.
 *
 * Only the Node action that sends system mail imports this: the renderer is too
 * large for the default-runtime modules that compose the mails, BetterAuth's
 * hooks among them.
 */

import type { ContainerItem, EditorBlock, EmailTheme, TextBlockContent } from '@owlat/shared';
import { escapeHtml, htmlToPlainText } from '@owlat/shared/html';
import { languageDirection } from '@owlat/shared/languageDirection';
import { buildRenderOptions, renderEmailHtml, renderPlainText } from '@owlat/email-renderer';
import { logError } from './runtimeLog';
import { ACCENT_COLOR, type SystemEmailContent, type SystemEmailSection } from './systemEmails';

const PAGE = '#12110e';
const CARD = '#1a1816';
const CARD_BORDER = '#252220';
const HEADING = '#f5f2ef';
const BODY = '#a09890';
/** Small print, at 4.5:1 or more on the card and the page. */
const NOTE = '#8f867c';
const WARNING = '#c46b5a';
const WARNING_BACKGROUND = '#1e1514';

/**
 * Owlat's own look, dark in both colour schemes. It is not the organization's
 * brand theme: loading that takes a database read, and a mail someone signs in
 * with must not wait on one.
 */
const SYSTEM_THEME: EmailTheme = {
	backgroundColor: PAGE,
	bodyTextColor: BODY,
	linkColor: ACCENT_COLOR,
	fontFamily:
		"-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
	darkModeBackgroundColor: PAGE,
	darkModeTextColor: HEADING,
	darkModeLinkColor: ACCENT_COLOR,
};

/** The 500px card and its gutters. */
const GUTTER = 20;
const WIDTH = 500 + 2 * GUTTER;

const NO_PADDING = { paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0 };
const NO_MARGIN = { marginTop: 0, marginRight: 0, marginBottom: 0, marginLeft: 0 };

function text(
	id: string,
	html: string,
	content: Partial<TextBlockContent> & { gap: number }
): ContainerItem {
	const { gap, ...style } = content;
	return {
		id,
		type: 'text',
		content: {
			html,
			blockType: 'paragraph',
			fontSize: 16,
			lineHeight: 1.6,
			textColor: BODY,
			...NO_PADDING,
			paddingBottom: gap,
			...style,
		},
	};
}

/** The tag is written out, so that a screen reader finds a heading inside the card too. */
function heading(id: string, value: string, fontSize: number, color: string): ContainerItem {
	return text(id, `<h1 style="margin:0;font-size:${fontSize}px">${escapeHtml(value)}</h1>`, {
		blockType: 'h1',
		fontSize,
		fontWeight: 600,
		lineHeight: 1.3,
		textColor: color,
		gap: 8,
	});
}

function sectionItems(section: SystemEmailSection, id: string): ContainerItem[] {
	switch (section.kind) {
		case 'heading':
			return [heading(id, section.text, 24, HEADING)];
		case 'subheading':
			return [text(id, escapeHtml(section.text), { fontSize: 14, gap: 32 })];
		case 'text':
			return [text(id, section.html, { gap: 16 })];
		case 'warning':
			return [
				{
					id,
					type: 'container',
					content: {
						items: [
							heading(`${id}-heading`, section.heading, 20, WARNING),
							text(`${id}-text`, section.html, { fontSize: 14, textColor: WARNING, gap: 0 }),
						],
						maxWidth: 100,
						paddingTop: 16,
						paddingRight: 16,
						paddingBottom: 16,
						paddingLeft: 16,
						paddingLinked: false,
						...NO_MARGIN,
						marginBottom: 24,
						backgroundColor: WARNING_BACKGROUND,
						borderWidth: 1,
						borderStyle: 'solid',
						borderColor: WARNING,
						borderRadius: 12,
					},
				},
			];
		case 'list':
			// The list block only goes at the top level, outside the card.
			return [
				text(
					id,
					`<ul style="margin:0;padding-left:24px">${section.items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`,
					{ fontSize: 14, lineHeight: 1.8, gap: 24 }
				),
			];
		case 'action': {
			const url = escapeHtml(section.url);
			return [
				{
					id,
					type: 'button',
					content: {
						text: section.label,
						url: section.url,
						backgroundColor: ACCENT_COLOR,
						textColor: '#ffffff',
						align: 'center',
						borderRadius: 10,
						fontSize: 16,
						fontWeight: 600,
						...NO_PADDING,
						paddingX: 32,
						paddingY: 14,
						paddingTop: 16,
						paddingBottom: 32,
					},
				},
				text(`${id}-hint`, escapeHtml(section.hint), { fontSize: 13, textColor: NOTE, gap: 8 }),
				text(`${id}-link`, `<a href="${url}" style="word-break:break-all">${url}</a>`, {
					fontSize: 13,
					gap: 32,
				}),
			];
		}
		case 'detail':
			return [
				text(
					id,
					`<span style="font-size:12px;color:${NOTE};text-transform:uppercase;letter-spacing:0.04em">${escapeHtml(section.label)}</span><br>${section.html}`,
					{ fontSize: 15, textColor: HEADING, gap: 16 }
				),
			];
		case 'divider':
			return [
				{
					id,
					type: 'divider',
					content: {
						color: CARD_BORDER,
						thickness: 1,
						width: 100,
						style: 'solid',
						...NO_PADDING,
						paddingBottom: 24,
					},
				},
			];
		case 'note':
			return [text(id, section.html, { fontSize: 13, textColor: NOTE, gap: 8 })];
	}
}

function footerBlock(footer: string): EditorBlock {
	return {
		id: 'footer',
		type: 'text',
		content: {
			html: escapeHtml(footer),
			blockType: 'paragraph',
			fontSize: 12,
			textColor: NOTE,
			darkTextColor: NOTE,
			textAlign: 'center',
			paddingTop: 0,
			paddingRight: GUTTER,
			paddingBottom: 40,
			paddingLeft: GUTTER,
		},
	};
}

function htmlPartBlocks({ sections, footer }: SystemEmailContent): EditorBlock[] {
	const card: EditorBlock = {
		id: 'card',
		type: 'container',
		content: {
			items: sections.flatMap((section, index) => sectionItems(section, `section-${index}`)),
			maxWidth: 100,
			paddingTop: 40,
			paddingRight: 40,
			paddingBottom: 32,
			paddingLeft: 40,
			paddingLinked: false,
			marginTop: 40,
			marginRight: GUTTER,
			marginBottom: 24,
			marginLeft: GUTTER,
			backgroundColor: CARD,
			borderWidth: 1,
			borderStyle: 'solid',
			borderColor: CARD_BORDER,
			borderRadius: 16,
		},
	};
	return footer ? [card, footerBlock(footer)] : [card];
}

/** A link whose label is its own URL, and any other. */
const BARE_LINK = /<a href="([^"]*)"[^>]*>\1<\/a>/g;
const LABELLED_LINK = /<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g;

/**
 * The blocks the text part is written from: the card's items on the top level,
 * where the renderer puts a blank line between them, and a real list block.
 *
 * Written-out links lose their tag. The renderer writes a link as `label (url)`
 * unless the two are equal, and compares them before it decodes the URL, so one
 * with an `&` in it would appear twice.
 */
function textPartBlocks({ sections, footer }: SystemEmailContent): EditorBlock[] {
	const blocks = sections.flatMap((section, index): EditorBlock[] => {
		const id = `section-${index}`;
		if (section.kind === 'list') {
			return [{ id, type: 'list', content: { items: section.items, listType: 'bullet' } }];
		}
		return sectionItems(section, id).map((item) => {
			const content = item.content;
			return {
				...item,
				content:
					'html' in content ? { ...content, html: content.html.replace(BARE_LINK, '$1') } : content,
			} as EditorBlock;
		});
	});
	return footer ? [...blocks, footerBlock(footer)] : blocks;
}

/**
 * The mail without the renderer: unstyled, with every sentence and link. A
 * person locked out of their account needs the link more than the layout.
 */
function plainSystemEmail(content: SystemEmailContent): { html: string; text: string } {
	const body = content.sections.map((section): string => {
		switch (section.kind) {
			case 'heading':
				return `<h1>${escapeHtml(section.text)}</h1>`;
			case 'subheading':
				return `<p>${escapeHtml(section.text)}</p>`;
			case 'warning':
				return `<h1>${escapeHtml(section.heading)}</h1><p>${section.html}</p>`;
			case 'list':
				return `<ul>${section.items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
			case 'action': {
				const url = escapeHtml(section.url);
				return `<p>${escapeHtml(section.label)}:<br><a href="${url}">${url}</a></p>`;
			}
			case 'detail':
				return `<p>${escapeHtml(section.label)}<br>${section.html}</p>`;
			case 'divider':
				return '<hr>';
			case 'text':
			case 'note':
				return `<p>${section.html}</p>`;
		}
	});
	if (content.footer) body.push(`<p>${escapeHtml(content.footer)}</p>`);
	const direction = languageDirection(content.lang);
	return {
		html: `<!DOCTYPE html><html lang="${content.lang}" dir="${direction}"><head><meta charset="UTF-8"><title>${escapeHtml(content.title)}</title></head><body>${body.join('')}</body></html>`,
		text: htmlToPlainText(
			body.join('\n\n').replace(BARE_LINK, '$1').replace(LABELLED_LINK, '$2 ($1)'),
			{
				preserveBreaks: true,
			}
		).replace(/\n{3,}/g, '\n\n'),
	};
}

/**
 * The HTML and text part of a system mail. Never throws: a mail someone signs
 * in with goes out plain when the renderer fails on it.
 */
export function renderSystemEmail(content: SystemEmailContent): { html: string; text: string } {
	try {
		const html = renderEmailHtml(
			htmlPartBlocks(content),
			buildRenderOptions(
				{
					variableType: 'personalization',
					language: content.lang,
					previewText: undefined,
					isLightOnly: undefined,
				},
				// No image in these mails needs the web app's origin.
				{ theme: SYSTEM_THEME, assetBaseUrl: undefined },
				{ title: content.title, baseWidth: WIDTH }
			)
		);
		return { html, text: renderPlainText(textPartBlocks(content)) };
	} catch (error) {
		logError('[System mail] rendering failed, sending the plain version', error);
		return plainSystemEmail(content);
	}
}
