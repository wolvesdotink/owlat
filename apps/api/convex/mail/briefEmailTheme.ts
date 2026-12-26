/**
 * The look of the daily brief: the workspace's email theme, with text and link
 * colours that read on its background.
 *
 * An admin sees a campaign before it goes out and can fix a colour that does not
 * read. Nobody sees the brief before it arrives, so it checks. Until a brand kit
 * is saved, the theme can also have a dark background and no text colour at all.
 *
 * Only light mode needs this: in dark mode the renderer replaces the background,
 * the text and the links with its own colours, unless the workspace sends light
 * mail only.
 *
 * Isolate-safe; not a Convex function.
 */

import type { EmailTheme } from '@owlat/shared';
import { DEFAULT_BRAND_KIT_DESIGN } from '@owlat/shared/brandKit';
import { composite, contrastRatio, parseCssColor, WHITE } from '@owlat/shared/cssColor';

/** WCAG AA for text of any size. */
const MIN_CONTRAST = 4.5;

export type BriefEmailTheme = EmailTheme & { bodyTextColor: string; linkColor: string };

export function briefEmailTheme(theme: EmailTheme | undefined): BriefEmailTheme {
	const { textColor, linkColor, backgroundColor } = DEFAULT_BRAND_KIT_DESIGN;
	const page = composite(parseCssColor(theme?.backgroundColor ?? backgroundColor) ?? WHITE, WHITE);
	const contrast = (color: string | undefined): number => {
		const ink = color ? parseCssColor(color) : null;
		return ink ? contrastRatio(composite(ink, page), page) : 0;
	};
	const readable = (...colors: Array<string | undefined>) =>
		colors.find((color) => contrast(color) >= MIN_CONTRAST);

	// One of black and white reads on every background.
	const text = readable(theme?.bodyTextColor, textColor, '#000000') ?? '#ffffff';
	return {
		...theme,
		bodyTextColor: text,
		// Links are underlined, so they are still links in the colour of the text.
		linkColor: readable(theme?.linkColor, linkColor) ?? text,
	};
}
