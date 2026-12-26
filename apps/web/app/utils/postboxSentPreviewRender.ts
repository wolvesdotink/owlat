/**
 * "Preview as sent": rendering the parts.
 *
 * The outbound builder derives a `text/plain` alternative the sender never
 * sees, and for a block-built message it is often nothing like the design.
 * Terminal clients, screen readers and every "show original" pane get whatever
 * `resolvePlainText` produced, sight unseen. This shows all three parts side by
 * side, derived through the SAME `renderDraftBodies` the dispatch action calls
 * (`@owlat/email-renderer`), so what the preview claims and what leaves the
 * building cannot drift.
 *
 * It brings the whole renderer with it: load it with `loadPostboxRenderer`,
 * never with a static import. Module scope: no Vue, no Convex.
 */

import { renderDraftBodies, type DraftBodySource } from '@owlat/email-renderer';
import { resolveInlineImageSrcs } from '@owlat/shared/inlineImages';
import { INLINE_CONTENT_ID_SUFFIX } from './postboxInlineImageSrc';

export interface SentPreview {
	/** The rendered HTML part, as a full document. */
	html: string;
	/** The same source rendered dark — what a dark-mode client shows. */
	dark: string;
	/** The REAL text/plain alternative that ships beside the HTML. */
	text: string;
}

/** What the instance decides about the rendering. */
export interface SentPreviewSettings {
	/** The address this instance is reached at, which stands for the server's SITE_URL. */
	assetBaseUrl: string | undefined;
	/** The brand kit's light-only setting; a design follows it. */
	isLightOnly: boolean;
}

/**
 * The three renderings of one draft. Blocks and HTML both flow through the
 * shared derivation, so simple-mode and designer drafts are previewed the same
 * way they are sent.
 *
 * A pasted image is `<img data-inline-cid="X">` in the body with no src.
 * The send path points it at `cid:X`, which a browser cannot load, so the
 * preview points it at the URL the editor shows the draft's part from
 * (`inlineImageUrl`) instead, at the same step. One without a URL yet keeps no
 * src. The plain-text part carries no images, so it is the same either way.
 *
 */
export function buildSentPreview(
	draft: DraftBodySource,
	settings: SentPreviewSettings,
	inlineImageUrl: (contentId: string) => string | undefined = () => undefined
): SentPreview {
	const source = draft.bodyHtml
		? { ...draft, bodyHtml: resolveInlineImageSrcs(draft.bodyHtml, inlineImageUrl) }
		: draft;
	const light = renderDraftBodies(source, settings);
	const dark = renderDraftBodies(source, { ...settings, darkMode: true });
	const shown = (html: string) => showDesignImages(html, inlineImageUrl);
	return { html: shown(light.html), dark: shown(dark.html), text: light.text };
}

/**
 * The same images inside a design. Its Blocks name them as the mail does
 * (`cid:X`), so the renderer keeps the reference and the rendered document is
 * the place to change it.
 */
function showDesignImages(
	html: string,
	inlineImageUrl: (contentId: string) => string | undefined
): string {
	const marked = html.replace(/(<img\b[^>]*?)\ssrc="cid:([^"]+)"/gi, (image, start, contentId) =>
		String(contentId).endsWith(INLINE_CONTENT_ID_SUFFIX)
			? `${start} data-inline-cid="${contentId}"`
			: image
	);
	return resolveInlineImageSrcs(marked, inlineImageUrl);
}
