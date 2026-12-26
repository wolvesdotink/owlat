/** The element around the text of a heading block. */

import { styleAttr } from '../../helpers/inline-styles';

const BLOCK_TAG =
	'<(?:h[1-6]|p|div|section|article|header|footer|center|ul|ol|li|blockquote|pre|figure|figcaption|hr|table)\\b';
const HAS_BLOCK = new RegExp(BLOCK_TAG, 'i');
/** One paragraph or heading around the whole text, with no attribute but its style. */
const ONE_ELEMENT = new RegExp(
	`^<(p|h[1-6])(?: style="([^"]*)")?>((?:(?!${BLOCK_TAG})[\\s\\S])*)</\\1>$`,
	'i'
);
const RELATIVE_SIZE = /font-size\s*:[^;]*(?:em|%)/i;

/** The styles of a heading, without its element. */
export const boldByDefault = (styles: readonly string[]): string[] =>
	styles.some((style) => style.startsWith('font-weight:'))
		? [...styles]
		: [...styles, 'font-weight:bold'];

/**
 * Sanitized `html` as a heading. A heading may hold no other block: a parser
 * ends it at the next heading tag, and with it the block's styles, and mail
 * clients differ on paragraphs and lists in one. A single paragraph or heading
 * becomes the heading itself, which looks the same. Other blocks stand in a
 * `div` that screen readers announce as a heading, unless they bring their own.
 */
export const renderHeading = (
	tag: 'h1' | 'h2' | 'h3',
	attributes: string,
	styles: readonly string[],
	html: string
): string => {
	const reset = [...styles, 'margin:0', 'padding:0'];
	if (!HAS_BLOCK.test(html)) return `<${tag}${attributes}${styleAttr(reset)}>${html}</${tag}>`;
	const [, , ownStyle = '', inner] = ONE_ELEMENT.exec(html.trim()) ?? [];
	// On the heading itself, a relative size would count from the text around it.
	if (inner !== undefined && !RELATIVE_SIZE.test(ownStyle)) {
		return `<${tag}${attributes}${styleAttr([...reset, ownStyle])}>${inner}</${tag}>`;
	}
	const role = /<h[1-6]\b/i.test(html) ? '' : ` role="heading" aria-level="${tag[1]}"`;
	return `<div${attributes}${role}${styleAttr(boldByDefault(reset))}>${html}</div>`;
};
