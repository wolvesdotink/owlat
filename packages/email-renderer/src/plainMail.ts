import type { CommonBlockProperties, EditorBlock, TextBlockContent } from '@owlat/shared';
import { getLanguageAttribute } from './boilerplate';
import { writeEmailColors } from './helpers/emailColors';
import { outlookFontRules } from './helpers/outlookFonts';
import { createContext } from './renderer';
import { escapeCss } from './sanitize';
import type { RenderOptions } from './types';

/** The block types a plain mail is made of. Any other one makes the mail a design. */
const PLAIN_MAIL_BLOCK_TYPES: ReadonlySet<string> = new Set(['text']);

/**
 * Settings that need more than the block's own markup: a rule in the design
 * document's head, or `renderEmailHtml` resolving them.
 */
const DESIGN_ONLY_SETTINGS = [
	'mobileFontSize',
	'hideOnMobile',
	'hideOnDesktop',
	'darkBackgroundColor',
	'darkTextColor',
	'condition',
	'repeat',
] as const satisfies readonly (keyof CommonBlockProperties | keyof TextBlockContent)[];

/**
 * Whether a mail built from these blocks is plain: written text that goes out
 * like mail from any mail program, instead of in the centred newsletter column.
 */
export const isPlainMail = (blocks: readonly EditorBlock[]): boolean =>
	blocks.every((block) => {
		const settings = block.content as CommonBlockProperties & Partial<TextBlockContent>;
		return (
			PLAIN_MAIL_BLOCK_TYPES.has(block.type) && !DESIGN_ONLY_SETTINGS.some((name) => settings[name])
		);
	});

/**
 * The preview's stand-in for a client that adapts a plain mail to dark mode:
 * lightness inverted, hues and pictures kept. `#ededed` inverts to `#121212`.
 */
const INVERTED = 'filter:invert(1) hue-rotate(180deg)';
const DARK_PREVIEW_STYLES = `<style>html{background-color:#ededed;${INVERTED}}img{${INVERTED}}</style>`;

/**
 * The document around a plain mail: full width, a font, and no head CSS
 * except what gives Outlook on Windows a substitute for a web font.
 *
 * It declares no dark mode support. A client in dark mode then adapts the mail
 * itself or shows it light; declaring it would leave dark text a person pasted
 * or quoted on a dark page. `darkMode` is for previews only.
 *
 * The direction sits on the content, because a webmail drops the root element,
 * and comes from the text itself, because the language is rarely known.
 */
export const renderPlainMail = (content: string, options: RenderOptions): string => {
	const ctx = createContext(options);
	const dark = ctx.darkMode ? DARK_PREVIEW_STYLES : '';
	const font = escapeCss(ctx.theme.fontFamily);
	const body = `<div dir="auto" style="font-family:${font};font-size:16px;line-height:1.5">${writeEmailColors(content)}</div>`;
	return `<!DOCTYPE html><html${getLanguageAttribute(ctx)}><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">${outlookFontRules(body)}${dark}</head><body>${body}</body></html>`;
};
