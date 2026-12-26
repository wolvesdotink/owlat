/**
 * "Preview as sent": the panes, and how a rendered part is put in its frame.
 *
 * The dialog sits in the footer of every composer, so this module stays off
 * `@owlat/email-renderer`: rendering the parts is `postboxSentPreviewRender`,
 * which loads on demand (`loadPostboxRenderer`).
 *
 * Module scope: no Vue, no Convex. Pane labels are catalog KEYS resolved by the
 * component that renders them.
 */

export type SentPreviewPaneId = 'html' | 'plain' | 'dark';

/** One pane of the preview, in the order they are shown. */
export interface SentPreviewPane {
	id: SentPreviewPaneId;
	/** i18n key for the pane's tab label. */
	labelKey: string;
}

const PANE_KEY_PREFIX = 'components.postbox.postboxPreviewAsSent.panes';

export const SENT_PREVIEW_PANES: readonly SentPreviewPane[] = [
	{ id: 'html', labelKey: `${PANE_KEY_PREFIX}.html` },
	{ id: 'plain', labelKey: `${PANE_KEY_PREFIX}.plain` },
	{ id: 'dark', labelKey: `${PANE_KEY_PREFIX}.dark` },
];

/**
 * The same lockdown the reader's message iframe uses: no script, no frame, no
 * form, no fetch — only images, inline styles and fonts. The preview renders
 * the sender's OWN markup, but it is markup a pasted signature or a template
 * could have carried in from anywhere, so it gets the same sandbox rather than
 * a weaker one on the grounds of authorship. The draft's own pasted images
 * load under it: their URLs are the backend's `https:` `/sealed-blob` proxy
 * (a plain-`http:` development backend is the exception and shows them broken).
 */
const META_CSP =
	`<meta http-equiv="Content-Security-Policy" ` +
	`content="default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; font-src https: data:; upgrade-insecure-requests;">`;

/**
 * Inject the CSP meta into a rendered document's `<head>`. Falls back to
 * prefixing the whole document when the head cannot be found, which still puts
 * the policy in front of every element the parser has yet to see.
 */
export function sentPreviewSrcdoc(html: string): string {
	const headOpen = /<head\b[^>]*>/i.exec(html);
	if (!headOpen) return `${META_CSP}${html}`;
	const at = headOpen.index + headOpen[0].length;
	return `${html.slice(0, at)}${META_CSP}${html.slice(at)}`;
}

/**
 * How the plain-text pane presents an empty alternative. An empty `text/plain`
 * part is a real (and bad) outcome worth naming rather than rendering as a
 * blank pane the sender reads as "still loading".
 */
export function isEmptyPlainText(text: string): boolean {
	return text.trim().length === 0;
}
