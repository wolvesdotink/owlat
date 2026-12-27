/**
 * The allowlists of mail a person writes or passes on. Such mail leaves through
 * `sanitizeRawHtml`, so they derive from its policy and say only where they
 * differ: a policy of their own would show what nobody receives. An XSS
 * boundary: every addition needs an attack case in `sanitizeRawHtml.test.ts`.
 *
 * A module of its own, because the email editor loads `sanitize.ts` with its
 * page and needs none of this.
 */

import sanitizeHtml from 'sanitize-html';
import type { IOptions } from 'sanitize-html';
import { COLORS, GRADIENT, IMAGE_URL, NAME_START, RAW_HTML_SANITIZE_CONFIG } from './rawHtmlPolicy';

/** What mail programs, Owlat too, tell a quoted or forwarded message by. */
const QUOTE_CLASSES = ['gmail_quote', 'moz-forward-container'];

/**
 * Personal mail before it is sent: signatures, saved replies, and what the
 * composer shows. The app shows it in its own page, unlike the sent mail, so it
 * takes no `id`, which could stand in for an element of the app, no class the
 * app's stylesheet could know, which could lay the text over the app, and no
 * `target` or `rel`, which could hand the app's window to the linked page. A
 * `<title>` is the subject of a mail that was pasted or received, never part of
 * its text.
 */
export const PERSONAL_HTML_SANITIZE_CONFIG = {
	...RAW_HTML_SANITIZE_CONFIG,
	allowedAttributes: {
		...RAW_HTML_SANITIZE_CONFIG.allowedAttributes,
		a: RAW_HTML_SANITIZE_CONFIG.allowedAttributes.a.filter(
			(name) => name !== 'target' && name !== 'rel'
		),
		'*': RAW_HTML_SANITIZE_CONFIG.allowedAttributes['*'].filter((name) => name !== 'id'),
	},
	allowedClasses: { '*': QUOTE_CLASSES },
	nonTextTags: [...RAW_HTML_SANITIZE_CONFIG.nonTextTags, 'title'],
} satisfies IOptions;

/** An image that is a part of the same message. */
const PART_URL = String.raw`${NAME_START}url\(\s*(?:'cid:[^\s'"()\\]+'|"cid:[^\s'"()\\]+"|cid:[^\s'"()\\]+)\s*\)`;
const IMAGE_OR_PART_VALUE = new RegExp(
	`^(?:${COLORS}|${GRADIENT}|${IMAGE_URL}|${PART_URL})+$`,
	'i'
);

/**
 * Received mail that is forwarded automatically. It is built and sent without
 * the renderer, together with its original pictures, so a picture may also be a
 * `data:` URL or a part of the message, in `<img>` and behind the text. The app
 * never shows it, so it keeps its class names.
 */
const FORWARDED_HTML_SANITIZE_CONFIG = {
	...PERSONAL_HTML_SANITIZE_CONFIG,
	allowedClasses: {},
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

/** Sanitize HTML that goes into personal mail later: a signature, or what the app shows of one. */
export const sanitizePersonalHtml = (html: string): string =>
	sanitizeHtml(html, PERSONAL_HTML_SANITIZE_CONFIG);

/** Sanitize a received message that is sent on without the renderer. */
export const sanitizeForwardedHtml = (html: string): string =>
	sanitizeHtml(html, FORWARDED_HTML_SANITIZE_CONFIG);
