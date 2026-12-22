/**
 * What Gmail does to CSS, from its own documentation
 * (https://developers.google.com/workspace/gmail/design/css). `styles.ts` uses
 * it to order the email's `<style>` elements, and the Gmail simulators to show
 * what is left of them.
 */

import { cssCode, splitList } from './css';

/**
 * Syntax Gmail cannot parse. It discards the whole `<style>` element or style
 * attribute that holds it, not only the rule.
 */
const PARSE_ERRORS: readonly RegExp[] = [
	/:(?:is|where|has)\(/i,
	// Only a single simple selector may stand inside `:not()`.
	/:not\([^)]*[\s,(]/i,
	/\[[^\]]*\s[is]\s*\]/i,
	/@media[^{]*[<>=]/i,
	// Colour functions written with spaces instead of commas.
	/\b(?:rgba?|hsla?)\([^,()]*\)/i,
	/\b(?:hwb|lab|lch|oklab|oklch|color|color-mix|cross-fade)\(/i,
];

export const gmailParses = (css: string): boolean => {
	const { code, unclosedString } = cssCode(css);
	return (
		!unclosedString &&
		!PARSE_ERRORS.some((pattern) => pattern.test(code)) &&
		code.split('{').length === code.split('}').length
	);
};

/**
 * Gmail follows only `:hover` and `[class~="value"]`. The iOS app ignores
 * `:hover` as well, which a still preview cannot show.
 */
export const gmailSelector = (selector: string): boolean =>
	!/[[:]/.test(
		selector
			.replace(/\[\s*class\s*~=\s*(?:"[^"]*"|'[^']*'|[\w-]+)\s*\]/g, '')
			.replace(/:hover(?![\w-])/g, '')
	);

const MEDIA_FEATURE =
	'\\(\\s*(?:(?:min-|max-)?(?:device-)?width|orientation|(?:min-|max-)?resolution)\\s*:[^()]+\\)';
const MEDIA_QUERY = new RegExp(
	`^(?:(?:only\\s+)?(?:all|screen)(?:\\s+and\\s+${MEDIA_FEATURE})*|${MEDIA_FEATURE}(?:\\s+and\\s+${MEDIA_FEATURE})*)$`
);

export const gmailMedia = (conditions: string): string =>
	splitList(conditions)
		.filter((query) => MEDIA_QUERY.test(query))
		.join(',');

/** Every property Gmail lets through; `border-*` and the like are written with their prefix. */
const PROPERTIES = new Set(
	`background background-blend-mode background-clip background-color background-image
	background-origin background-position background-repeat background-size color isolation
	mix-blend-mode opacity
	border border-bottom border-bottom-color border-bottom-left-radius border-bottom-right-radius
	border-bottom-style border-bottom-width border-color border-left border-left-color
	border-left-style border-left-width border-radius border-right border-right-color
	border-right-style border-right-width border-style border-top border-top-color
	border-top-left-radius border-top-right-radius border-top-style border-top-width border-width
	outline outline-color outline-style outline-width
	box-sizing clear display float height margin margin-bottom margin-left margin-right margin-top
	max-height max-width min-height min-width overflow overflow-x overflow-y padding padding-bottom
	padding-left padding-right padding-top width
	font font-family font-feature-settings font-kerning font-size font-size-adjust font-stretch
	font-style font-synthesis font-variant font-variant-alternates font-variant-caps
	font-variant-east-asian font-variant-ligatures font-variant-numeric font-weight letter-spacing
	line-height quotes
	direction line-break text-align text-align-last text-autospace text-combine-upright
	text-decoration text-decoration-color text-decoration-line text-decoration-skip
	text-decoration-style text-emphasis text-emphasis-color text-emphasis-style text-indent
	text-justify text-orientation text-overflow text-transform text-underline-position unicode-bidi
	vertical-align white-space word-break word-spacing word-wrap writing-mode
	border-collapse border-spacing caption-side empty-cells list-style list-style-position
	list-style-type marker-offset table-layout
	break-after break-before break-inside column-count column-fill column-gap column-rule
	column-rule-color column-rule-style column-rule-width column-span column-width columns
	page-break-after page-break-before page-break-inside
	image-orientation image-resolution object-fit object-position zoom`.split(/\s+/)
);

export const gmailDeclaration = (property: string, value: string): boolean => {
	if (!PROPERTIES.has(property)) return false;
	if (/^(?:margin|text-indent)/.test(property) && value.includes('-')) return false;
	if (/\burl\(/i.test(value)) {
		return (
			/^background(?:-image)?$/.test(property) && !/\burl\((?:["'\s]|&\w+;)*data:/i.test(value)
		);
	}
	return !/\b(?:conic-gradient|light-dark|image|element|var)\(/i.test(value);
};
