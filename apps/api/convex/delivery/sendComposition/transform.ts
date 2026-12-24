'use node';

import { createHmac } from 'node:crypto';
import { getPreheaderHtml } from '@owlat/email-renderer/preheader';
import { renderSendSection, type SendSectionLayout } from '@owlat/email-renderer/send-section';
import { DEFAULT_EMAIL_BASE_WIDTH, DEFAULT_EMAIL_THEME } from '@owlat/shared/emailDefaults';
import { htmlToPlainText } from '@owlat/shared/html';
import { parse, parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5';
import { getOptional } from '../../lib/env';
import { footerHtml, viewInBrowserHtml } from './footer';
import { isOwnSubscriptionLink } from './ownLinks';
import { encodeTrackedTarget, trackedLinkPath, trackedLinkSigningInput } from './trackingUrl';

/**
 * Send composition (module) — transform half.
 *
 * Single DOM-pass injection of campaign-time transformations onto the
 * personalized HTML body. Runs in Node because it signs tracked links with
 * `node:crypto`.
 *
 * Each per-kind composer in `sendComposition/<kind>/` declares the
 * `TransformConfig` for its kind (or returns `null` for kinds that ship
 * unmodified HTML). The worker applies whatever config the composer hands
 * it; the worker is policy-agnostic.
 */

export interface TransformConfig {
	/** Branded tracking host the click handler hangs off (defaults to convex
	 * site URL). The composer derives this from `trackingBaseUrl` and writes
	 * it into both halves of the tracked-link config. */
	trackedLinkBase?: { siteUrl: string; emailSendId: string };
	/** Full tracking pixel URL, ready to drop into the `<img src>`. */
	trackingPixelUrl?: string;
	/** Pre-built `/unsubscribe?token=...` URL (composer signs the token). */
	unsubscribeUrl?: string;
	/** Pre-built `/preferences?token=...` URL (composer signs the token). */
	preferenceUrl?: string;
	/** Pre-built `/archive?token=...` URL. */
	viewInBrowserUrl?: string;
	/** The language the body is in; picks the footer's link labels. */
	footerLanguage?: string;
	/** The sender's company name and postal address, shown in the footer. */
	senderAddress?: string;
}

type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

/** Every element below `root`, in document order, `<template>` content included. */
function elementsOf(root: ParentNode): Element[] {
	const found: Element[] = [];
	// An explicit stack: a stored body can nest deeper than the call stack.
	const pending: ParentNode[] = [root];
	for (let node = pending.pop(); node; node = pending.pop()) {
		if ('tagName' in node) found.push(node);
		const children = 'content' in node ? node.content.childNodes : node.childNodes;
		for (let i = children.length - 1; i >= 0; i--) {
			const child = children[i];
			if (child && 'childNodes' in child) pending.push(child);
		}
	}
	return found;
}

function insertHtml(target: ParentNode, index: number, html: string): void {
	const nodes = parseFragment(html).childNodes;
	for (const node of nodes) node.parentNode = target;
	target.childNodes.splice(index, 0, ...nodes);
}

/**
 * The index just after the hidden elements `body` opens with: the preheader
 * and its filler, or 0 without them. Stored HTML carries no marker for them, so
 * they are told by not being displayed, whatever else their style holds. A
 * comment after the last one stays with the content, because an Outlook
 * conditional comment may open a table there.
 */
function preheaderEnd(body: ParentNode): number {
	let end = 0;
	for (const [index, node] of body.childNodes.entries()) {
		if ('tagName' in node) {
			if (!/(?:^|;)\s*display\s*:\s*none\b/i.test(attribute(node, 'style'))) break;
			end = index + 1;
		} else if ('value' in node && node.value.trim()) {
			break;
		}
	}
	return end;
}

function attribute(element: Element | undefined, name: string): string {
	return element?.attrs.find((attr) => attr.name === name)?.value ?? '';
}

/** The value of one `style` declaration, or `undefined` without it. */
function styleValue(element: Element | undefined, property: string): string | undefined {
	const declaration = new RegExp(`(?:^|;)\\s*${property}\\s*:([^;]+)`, 'i');
	return declaration.exec(attribute(element, 'style'))?.[1]?.trim();
}

/**
 * The look of the email, read off its own HTML: the stored body may have been
 * rendered with an older brand kit than today's, and its sections must match
 * it. Every version of the renderer writes the page background on `<body>`,
 * the content width on `.owlat-wrap`, and the theme's font on the cell around
 * the first block. What is missing gets the renderer's default.
 */
function emailLayout(body: ParentNode): SendSectionLayout {
	const elements = elementsOf(body);
	const wrap = elements.find((element) =>
		attribute(element, 'class').split(/\s+/).includes('owlat-wrap')
	);
	const cell = elements.find(
		(element) => element.tagName === 'td' && styleValue(element, 'font-family')
	);
	const background = 'tagName' in body ? styleValue(body, 'background-color') : undefined;
	return {
		width: Number.parseInt(styleValue(wrap, 'max-width') ?? '', 10) || DEFAULT_EMAIL_BASE_WIDTH,
		fontFamily: styleValue(cell, 'font-family') ?? DEFAULT_EMAIL_THEME.fontFamily,
		backgroundColor: background ?? DEFAULT_EMAIL_THEME.backgroundColor,
	};
}

/** Longer than the preview any common inbox shows next to a subject. */
const PREVIEW_CHARS = 150;

/** A preheader holding the text `body` opens with; empty for a body without text. */
function openingTextPreheader(body: ParentNode): string {
	// The text conversion joins neighbouring table cells, such as menu links.
	const html = serialize(body).replace(/<\/t[dh]>/g, ' $&');
	const text = htmlToPlainText(html, { preserveBreaks: true }).replace(/\s+/g, ' ');
	// By code point, so the cut cannot split an emoji.
	return getPreheaderHtml([...text].slice(0, PREVIEW_CHARS).join(''));
}

/**
 * Inject view-in-browser, footer, link-tracking, and tracking-pixel content
 * onto the HTML body in a single parse.
 *
 * Order of operations (load-bearing):
 *   1. View-in-browser link inserted at the top of the body, after the hidden
 *      preheader: an inbox builds its preview from the first text it finds
 *   2. Footer appended to body (before wrapping, which must see its
 *      `data-no-track` anchors to leave them alone)
 *   3. Link wrapping (skips data-no-track, mailto:, tel:, #anchors,
 *      javascript:, already-tracked /t/c/, and this instance's own
 *      unsubscribe and preference links)
 *   4. Tracking pixel appended to body
 */
export function transformHtml(html: string, config: TransformConfig): string {
	const document = parse(html);
	// The parser adds a missing `<body>`; only a frameset document has none.
	const target: ParentNode =
		elementsOf(document).find((element) => element.tagName === 'body') ?? document;

	const { viewInBrowserUrl, unsubscribeUrl, preferenceUrl, footerLanguage: language } = config;
	const layout = emailLayout(target);

	// 0. Inject "View in browser" link at top of email
	if (viewInBrowserUrl) {
		const viewInBrowser = renderSendSection(
			layout,
			{ fontSize: 11, padding: '8px 24px' },
			(color) => viewInBrowserHtml(viewInBrowserUrl, language, color)
		);
		const end = preheaderEnd(target);
		// Without a preheader the link would be the preview, so the body's own
		// opening text goes ahead of it.
		const preheader = end === 0 ? openingTextPreheader(target) : '';
		insertHtml(target, end, preheader + viewInBrowser);
	}

	// 1. Inject the unsubscribe footer (see `footer.ts`).
	if (unsubscribeUrl && preferenceUrl) {
		const { senderAddress } = config;
		const footer = renderSendSection(
			layout,
			{ fontSize: 12, padding: '16px 24px', ruleAbove: { spacing: 32 } },
			(color) => footerHtml({ unsubscribeUrl, preferenceUrl, language, senderAddress }, color)
		);
		insertHtml(target, target.childNodes.length, footer);
	}

	// 2. Wrap trackable links. Footer and view-in-browser anchors opt out.
	if (config.trackedLinkBase) {
		const { siteUrl, emailSendId } = config.trackedLinkBase;
		// Secret used to HMAC-bind each redirect target to its emailSendId so the
		// click handler can't be turned into an open redirect (a recipient
		// swapping the encoded-URL segment for an arbitrary host). Reuse the
		// public-link signing secret. If it is somehow unset we leave links
		// untracked rather than emit an unsigned (forgeable) tracking URL.
		const trackingSecret = getOptional('UNSUBSCRIBE_SECRET');
		// Read from the environment rather than the envelope so a seed shadow
		// copy, which carries no `siteUrl`, wraps exactly the links its real send
		// wraps.
		const ownOrigins = {
			siteUrl: getOptional('SITE_URL'),
			convexSiteUrl: getOptional('CONVEX_SITE_URL'),
		};
		// An SVG link can carry both `href` and `xlink:href`; each is a target.
		const hrefs = elementsOf(document)
			.filter(({ tagName }) => tagName === 'a')
			.filter(({ attrs }) => !attrs.some((attr) => attr.name === 'data-no-track'))
			.flatMap(({ attrs }) => attrs.filter((attr) => attr.name === 'href'));
		for (const hrefAttr of hrefs) {
			const href = hrefAttr.value;
			if (!href) continue;

			const lowerUrl = href.toLowerCase();

			// Skip non-trackable links
			if (
				lowerUrl.startsWith('mailto:') ||
				lowerUrl.startsWith('tel:') ||
				lowerUrl.startsWith('#') ||
				lowerUrl.startsWith('javascript:') ||
				lowerUrl.includes('/t/c/')
			) {
				continue;
			}

			// An unsubscribe or preference link the author wrote into the body
			// (or `{{unsubscribe_link}}`) opts out like the footer's: see footer.ts.
			if (isOwnSubscriptionLink(href, ownOrigins)) continue;

			if (!trackingSecret) continue; // no secret → leave the link untracked

			// `/t/c/{id}/{encodedUrl}/{sig}`: the signature binds the target to
			// this send, and the click handler (`trackingHttp.ts`) rejects any
			// tampered or unsigned segment, which closes the open-redirect vector.
			// The codec and the signing input are shared with that handler.
			const encodedUrl = encodeTrackedTarget(href);
			const sig = createHmac('sha256', trackingSecret)
				.update(trackedLinkSigningInput(emailSendId, encodedUrl))
				.digest('base64url');
			hrefAttr.value = trackedLinkPath(siteUrl, emailSendId, encodedUrl, sig);
		}
	}

	// The marker only steers this pass; it is stripped whether or not the
	// message is tracked.
	for (const element of elementsOf(document)) {
		element.attrs = element.attrs.filter((attr) => attr.name !== 'data-no-track');
	}

	// 3. Inject tracking pixel last (after all content)
	if (config.trackingPixelUrl) {
		const trackingPixelHtml = `<img src="${config.trackingPixelUrl}" width="1" height="1" alt="" style="display:none;width:1px;height:1px;border:0;" />`;
		insertHtml(target, target.childNodes.length, trackingPixelHtml);
	}

	return serialize(document);
}
