import type { RenderContext } from './types';
import { PREFERS_DARK_QUERY } from './simulators/colorScheme';
import {
	colorName,
	DARK_LINK_ELEMENTS,
	darkModeColors,
	darkTextElements,
	HIGHLIGHT,
	outlookBlockText,
	ownTextDeclaration,
	plainColor,
} from './styles';

/**
 * The classes of a container or column inside a block with dark colours of its
 * own, or `[]` without any. Its rules go into `ctx.nestedDarkRules`.
 *
 * They come on top of `OWN_BACKGROUND_CLASS`, which stays on a surface that
 * paints a background: a client that drops these rules shows the surface light
 * with readable text. So they are one string, and their `:is()` and `:where()`
 * keep out an engine that would follow only some of them.
 *
 * A dark surface can hold a light one and the other way round. The class names
 * the level, counted from the innermost surface in `childHtml`, so a surface and
 * one inside it never share a class, and its rules leave out what lies in an inner
 * surface. Outlook.com drops `:not()`: there the rules of the inner surface win by
 * coming later (`buildStyleBlocks`).
 *
 * Without a dark text colour, text takes the theme's. Without a dark background,
 * links keep the colour they have on the surface around them (`owlat-dark-ink`).
 * A picture stays on top of the dark background, a gradient does not.
 */
export const nestedDarkSurface = (
	surface: {
		darkBackgroundColor?: string;
		darkTextColor?: string;
		hasGradient?: boolean;
	},
	childHtml: string,
	ctx: RenderContext
): string[] => {
	const background = plainColor(surface.darkBackgroundColor);
	const ownText = plainColor(surface.darkTextColor);
	if (ctx.isLightOnly || (!background && !ownText)) return [];
	const { text: themeText, link } = darkModeColors(ctx);
	const text = ownText ?? plainColor(themeText) ?? themeText;
	const inner = Array.from(childHtml.matchAll(/owlat-dark-box-(\d{1,2})-/g), (m) => Number(m[1]));
	const level = Math.max(0, ...inner) + 1;
	const flat = background && surface.hasGradient ? '-flat' : '';
	const marker = background ? 'owlat-dark-box' : 'owlat-dark-ink';
	const className = `owlat-dark-box-${level}-${background ? colorName(background) : ''}-${colorName(text)}${flat}`;

	const box = `.${className}.${marker}`;
	const outside = (...classes: string[]) => {
		const surfaces = `.${className} :is(${classes.join(',')})`;
		return `:not(${surfaces}):not(${surfaces} *)`;
	};
	const outsideFills = outside('.owlat-own-bg', '.owlat-dark-box');
	const outsideInner = outside('.owlat-own-bg', '.owlat-dark-box', '.owlat-dark-ink');
	const outsideHighlight = `:not(${HIGHLIGHT}):not(${HIGHLIGHT} *)`;
	const paint = background
		? `{background-color:${background}!important${flat ? ';background-image:none!important' : ''}}`
		: '';
	// Written last: a block after this one can still name a colour for its highlights.
	const rules = () =>
		[
			paint && `:is(${box})${paint}`,
			`:is(${box}),${box} ${darkTextElements()}:where(${outsideInner}${outsideHighlight}){color:${text}!important}`,
			background &&
				`${box} ${DARK_LINK_ELEMENTS}:where(${outsideFills}${outsideHighlight}){color:${link}!important}`,
			`:where(${box}) ${HIGHLIGHT}:where(${outsideInner}){${ownTextDeclaration(ctx)}}`,
		]
			.filter(Boolean)
			.join('\n');
	const outlook = `${paint && `[data-ogsc] .${className}${paint}\n`}${outlookBlockText(className)}{color:${text}!important}`;
	const all = () =>
		`${ctx.darkMode ? rules() : `@media ${PREFERS_DARK_QUERY}{\n${rules()}\n}`}\n${outlook}`;
	(ctx.nestedDarkRules[level] ??= new Map()).set(className, all);
	return [marker, className];
};
