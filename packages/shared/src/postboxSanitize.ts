/**
 * Shared sanitize-html configuration for received Postbox mail.
 *
 * The reader shows it in a sandboxed iframe with an inline CSP, which remain
 * the load-bearing defenses; sanitization is defense-in-depth that closes
 * residual privacy leaks (CSS exfiltration, meta-refresh, base href). A quote
 * goes through it before the reader's image consent, which knows only the
 * image references this list keeps.
 *
 * What a person sends has its own allowlist, the one the mail leaves through:
 * `@owlat/email-renderer/personal-html`.
 *
 * Consumers import sanitize-html separately (and call it directly). This module
 * is just the config object.
 */

import type { IOptions } from 'sanitize-html';
import { keepListStart } from './html';

/**
 * One side of a border: a width, a style and a colour. The colour functions are
 * named and take only numbers, so no address and no nested function fits in.
 */
const BORDER_SIDE = [/^(?:[#\w\s.%-]|(?<![\w-])(?:rgb|hsl)a?\([\d\s.,%/]*\))+$/i];

const WORD_BREAK = [/^(normal|break-word|break-all|keep-all|anywhere)$/i];

/**
 * Subset of CSS properties safe to inline in received mail. It covers what a
 * mail written in Owlat consists of, so a sent copy looks like the mail did: the
 * bar of a quote, the line of a design, the line breaks of a plain-text original.
 */
const STYLE_PROPERTY_PATTERNS: Record<string, RegExp[]> = {
	color: [/^.+$/],
	'background-color': [/^.+$/],
	background: [/^(?!.*expression\().+$/i],
	// `data:` URIs are intentionally NOT allowed here: sanitize-html has no
	// length cap on style values. `cid:` stays, for a picture that is a part of
	// the message.
	'background-image': [/^url\(\s*['"]?(https?:|cid:).+/i],
	'background-position': [/^.+$/],
	'background-repeat': [/^(repeat|no-repeat|repeat-x|repeat-y|space|round)$/i],
	'background-size': [/^.+$/],
	'font-size': [/^(0|[\d.]+(px|pt|em|rem|%))$/i],
	'font-family': [/^[A-Za-z0-9 ,"'\-_]+$/],
	'font-weight': [/^(normal|bold|bolder|lighter|[1-9]00)$/i],
	'font-style': [/^(normal|italic|oblique)$/i],
	'text-align': [/^(left|right|center|justify|start|end)$/i],
	'text-decoration': [/^(none|underline|overline|line-through)( \w+)*$/i],
	'text-transform': [/^(none|uppercase|lowercase|capitalize)$/i],
	// Letters may move a little closer, not on top of each other.
	'letter-spacing': [/^(normal|0|[\d.]+(px|pt|em|rem)|-\d(\.\d+)?(px|pt)|-0?\.\d+(em|rem))$/i],
	// The columns of a design set 0 on the row and `normal` again on each column.
	'line-height': [/^(normal|[\d.]+(px|pt|em|rem|%)?)$/i],
	'white-space': [/^pre-wrap$/i],
	'word-break': WORD_BREAK,
	'word-wrap': WORD_BREAK,
	'overflow-wrap': WORD_BREAK,
	padding: [/^[\d.\s\-a-z%]+$/i],
	'padding-top': [/^[\d.\-a-z%]+$/i],
	'padding-right': [/^[\d.\-a-z%]+$/i],
	'padding-bottom': [/^[\d.\-a-z%]+$/i],
	'padding-left': [/^[\d.\-a-z%]+$/i],
	margin: [/^[\d.\s\-a-z%]+$/i],
	'margin-top': [/^[\d.\-a-z%]+$/i],
	'margin-right': [/^[\d.\-a-z%]+$/i],
	'margin-bottom': [/^[\d.\-a-z%]+$/i],
	'margin-left': [/^[\d.\-a-z%]+$/i],
	border: [/^[\d.\s\-a-z#%(),]+$/i],
	'border-top': BORDER_SIDE,
	'border-right': BORDER_SIDE,
	'border-bottom': BORDER_SIDE,
	'border-left': BORDER_SIDE,
	'border-collapse': [/^(collapse|separate)$/i],
	'border-color': [/^.+$/],
	'border-style': [/^(none|solid|dashed|dotted|double)$/i],
	'border-width': [/^[\d.\s\-a-z%]+$/i],
	'border-radius': [/^[\d.\s\-a-z%]+$/i],
	width: [/^[\d.\-a-z%]+$/i],
	height: [/^[\d.\-a-z%]+$/i],
	'max-width': [/^[\d.\-a-z%]+$/i],
	'min-width': [/^[\d.\-a-z%]+$/i],
	'max-height': [/^[\d.\-a-z%]+$/i],
	'min-height': [/^[\d.\-a-z%]+$/i],
	display: [/^(inline|block|inline-block|none|table|table-row|table-cell)$/i],
	'vertical-align': [/^(top|middle|bottom|baseline)$/i],
};

export const POSTBOX_SANITIZE_CONFIG: IOptions = {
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
	],
	disallowedTagsMode: 'discard',
	transformTags: { ol: keepListStart },
	allowedAttributes: {
		a: ['href', 'title', 'name'],
		img: ['src', 'srcset', 'alt', 'width', 'height', 'loading'],
		ol: ['start'],
		td: ['colspan', 'rowspan', 'align', 'valign', 'bgcolor', 'width', 'height'],
		th: ['colspan', 'rowspan', 'align', 'valign', 'bgcolor', 'width', 'height'],
		table: ['width', 'cellspacing', 'cellpadding', 'border', 'align', 'bgcolor'],
		tr: ['align', 'valign', 'bgcolor'],
		'*': ['style', 'class', 'dir'],
	},
	// `cid:` and `data:` permitted on images so inline attachments and
	// tracking-pixel substitutes render; explicitly excluded from <a href>.
	allowedSchemes: ['http', 'https', 'mailto', 'tel'],
	allowedSchemesByTag: {
		img: ['http', 'https', 'cid', 'data'],
		picture: ['http', 'https', 'cid', 'data'],
	},
	allowedSchemesAppliedToAttributes: ['href', 'src', 'srcset'],
	allowProtocolRelative: false,
	allowedStyles: { '*': STYLE_PROPERTY_PATTERNS },
	// Defense-in-depth: kill `<base>` and `<meta>` (incl. refresh) even
	// though they're already absent from allowedTags — keeps intent
	// explicit for future maintainers reading this config.
	//
	// A dropped tag still leaves its text behind unless it is listed here. A
	// mail's `<title>` is its subject, which would open the body as a stray line.
	nonTextTags: ['style', 'script', 'textarea', 'option', 'noscript', 'title'],
	// Don't escape entities inside text — sanitize-html's default behaviour
	// of replacing `&` with `&amp;` would corrupt URL-encoded characters
	// in legitimate <a href> values.
	parser: { decodeEntities: true },
};
