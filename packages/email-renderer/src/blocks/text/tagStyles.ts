/** Styles a text block writes on the tags inside its sanitized `html`. */

import { escapeCss } from '../../sanitize';

/** `tag` with `style` in front of its own styles, so what the author set wins. */
const withDefaultStyle = (tag: string, style: string): string =>
	/ style="/.test(tag)
		? tag.replace(' style="', () => ` style="${style};`)
		: `${tag.slice(0, -1)} style="${style}">`;

/** Writes `font` on every heading tag of sanitized `html`. */
export const withHeadingFont = (html: string, font: string | undefined): string =>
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
export const withTextMargins = (html: string): string => {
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
