import type { EmailTheme } from '@owlat/shared';
import {
	contrastRatio,
	normalizeCssColor,
	parseCssColor,
	systemColorHex,
	type Rgba,
} from '@owlat/shared/cssColor';
import { GMAIL_CSS_LIMIT_CHARS } from '@owlat/shared/emailLimits';
import type { RenderContext } from './types';
import { notMso } from './outlook';
import { cssColorOr, sanitizeCss } from './sanitize';
import { PREFERS_DARK_QUERY } from './simulators/colorScheme';
import { gmailParses } from './simulators/gmailCss';

export const getCssResets = (): string => {
	return `
body,table,td,a{-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}
table,td{mso-table-lspace:0pt;mso-table-rspace:0pt}
table,td,th{mso-line-height-rule:exactly}
img{-ms-interpolation-mode:bicubic;border:0;height:auto;line-height:100%;outline:none;text-decoration:none}
table{border-collapse:collapse!important}
body{height:100%!important;margin:0!important;padding:0!important;width:100%!important}
h1,h2,h3,h4,h5,h6{margin:0;padding:0}
a[x-apple-data-detectors]{color:inherit!important;text-decoration:none!important;font-size:inherit!important;font-family:inherit!important;font-weight:inherit!important;line-height:inherit!important}
#MessageViewBody a{color:inherit;text-decoration:none;font-size:inherit;font-family:inherit;font-weight:inherit;line-height:inherit}
.ExternalClass{width:100%}
.ExternalClass,.ExternalClass p,.ExternalClass span,.ExternalClass font,.ExternalClass td,.ExternalClass div{line-height:100%}
`;
};

const mobileQuery = (ctx: RenderContext): string =>
	`@media only screen and (max-width:${ctx.breakpoint}px)`;

/** Undoes the inline styles of `wrapMobileOnly`. */
const SHOW_MOBILE_ONLY =
	'.owlat-hide-desktop{display:block!important;max-height:none!important;overflow:visible!important}';

export const getMediaQueries = (ctx: RenderContext, collected: readonly string[]): string => {
	const responsiveRules = collected.length > 0 ? '\n' + collected.join('\n') : '';
	return `
${mobileQuery(ctx)}{
body{width:100%!important;min-width:100%!important}
table[class="owlat-wrap"]{width:100%!important}
.owlat-col{display:block!important;width:auto!important;max-width:none!important}
.owlat-col-table{width:100%!important}
.owlat-wrap{max-width:100%!important}
.owlat-fluid-img{width:100%!important;height:auto!important}
${SHOW_MOBILE_ONLY}
.owlat-hide-mobile{display:none!important;max-height:0!important;overflow:hidden!important;mso-hide:all!important}
.owlat-full-width-inner{width:100%!important;max-width:100%!important}
.owlat-show-mobile{display:block!important;max-height:none!important}${responsiveRules}
}
`;
};

export const getVariableStyles = (ctx: RenderContext): string => {
	return `
.${ctx.variableClass}{
background:linear-gradient(135deg,rgba(212,255,0,0.15),rgba(212,255,0,0.08));
border:1px solid rgba(212,255,0,0.4);
border-radius:4px;
padding:1px 6px;
font-family:monospace;
color:#9acd32;
}
`;
};

/**
 * Theme colours written into the `<style>` element. Each one must be a plain
 * colour value; anything else gets the default.
 */
export const darkModeColors = (ctx: RenderContext): { bg: string; text: string; link: string } => ({
	bg: cssColorOr(ctx.theme.darkModeBackgroundColor, '#121212'),
	text: cssColorOr(ctx.theme.darkModeTextColor, '#e4e4e7'),
	link: cssColorOr(ctx.theme.darkModeLinkColor, '#93c5fd'),
});

export const getDarkModeStyles = (ctx: RenderContext): string => {
	if (!ctx.darkMode) return '';
	const { bg, text, link } = darkModeColors(ctx);
	// The preview shows what a client following `prefers-color-scheme: dark`
	// shows, and runs in a browser that parses `:where()`.
	return `
body,.body-bg{background-color:${bg}!important}
.owlat-dark-bg{background-color:var(--dark-bg)!important}
${darkTextRules({ text, link })}
${ownTextRules(ctx)}
.${ctx.variableClass}{
background:linear-gradient(135deg,rgba(212,255,0,0.25),rgba(212,255,0,0.15))!important;
border-color:rgba(212,255,0,0.6)!important;
color:#d4ff00!important;
}
`;
};

