import {
	openingTextPreheader,
	preheaderEndIndex,
	withVisiblePreview,
} from '@owlat/email-renderer/preheader';
import { htmlPrintsAddress } from '@owlat/email-renderer/send-footer';
import {
	renderFooterSection,
	renderViewInBrowserSection,
	type SendSectionLayout,
} from '@owlat/email-renderer/send-section';

/** What the preview adds to a rendered email in place of the send. */
export interface SentPartsOptions {
	layout: SendSectionLayout;
	/** The language the email is in. */
	language?: string;
	showViewInBrowser: boolean;
	showFooter: boolean;
	/** The company name and postal address the footer shows. */
	senderAddress?: string;
}

/**
 * The email with the "View in browser" line and the footer a send adds, in the
 * send's order: the line's preheader must not pick up the footer's text.
 */
export function withSentParts(html: string, options: SentPartsOptions): string {
	const withLine = options.showViewInBrowser ? withViewInBrowser(html, options) : html;
	return options.showFooter ? withFooter(withLine, options) : withLine;
}

/**
 * The line goes behind the preheader, or behind the email's opening text where
 * it has none, so that an inbox does not show the line as the preview.
 */
function withViewInBrowser(source: string, { layout, language }: SentPartsOptions): string {
	const line = renderViewInBrowserSection(layout, '#', language);
	const html = withVisiblePreview(source);
	const end = preheaderEndIndex(html);
	if (end !== undefined) return html.slice(0, end) + line + html.slice(end);
	const bodyTag = /<body\b[^>]*>/i.exec(html)!;
	const start = bodyTag.index + bodyTag[0].length;
	const body = html.slice(start);
	return html.slice(0, start) + openingTextPreheader(body) + line + body;
}

function withFooter(html: string, { layout, language, senderAddress }: SentPartsOptions): string {
	const footer = renderFooterSection(layout, {
		unsubscribeUrl: '#',
		preferenceUrl: '#',
		language,
		senderAddress: htmlPrintsAddress(html, senderAddress) ? undefined : senderAddress,
	});
	const end = html.lastIndexOf('</body>');
	return html.slice(0, end) + footer + html.slice(end);
}
