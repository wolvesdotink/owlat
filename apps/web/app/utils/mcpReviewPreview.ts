/**
 * The document an AI client's send previews in its approval card: the HTML
 * part as it goes out. It runs through the allowlist a person's mail is sent
 * with, so it shows the styling the recipient gets, and no script, `<style>`,
 * `<meta>` refresh or form. The client wrote it, so the reader's no-network
 * policy applies on top: neither a remote image nor a font loads while the owner
 * looks. The card frames it with `sandbox=""`.
 *
 * The preview keeps inline styles, so text the sender made tiny or the colour
 * of the page looks that way here too. The card lists every link's real target
 * beside it, because a preview shows a link's text, not where it goes.
 *
 * Nothing in the preview can navigate: `sandbox=""` and the CSP still let a
 * click follow a link inside the frame, which would reach the sender's server
 * before the owner approved anything. So the preview's allowlist keeps no
 * `href` (the one for sent mail allows no other navigating attribute), and the
 * anchor keeps its look through `data-owlat-link`. `form-action 'none'` is a
 * second guard; browsers never shipped a CSP directive for link navigation.
 */

import sanitizeHtml from 'sanitize-html';
import { PERSONAL_HTML_SANITIZE_CONFIG } from '@owlat/email-renderer/personal-html';
import { buildBaseStyle } from '~/utils/postboxBaseStyle';
import { POSTBOX_SRCDOC_HEAD } from '~/utils/postboxBodyPlaceholder';

const PREVIEW_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none';">`;

/** A link without `href` loses the browser's link underline; this puts it back. */
const LINK_STYLE = '<style>a[data-owlat-link]{text-decoration:underline;cursor:default;}</style>';

const PREVIEW_SANITIZE_CONFIG: sanitizeHtml.IOptions = {
	...PERSONAL_HTML_SANITIZE_CONFIG,
	allowedAttributes: {
		...PERSONAL_HTML_SANITIZE_CONFIG.allowedAttributes,
		a: ['title', 'name', 'data-owlat-link'],
	},
	transformTags: {
		...PERSONAL_HTML_SANITIZE_CONFIG.transformTags,
		a: (tagName, attribs) => ({
			tagName,
			attribs: 'href' in attribs ? { ...attribs, 'data-owlat-link': '' } : attribs,
		}),
	},
};

export function mcpReviewPreviewSrcdoc(html: string): string {
	return `${POSTBOX_SRCDOC_HEAD}${PREVIEW_CSP}${buildBaseStyle('light')}${LINK_STYLE}</head><body>${sanitizeHtml(html, PREVIEW_SANITIZE_CONFIG)}</body></html>`;
}