/** Elements whose text colour the dark styles take over, whether they set one or not. */
export const DARK_TEXT_TAGS = ['p', 'span', 'div', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'];

/**
 * An inline span that paints a background, such as a highlight. Pasted text
 * often carries `background-color:transparent`, which paints nothing.
 */
export const HIGHLIGHT = 'span[style*="background"]:not([style*="transparent"])';

/**
 * The colour of text without a colour of its own on a surface that keeps its
 * light-mode background, instead of the forced colour it would inherit.
 */
const ownTextColor = (ctx: RenderContext): string => cssColorOr(ctx.theme.bodyTextColor, '#333333');

/** Leaves out an element that paints a background, which keeps its pair of colours. */
const UNPAINTED = ':not([style*="background"]:not([style*="transparent"]))';

/** Elements with a text colour of their own outside links: a list item, a bold word, a quote. */
const OWN_INK = `[style*="color"]:not(a):not(a *)${UNPAINTED},font[color]:not(a *)`;

/** Parts of a link with a text colour of their own. */
const OWN_LINK_INK = `[style*="color"]${UNPAINTED},font[color]`;

/**
 * The elements the dark styles give the text colour, as one selector with the
 * specificity of a bare tag. `legacyWebKit` leaves out `:where()`, which it
 * cannot parse.
 */
export const darkTextElements = (legacyWebKit = false): string =>
	legacyWebKit
		? `:-webkit-any(${DARK_TEXT_TAGS.join(',')},${OWN_INK})`
		: `:is(${DARK_TEXT_TAGS.join(',')},:where(${OWN_INK}))`;

/**
 * Links and their coloured parts, with the specificity of a bare tag. Button
 * anchors (`.owlat-button`) keep their label colour on their own fill.
 */
export const DARK_LINK_ELEMENTS = `:is(a:where(:not(.owlat-button)),:where(a:not(.owlat-button) :is(${OWN_LINK_INK})))`;

const INK = '--owlat-ink';

/**
 * The declaration that tells the highlights in a text block of `textColor` which
 * colour to keep in dark mode, or `''` where they keep the theme's text colour.
 * The highlight cannot inherit it, because the text around it is recoloured.
 */
export const highlightInk = (
	html: string,
	textColor: string | undefined,
	ctx: RenderContext
): string => {
	if (ctx.isLightOnly || !/ (?:style="[^"]*background|bgcolor=)/i.test(html)) return '';
	const color = plainColor(textColor);
	if (!color || color === normalizeCssColor(ownTextColor(ctx))) return '';
	ctx.hasHighlightInk = true;
	return `${INK}:${color}`;
};

/** `ownTextColor`, or the colour a text block names for its highlights. */
export const ownTextDeclaration = (ctx: RenderContext): string => {
	const color = ownTextColor(ctx);
	return `color:${color}${ctx.hasHighlightInk ? `;color:var(${INK},${color})` : ''}`;
};

/** Whether the forced dark mode text colour stands out more on `background` than `ownTextColor`. */
export const forcedTextReadsBetter = (background: Rgba, ctx: RenderContext): boolean => {
	const contrast = (color: string): number => {
		const ink = parseCssColor(color);
		return ink ? contrastRatio(ink, background) : 0;
	};
	return contrast(darkModeColors(ctx).text) > contrast(ownTextColor(ctx));
};

/**
 * Text without a colour of its own, on a surface or a highlight that keeps its
 * light-mode background, gets the body text colour instead of inheriting the
 * forced one, or the forced one where the author's HTML paints a dark surface.
 * A highlight on such a surface is left out: it inherits the colour of the text
 * around it, which that surface keeps.
 */
const ownTextRules = (ctx: RenderContext): string => {
	const color = ownTextDeclaration(ctx);
	return `.owlat-own-bg{${color}}
.owlat-own-dark{color:${darkModeColors(ctx).text}}
${HIGHLIGHT}:not(.owlat-own-bg *){${color}}`;
};

/**
 * A surface that paints its own background keeps it in dark mode, so its text
 * keeps its light-mode colour: whatever is, or sits inside, an
 * `OWN_BACKGROUND_CLASS` surface (`helpers/table.ts`) or a highlight is left
 * out of the forced colours.
 */
