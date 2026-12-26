/**
 * The marker around a design's words in the message body.
 *
 * While the composer's design is open, the blocks are what is sent, and the
 * written part of `bodyHtml` holds the same words inside one marked `<div>`
 * (`postboxDesignSync` writes it). Everything that reads the body keeps working
 * on what the message says: the checks before sending, the gap guard here and
 * on the server, the Coach, the draft list. The marker is how opening the
 * design again tells its own words from text written outside of it.
 *
 * A leaf without the email builder or renderer, because the composer reads it
 * with no design open.
 */

import type { EditorBlock, TextBlockContent } from '@owlat/email-builder';
import { divBlockEnd } from './postboxSelectedQuote';

const OPEN = '<div data-postbox-design="true">';
const CLOSE = '</div>';

const PLACEHOLDER_OPEN = '<p data-postbox-design-only="true">';
const PLACEHOLDERS = new RegExp(`${PLACEHOLDER_OPEN}.*?</p>`, 'gs');

/** A design's words as the written part of the body. */
export function markDesignText(html: string): string {
	return html ? `${OPEN}${html}${CLOSE}` : '';
}

/**
 * A paragraph that stands for a picture or a rule ("[Image: Logo]"). It says that
 * the design is not empty, and is no text of the message.
 */
export function markPlaceholder(paragraph: string): string {
	return paragraph.replace(/^<p>/, PLACEHOLDER_OPEN);
}

/** Whether the written part `fresh` came from a design. */
export function isDesignText(fresh: string): boolean {
	return fresh.startsWith(OPEN);
}

/** What was added to the written part after the design's own words. */
export function afterDesignText(fresh: string): string {
	const end = isDesignText(fresh) ? divBlockEnd(fresh, OPEN.length) : null;
	return end === null ? '' : fresh.slice(end);
}

/** The words of a marked written part, as plain writing holds them. */
export function unmarkDesignText(fresh: string): string {
	if (!isDesignText(fresh)) return fresh;
	const end = divBlockEnd(fresh, OPEN.length);
	const words =
		end === null ? fresh.slice(OPEN.length) : fresh.slice(OPEN.length, end - CLOSE.length);
	return `${words.replace(PLACEHOLDERS, '')}${afterDesignText(fresh)}`;
}

/** The content of a new text Block in the builder, without its text. */
export const TEXT_LOOK = {
	blockType: 'paragraph',
	fontSize: 16,
	textColor: '#374151',
	lineHeight: 1.5,
	paddingTop: 16,
	paddingRight: 24,
	paddingBottom: 16,
	paddingLeft: 24,
	paddingLinked: false,
	marginTop: 0,
	marginRight: 0,
	marginBottom: 0,
	marginLeft: 0,
} satisfies Omit<TextBlockContent, 'html'>;

/** Whether plain writing can hold all of a design: nothing but text in its default look. */
export function isPlainDesign(blocks: readonly EditorBlock[]): boolean {
	const plain: Record<string, unknown> = TEXT_LOOK;
	return blocks.every(
		(block) =>
			block.type === 'text' &&
			Object.entries(block.content).every(
				([name, value]) =>
					name === 'html' || name === 'blockType' || value === undefined || value === plain[name]
			)
	);
}
