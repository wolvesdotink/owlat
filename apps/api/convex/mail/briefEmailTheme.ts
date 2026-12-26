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
import {
	composite,
	contrastRatio,
	parseCssColor,
	systemColorHex,
	toCss,
	WHITE,
	type Rgba,
} from '@owlat/shared/cssColor';

/** WCAG AA for text of any size. */
const MIN_CONTRAST = 4.5;

/** The colours are solid `#rrggbb`, so a mail app paints the ones that were checked. */
export type BriefEmailTheme = EmailTheme & {
	backgroundColor: string;
	bodyTextColor: string;
	linkColor: string;
};

/** A stored colour painted over `under`, or `null` for one that mail apps read differently. */
const solid = (value: string | undefined, under: Rgba): Rgba | null => {
	const color = value && !systemColorHex(value) ? parseCssColor(value) : null;
	return color && composite(color, under);
};

export function briefEmailTheme(theme: EmailTheme | undefined): BriefEmailTheme {
	const { textColor, linkColor } = DEFAULT_BRAND_KIT_DESIGN;
	const page = solid(theme?.backgroundColor, WHITE) ?? WHITE;
	const readable = (...values: Array<string | undefined>): string | undefined => {
		for (const value of values) {
			const ink = solid(value, page);
			if (ink && contrastRatio(ink, page) >= MIN_CONTRAST) return toCss(ink);
		}
		return undefined;
	};

	// One of black and white reads on every background.
	const text = readable(theme?.bodyTextColor, textColor, '#000000') ?? '#ffffff';
	return {
		...theme,
		backgroundColor: toCss(page),
		bodyTextColor: text,
		// Links are underlined, so they are still links in the colour of the text.
		linkColor: readable(theme?.linkColor, linkColor) ?? text,
	};
}