const OWN_COLOR_EXCLUSIONS = `:not(.owlat-own-bg):not(.owlat-own-bg *):not(${HIGHLIGHT}):not(${HIGHLIGHT} *)`;

const exclude = (exclusions: string, legacyWebKit: boolean): string =>
	legacyWebKit ? exclusions : `:where(${exclusions})`;

/** Any of the text elements, outside the surfaces that keep their colours. */
const darkTextTag = (legacyWebKit: boolean): string =>
	`${darkTextElements(legacyWebKit)}${exclude(OWN_COLOR_EXCLUSIONS, legacyWebKit)}`;

/**
 * The forced text colour, a block's own `darkTextColor`, and the link colour.
 * `.owlat-dark-text <tag>` outranks the forced `<tag>` rule by its class, so
 * the block's colour reaches the elements that carry the inline text colour.
 * The tags are listed once per rule, because the exclusions are long and every
 * email carries them. `legacyWebKit` picks the syntax; see
 * `getDarkModeMediaQuery`.
 */
const darkTextRules = (
	colors: { text: string; link: string },
	{ legacyWebKit = false }: { legacyWebKit?: boolean } = {}
): string => {
	const textTag = darkTextTag(legacyWebKit);
	const exclusions = exclude(OWN_COLOR_EXCLUSIONS, legacyWebKit);
	const anchor = 'a:not(.owlat-button)';
	const link = legacyWebKit
		? `${anchor}${exclusions},${anchor} :-webkit-any(${OWN_LINK_INK})${exclusions}`
		: `${DARK_LINK_ELEMENTS}${exclusions}`;
	return `${textTag}{color:${colors.text}!important}
.owlat-dark-text,.owlat-dark-text ${textTag}{color:var(--dark-text)!important}
${link}{color:${colors.link}!important}`;
};

/** A block and its text elements in Outlook.com, listed one by one in CSS 3 selectors. */
export const outlookBlockText = (className: string): string =>
	['', ...DARK_TEXT_TAGS.map((tag) => ` ${tag}`)]
		.map((element) => `[data-ogsc] .${className}${element}`)
		.join(',');

/** `value` as a colour every client reads, or `null` for anything else. */
export const plainColor = (value: string | undefined): string | null =>
	!value || systemColorHex(value) ? null : normalizeCssColor(value);

