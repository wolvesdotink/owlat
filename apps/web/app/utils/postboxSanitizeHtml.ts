/**
 * Sanitize user-authored Postbox HTML for safe rendering with `v-html`.
 *
 * Saved-reply bodies and signatures are sanitized on save in the Convex
 * mutations (`mail/savedReplies.ts`, `mail/signatures.ts`), but the settings
 * previews render the stored value directly into the page — outside the reader
 * iframe that defends inbound mail. Any row written before save-time
 * sanitization landed, or by any path that bypasses those mutations, would
 * otherwise execute in the app origin. Sanitizing again at the render boundary
 * makes these previews safe regardless of how the stored HTML got there.
 *
 * Both allowlists are the one a mail is sent with (`@owlat/email-renderer`), so
 * the page shows what the recipient gets. Received mail in the reader has its
 * own (`@owlat/shared/postboxSanitize`).
 */

import sanitizeHtml from 'sanitize-html';
import {
	PERSONAL_HTML_SANITIZE_CONFIG,
	sanitizePersonalHtml,
} from '@owlat/email-renderer/personal-html';
import { SELECTED_QUOTE_CLASS } from './answerMode';

/** Run user-authored Postbox HTML through the allowlist it is sent with. */
export function sanitizePostboxHtml(html: string): string {
	return sanitizePersonalHtml(html);
}

/**
 * The composer's variant, applied to every value the Postbox editor writes into
 * its `contenteditable` (mount and external model writes such as draft
 * hydration). On top it keeps only the marks the composer itself makes, which
 * the send resolves or drops: the `data-inline-cid` marker of a pasted inline
 * image, the `blob:` preview an older draft saved it with (the editor fills in a
 * working src after the write), the `target` / `rel` pair the link command sets,
 * the `data-postbox-signature` marker the signature picker swaps, and the class
 * of a quoted passage.
 */
const POSTBOX_COMPOSER_SANITIZE_CONFIG: sanitizeHtml.IOptions = {
	...PERSONAL_HTML_SANITIZE_CONFIG,
	allowedAttributes: {
		...PERSONAL_HTML_SANITIZE_CONFIG.allowedAttributes,
		a: [...PERSONAL_HTML_SANITIZE_CONFIG.allowedAttributes.a, 'target', 'rel'],
		img: [...PERSONAL_HTML_SANITIZE_CONFIG.allowedAttributes.img, 'data-inline-cid'],
		div: [...PERSONAL_HTML_SANITIZE_CONFIG.allowedAttributes.div, 'data-postbox-signature'],
	},
	allowedClasses: {
		...PERSONAL_HTML_SANITIZE_CONFIG.allowedClasses,
		div: [SELECTED_QUOTE_CLASS],
	},
	allowedSchemesByTag: {
		...PERSONAL_HTML_SANITIZE_CONFIG.allowedSchemesByTag,
		img: [...PERSONAL_HTML_SANITIZE_CONFIG.allowedSchemesByTag.img, 'blob'],
	},
};

/** Run HTML bound for the Postbox composer's `contenteditable` through its allowlist. */
export function sanitizePostboxComposerHtml(html: string): string {
	return sanitizeHtml(html, POSTBOX_COMPOSER_SANITIZE_CONFIG);
}
