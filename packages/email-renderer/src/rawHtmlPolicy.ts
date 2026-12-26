/**
 * The allowlist `sanitizeRawHtml` and `sanitizeEditorHtml` (`sanitize.ts`) run
 * with: what raw HTML and text blocks may put into a sent email. An XSS
 * boundary: every addition needs an attack case in `sanitizeRawHtml.test.ts`.
 *
 * The other policies here derive from it and say only where they differ. Every
 * mail a person writes leaves through `sanitizeRawHtml`, so a policy of its own
 * for what is saved or shown before that would show what nobody receives.
 */

import { keepListStart } from '@owlat/shared/html';
import type { IOptions } from 'sanitize-html';

/** Characters a style value is written with outside a function call. */
const VALUE_CHARS = String.raw`[#\w\s.,%/+-]`;
/**
 * Where a function name may start. Without it `oklab(` also reads as the
 * characters `ok` followed by `lab(`, and every such name doubles the ways a
 * refused value is retried.
 */
const NAME_START = String.raw`(?<![\w-])`;
/** A colour function. Its arguments hold no parentheses, so nothing can nest in it. */
const COLOR_FUNCTION = String.raw`${NAME_START}(?:rgba?|hsla?|hwb|(?:ok)?(?:lab|lch)|color(?:-mix)?|var)\(${VALUE_CHARS}*\)`;
const COLORS = `(?:${VALUE_CHARS}|${COLOR_FUNCTION})`;
const GRADIENT = String.raw`${NAME_START}(?:repeating-)?(?:linear|radial|conic)-gradient\(${COLORS}*\)`;
/** An image with an absolute http(s) URL, which is what `<img src>` may load too. */
const IMAGE_URL = String.raw`${NAME_START}url\(\s*(?:'https?:\/\/[^\s'"()\\]+'|"https?:\/\/[^\s'"()\\]+"|https?:\/\/[^\s'"()\\]+)\s*\)`;
/** An image that is a part of the same message. */
const PART_URL = String.raw`${NAME_START}url\(\s*(?:'cid:[^\s'"()\\]+'|"cid:[^\s'"()\\]+"|cid:[^\s'"()\\]+)\s*\)`;

// A parenthesis only passes as part of a function named above, and `\`, `:` and
// `*` only inside an image URL or not at all. That keeps out `expression()`,
// other URL schemes, and names spelled with CSS escapes or comments.
const COLOR_VALUE = new RegExp(`^${COLORS}+$`, 'i');
const IMAGE_VALUE = new RegExp(`^(?:${COLORS}|${GRADIENT}|${IMAGE_URL})+$`, 'i');

const IMAGE_OR_PART_VALUE = new RegExp(
	`^(?:${COLORS}|${GRADIENT}|${IMAGE_URL}|${PART_URL})+$`,
	'i'
);

const LENGTH_VALUE = /^[\d.\-a-z%]+$/i;
const LENGTHS_VALUE = /^[\d.\s\-a-z%]+$/i;
/** No minus sign: a negative margin moves a block over the content around it. */
const MARGIN_VALUE = /^[\d.\sa-z%]+$/i;
const BORDER_STYLES_VALUE =
	/^(?:(?:none|hidden|solid|dashed|dotted|double|groove|ridge|inset|outset)(?:\s+|$)){1,4}$/i;
const WORD_BREAK_VALUE = /^(normal|break-word|break-all|keep-all|anywhere)$/i;

const CELL_ATTRIBUTES = [
	'colspan',
	'rowspan',
	'align',
	'valign',
	'bgcolor',
	'background',
	'width',
	'height',
	'nowrap',
] as const;