/** A colour as part of a class name. */
export const colorName = (color: string): string =>
	color.replace(/^#/, '').replace(/[^\da-z]+/g, '_');

/**
 * The class and rules of a block's own dark colour, or `null` for a value that
 * is not a colour. Outlook.com, the Outlook apps, Orange and Fastmail follow
 * the dark styles but drop CSS variables, so the colour is written out, in a
 * class named after it that all blocks of that colour share. The class comes on
 * top of `owlat-dark-bg` or `owlat-dark-text`, and its rules have the
 * specificity of theirs. The variable still carries what is no colour yet, such
 * as a placeholder filled in at send time, and serves the engines without
 * `:where()`, which all know variables.
 */
export const blockDarkColor = (
	kind: 'background' | 'text',
	value: string
): { className: string; rules: string } | null => {
	const color = plainColor(value);
	if (!color) return null;
	const name = colorName(color);
	const dark = (rule: string) => `@media ${PREFERS_DARK_QUERY}{${rule}}`;
	if (kind === 'background') {
		const className = `owlat-dark-bg-${name}`;
		const rule = `.${className}{background-color:${color}!important}`;
		return { className, rules: `${dark(rule)}\n[data-ogsc] ${rule}` };
	}
	const className = `owlat-dark-text-${name}`;
	const declaration = `{color:${color}!important}`;
	return {
		className,
		rules: `${dark(`.${className},.${className} ${darkTextTag(false)}${declaration}`)}\n${outlookBlockText(className)}${declaration}`,
	};
};

/**
 * Takes a gradient away in dark mode, where it would cover the dark background
 * of its block. Outlook.com drops gradients by itself. The dark preview runs in
 * a browser that may be in light mode.
 */
export const darkFlatBackground = (
	ctx: Pick<RenderContext, 'darkMode'>
): { className: string; rule: string } => {
	const className = 'owlat-dark-flat';
	const rule = `.${className}{background-image:none!important}`;
	return { className, rule: ctx.darkMode ? rule : `@media ${PREFERS_DARK_QUERY}{${rule}}` };
};

/**
 * Real dark mode support via prefers-color-scheme media query.
 * Applied in actual email clients (not the preview toggle).
 *
 * The exclusions sit in `:where()`, so the forced rules keep the specificity
 * of a bare tag and an author's `customCss` dark rules still win over them.
 * Mail on iOS 13 and macOS 10.15 follows the dark media query but cannot
 * parse `:where()` or `:is()` and would drop those rules, so it gets the same
 * rules with `:-webkit-any()` and bare `:not()` exclusions. Wrapped in
 * parentheses, `selector()` is an unknown condition such an engine reads as
 * false; an engine that knows `selector()` and `:where()` skips the block, so
 * the fallback's higher specificity never meets an author's rules there.
 *
 * Outlook.com (`[data-ogsc]`) recolours light backgrounds itself, so its
 * forced text colour keeps no exclusions for surfaces with their own
 * background. It drops a selector with `:not()`, so its rules use none, and
 * `markLinks` names the links that take the dark link colour.
 */
export const getDarkModeMediaQuery = (ctx: RenderContext): string => {
	const { bg, text, link } = darkModeColors(ctx);
	return `
@media ${PREFERS_DARK_QUERY}{
body,.body-bg,.owlat-wrap{background-color:${bg}!important}
.owlat-dark-bg{background-color:var(--dark-bg)!important}
${darkTextRules({ text, link })}
${ownTextRules(ctx)}
@supports not (selector(:where(a))){
${darkTextRules({ text, link }, { legacyWebKit: true })}
}
img{opacity:0.9}
.owlat-light-img{display:none!important}
.owlat-dark-img{display:block!important}
}
[data-ogsc] body,[data-ogsc] .body-bg,[data-ogsb] body,[data-ogsb] .body-bg{background-color:${bg}!important}
[data-ogsc] .owlat-dark-bg{background-color:var(--dark-bg)!important}
[data-ogsc] p,[data-ogsc] span,[data-ogsc] div,[data-ogsc] td,[data-ogsc] h1,[data-ogsc] h2,[data-ogsc] h3{color:${text}!important}
${outlookBlockText('owlat-dark-text')}{color:var(--dark-text)!important}
[data-ogsc] .owlat-link{color:${link}!important}
[data-ogsc] .owlat-light-img{display:none!important}
[data-ogsc] .owlat-dark-img{display:block!important}
`;
};

/**
 * What takes the place of the dark rules in a light-only email. A client that
 * reads the property but not the `<meta>` tags learns it here.
 */
const LIGHT_ONLY_STYLES = ':root{color-scheme:light only;supported-color-schemes:light only}';

/**
 * Which image of a light/dark pair shows without dark mode. Kept apart from the
 * dark rules, so a client that drops those still hides the dark image.
 */
const LIGHT_IMAGE_STYLES = `
.owlat-light-img{display:block}
.owlat-dark-img{display:none}`;

/** The colour of a link that sets none, outside dark mode. */
export const emailLinkColor = (theme: Pick<EmailTheme, 'linkColor'>): string =>
	cssColorOr(theme.linkColor, '#2563eb');

/** The dark preview too: its own rules recolour the links a dark mode recolours. */
export const getLinkStyles = (ctx: RenderContext): string =>
	`a{color:${emailLinkColor(ctx.theme)}}`;

/**
 * The head rules every client applies to a Block at desktop width: the resets,
 * the link colour and the light image of a pair. The editor canvas also shows
 * Blocks that are hidden on one viewport, so media queries are left out and the
 * Blocks only phones show are visible.
 */
export const getFragmentStyles = (ctx: RenderContext): string =>
	[getCssResets(), getLinkStyles(ctx), LIGHT_IMAGE_STYLES, SHOW_MOBILE_ONLY].join('\n');

/**
 * CSS animations (progressive enhancement).
 * Wrapped in prefers-reduced-motion check — only animates when user allows.
 * Works in Apple Mail, iOS Mail; silently degrades elsewhere.
 */
export const getAnimationStyles = (): string => {
	return `
@media (prefers-reduced-motion:no-preference){
@keyframes owlat-fade-in{from{opacity:0}to{opacity:1}}
@keyframes owlat-slide-up{from{opacity:0;transform:translateY(20px)}to{opacity:1;transform:translateY(0)}}
.owlat-animate-fade-in{animation:owlat-fade-in 0.6s ease-out both}
.owlat-animate-slide-up{animation:owlat-slide-up 0.6s ease-out both}
}
`;
};

/**
 * CSS Gmail documents nothing about, kept out of the element that must survive
 * there: at-rules other than `@media`, and a media feature it does not know.
 * The interactive blocks use the latter, and they are static in Gmail anyway.
 */
const GMAIL_UNDOCUMENTED_CSS: readonly RegExp[] = [
	/@(?!media\b)/i,
	/@media[^{]*device-pixel-ratio/i,
];

const gmailAccepts = (css: string): boolean =>
	gmailParses(css) && !GMAIL_UNDOCUMENTED_CSS.some((pattern) => pattern.test(css));

const styleElement = (parts: readonly string[]): string => {
	const css = parts.filter(Boolean).join('\n');
	return css ? `<style>${css}</style>` : '';
};

const COMMENT_OR_FONT_FACE = /\/\*[\s\S]*?(?:\*\/|$)|@font-face\s*\{[^{}]*\}/gi;

/**
 * The author's `customCss`, with its `@font-face` rules in an element of their
 * own that Outlook on Windows does not see. For a font declared that way it
 * skips the font stack, and the author's rule names no `mso-font-alt`.
 *
 * Both parts are sanitized after the split, which joins the text on both sides of
 * a rule. A space takes the rule's place, so two selectors stay apart.
 */
const customStyleBlocks = (customCss: string): string[] => {
	const fontFaces: string[] = [];
	const rules = customCss.replace(COMMENT_OR_FONT_FACE, (match) => {
		if (match.startsWith('/*')) return match;
		fontFaces.push(match);
		return ' ';
	});
	if (fontFaces.length === 0) return [styleElement([sanitizeCss(rules)])];
	return [
		styleElement([sanitizeCss(rules).trim()]),
		notMso(styleElement(fontFaces.map(sanitizeCss))),
	];
};

/**
 * The document's `<style>` elements. Gmail discards an element with syntax it
 * cannot parse, and the one that crosses its size limit together with every
 * element after it, so the elements are ordered by what must survive:
 *
 * 1. Base, link, collected and responsive rules, in syntax Gmail parses.
 * 2. Dark mode, animations and any theme or block rule Gmail would reject.
 * 3. The author's `customCss`, which nothing here checks. Being last, it still
 *    overrides our rules, and a mistake in it costs only itself. Its web fonts
 *    follow in an element of their own.
 *
 * A block's dark colours fill what is left of Gmail's limit and no more, so
 * they never cost the author's CSS its place. The rest stay with their variable.
 */
export const buildStyleBlocks = (ctx: RenderContext): string => {
	const link = getLinkStyles(ctx);
	const rejected = (rules: readonly string[]) => rules.filter((rule) => !gmailAccepts(rule));
	const rejectedResponsive = rejected(ctx.responsiveRules);
	const base = [
		getCssResets(),
		...[link].filter(gmailAccepts),
		getVariableStyles(ctx),
		LIGHT_IMAGE_STYLES,
		...ctx.globalRules.filter(gmailAccepts),
		getMediaQueries(ctx, ctx.responsiveRules.filter(gmailAccepts)),
	];
	const enhancements = (darkColorRules: readonly string[]) => [
		...rejected([link, ...ctx.globalRules]),
		rejectedResponsive.length > 0
			? `${mobileQuery(ctx)}{\n${rejectedResponsive.join('\n')}\n}`
			: '',
		getDarkModeStyles(ctx),
		ctx.isLightOnly ? LIGHT_ONLY_STYLES : getDarkModeMediaQuery(ctx),
		...darkColorRules,
		getAnimationStyles(),
	];
	const custom = customStyleBlocks(ctx.customCss);
	const own = (darkColorRules: readonly string[]) =>
		[base, enhancements(darkColorRules)].map(styleElement).join('');
	let room = GMAIL_CSS_LIMIT_CHARS - own([]).length;
	// An author element that is over the limit by itself has no place to lose,
	// and neither has one after it.
	for (const element of custom) {
		if (element.length > room) break;
		room -= element.length;
	}
	// Outer surfaces first, so that an inner one wins where nothing else decides.
	const nested = Object.values(ctx.nestedDarkRules)
		.reverse()
		.flatMap((level) => Array.from(level.values(), (write) => write()));
	const fitting = [...ctx.darkColorRules, ...nested].filter((rules) => {
		const size = rules.length + 1;
		if (size > room) return false;
		room -= size;
		return true;
	});
	return own(fitting) + custom.join('');
};