export const RAW_HTML_SANITIZE_CONFIG = {
	allowedTags: [
		'h1',
		'h2',
		'h3',
		'h4',
		'h5',
		'h6',
		'p',
		'br',
		'hr',
		'span',
		'div',
		'section',
		'article',
		'header',
		'footer',
		'b',
		'i',
		'u',
		'em',
		'strong',
		'small',
		'sub',
		'sup',
		'mark',
		's',
		'strike',
		'font',
		'center',
		'a',
		'ul',
		'ol',
		'li',
		'blockquote',
		'pre',
		'code',
		'figure',
		'figcaption',
		'table',
		'thead',
		'tbody',
		'tfoot',
		'tr',
		'td',
		'th',
		'img',
		'picture',
		'source',
	],
	disallowedTagsMode: 'discard',
	transformTags: { ol: keepListStart },
	allowedAttributes: {
		a: ['href', 'title', 'name', 'target', 'rel'],
		font: ['color', 'face', 'size'],
		p: ['align'],
		div: ['align'],
		h1: ['align'],
		h2: ['align'],
		h3: ['align'],
		h4: ['align'],
		h5: ['align'],
		h6: ['align'],
		hr: ['align', 'width', 'size', 'color', 'noshade'],
		ol: ['start'],
		img: [
			'src',
			'srcset',
			'alt',
			'width',
			'height',
			'loading',
			'align',
			'border',
			'hspace',
			'vspace',
		],
		picture: [],
		source: ['srcset', 'media', 'type'],
		td: [...CELL_ATTRIBUTES],
		th: [...CELL_ATTRIBUTES],
		table: [
			'width',
			'height',
			'cellspacing',
			'cellpadding',
			'border',
			'align',
			'bgcolor',
			'background',
			'role',
		],
		thead: ['align', 'valign'],
		tbody: ['align', 'valign'],
		tfoot: ['align', 'valign'],
		tr: ['align', 'valign', 'bgcolor'],
		'*': ['style', 'class', 'id', 'lang', 'dir'],
	},
	allowedSchemes: ['http', 'https', 'mailto', 'tel'],
	allowedSchemesByTag: {
		img: ['http', 'https', 'cid'],
		source: ['http', 'https', 'cid'],
		// The only URL these carry is a `background` image.
		table: ['http', 'https'],
		td: ['http', 'https'],
		th: ['http', 'https'],
	},
	allowedSchemesAppliedToAttributes: ['href', 'src', 'srcset', 'background'],
	allowProtocolRelative: false,
	// CSS allowlist: presentation inside the block's own box. Anything else is
	// discarded by sanitize-html silently; the raw HTML block's validator tells
	// the author. Text blocks run through this list too, and the builder shows
	// them in its own page without a frame, so nothing here may take a block out
	// of its place: no position, z-index, transform, float, opacity or negative
	// margins. `url()` is limited to http(s) background images.
	allowedStyles: {
		'*': {
			color: [COLOR_VALUE],
			background: [IMAGE_VALUE],
			'background-color': [COLOR_VALUE],
			'background-image': [IMAGE_VALUE],
			'background-position': [/^[\w\s.,%-]+$/],
			'background-repeat': [
				/^(?:(?:no-repeat|repeat|repeat-x|repeat-y|space|round)(?:\s+|$)){1,2}$/i,
			],
			'background-size': [/^[\w\s.,%-]+$/],
			'font-size': [/^[\d.]+(px|pt|em|rem|%)$/i],
			'font-family': [/^[A-Za-z0-9 ,"'\-_]+$/],
			'font-weight': [/^(normal|bold|bolder|lighter|[1-9]00)$/i],
			'font-style': [/^(normal|italic|oblique)$/i],
			'letter-spacing': [/^(normal|0|[\d.]+(px|pt|em|rem)|-\d(\.\d+)?(px|pt)|-0?\.\d+(em|rem))$/i],
			'text-align': [/^(left|right|center|justify|start|end)$/i],
			'text-decoration': [/^(none|underline|overline|line-through)( \w+)*$/i],
			'text-transform': [/^(none|uppercase|lowercase|capitalize)$/i],
			'line-height': [/^[\d.]+(px|pt|em|rem|%)?$/i],
			'white-space': [/^(normal|nowrap|pre|pre-line|pre-wrap)$/i],
			'word-break': [WORD_BREAK_VALUE],
			'word-wrap': [WORD_BREAK_VALUE],
			'overflow-wrap': [WORD_BREAK_VALUE],
			'vertical-align': [/^(baseline|top|middle|bottom|text-top|text-bottom|sub|super)$/i],
			'list-style-type': [/^[a-z-]+$/i],
			display: [/^(none|block|inline|inline-block|table|inline-table|table-row|table-cell)$/i],
			'table-layout': [/^(auto|fixed)$/i],
			padding: [LENGTHS_VALUE],
			'padding-top': [LENGTH_VALUE],
			'padding-right': [LENGTH_VALUE],
			'padding-bottom': [LENGTH_VALUE],
			'padding-left': [LENGTH_VALUE],
			margin: [MARGIN_VALUE],
			'margin-top': [MARGIN_VALUE],
			'margin-right': [MARGIN_VALUE],
			'margin-bottom': [MARGIN_VALUE],
			'margin-left': [MARGIN_VALUE],
			border: [COLOR_VALUE],
			'border-top': [COLOR_VALUE],
			'border-right': [COLOR_VALUE],
			'border-bottom': [COLOR_VALUE],
			'border-left': [COLOR_VALUE],
			'border-color': [COLOR_VALUE],
			'border-style': [BORDER_STYLES_VALUE],
			'border-width': [LENGTHS_VALUE],
			'border-radius': [LENGTHS_VALUE],
			'border-collapse': [/^(collapse|separate)$/i],
			'border-spacing': [LENGTHS_VALUE],
			width: [LENGTH_VALUE],
			height: [LENGTH_VALUE],
			'max-width': [LENGTH_VALUE],
			'min-width': [LENGTH_VALUE],
			'max-height': [LENGTH_VALUE],
			'min-height': [LENGTH_VALUE],
			// Word (Outlook on Windows) only; every other engine ignores them.
			'mso-line-height-rule': [/^(exactly|at-least)$/i],
			'mso-table-lspace': [LENGTH_VALUE],
			'mso-table-rspace': [LENGTH_VALUE],
			'mso-padding-alt': [LENGTHS_VALUE],
		},
	},
	nonTextTags: ['style', 'script', 'textarea', 'option', 'noscript'],
} satisfies IOptions;

/**
 * Personal mail before it is sent: signatures, saved replies, and what the
 * composer shows. The app shows it in its own page, unlike the sent mail, so it
 * takes no `id`: one could stand in for an element of the app. A `<title>` is
 * the subject of a mail that was pasted or received, never part of its text.
 */
export const PERSONAL_HTML_SANITIZE_CONFIG = {
	...RAW_HTML_SANITIZE_CONFIG,
	allowedAttributes: {
		...RAW_HTML_SANITIZE_CONFIG.allowedAttributes,
		'*': RAW_HTML_SANITIZE_CONFIG.allowedAttributes['*'].filter((name) => name !== 'id'),
	},
	nonTextTags: [...RAW_HTML_SANITIZE_CONFIG.nonTextTags, 'title'],
} satisfies IOptions;

/**
 * Received mail that is forwarded automatically. It is built and sent without
 * the renderer, together with its original pictures, so a picture may also be a
 * `data:` URL or a part of the message, in `<img>` and behind the text.
 */
export const FORWARDED_HTML_SANITIZE_CONFIG = {
	...PERSONAL_HTML_SANITIZE_CONFIG,
	allowedSchemesByTag: {
		...PERSONAL_HTML_SANITIZE_CONFIG.allowedSchemesByTag,
		img: ['http', 'https', 'cid', 'data'],
	},
	allowedStyles: {
		'*': {
			...PERSONAL_HTML_SANITIZE_CONFIG.allowedStyles['*'],
			background: [IMAGE_OR_PART_VALUE],
			'background-image': [IMAGE_OR_PART_VALUE],
		},
	},
} satisfies IOptions;
