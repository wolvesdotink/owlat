/**
 * How large an email is as delivered, and what that means in Gmail, which clips
 * a message above a limit. Apart from the other checks and with every catalog key
 * spelled out, because the transactional editor needs this one alone: neither
 * their code nor their texts load with it.
 */
import type { LocalizedText } from '~/utils/localizedText';
import type { ScannedHtml } from './scanHtml';
import { GMAIL_CLIP_BYTES, GMAIL_CLIP_WARNING_BYTES, type PresendCheck } from './types';

// What the send path adds to the stored HTML (`delivery/sendComposition/
// transform.ts`): the footer and the view-in-browser line with their signed
// URLs, the tracking pixel, and every web link rewritten to a signed tracking
// redirect that carries the target base64url-encoded. Estimated from the markup
// that transform writes, rounded up.
const FOOTER_BYTES = 1700;
// The line and, for an email without a preheader, the hidden preview text and
// filler that go ahead of it.
const VIEW_IN_BROWSER_BYTES = 2200;
// Two pictures: one for Outlook on Windows, one for everyone else.
const PIXEL_BYTES = 650;
const TRACKED_LINK_OVERHEAD_BYTES = 130;

/** The stored HTML's size plus what the send path adds to every campaign copy. */
export function estimateDeliveredBytes(scanned: ScannedHtml): number {
	let bytes = scanned.bytes + VIEW_IN_BROWSER_BYTES + PIXEL_BYTES + FOOTER_BYTES;
	for (const href of [...scanned.links.map((link) => link.href), ...scanned.outlookLinks]) {
		if (!/^https?:\/\//i.test(href.trim())) continue;
		bytes += TRACKED_LINK_OVERHEAD_BYTES + Math.ceil(href.length / 3);
	}
	return bytes;
}

/** What a transactional email stores of itself, as its latest save rendered it. */
export interface StoredTransactionalHtml {
	htmlContent?: string;
	/** JSON: language to `{ htmlContent, subject }`. */
	htmlTranslations?: string;
	/** The unsubscribe footer is the one thing a transactional send adds. */
	showUnsubscribe?: boolean;
}

function translatedHtml(json: string | undefined): string[] {
	let translations: unknown;
	try {
		translations = JSON.parse(json || '{}');
	} catch {
		// Unreadable translations are never sent: the default language is.
		return [];
	}
	return Object.values(translations ?? {}).flatMap((translation: unknown) =>
		typeof translation === 'object' &&
		translation !== null &&
		'htmlContent' in translation &&
		typeof translation.htmlContent === 'string'
			? [translation.htmlContent]
			: []
	);
}

/** A transactional body's size plus what its send adds. */
export function transactionalBytes(bodyBytes: number, showUnsubscribe: boolean): number {
	return bodyBytes + (showUnsubscribe ? FOOTER_BYTES : 0);
}

/**
 * The size of a transactional email in its largest language. The stored HTML
 * holds a repeated Block once and every conditional Block, so a send with a
 * long list is larger than this and one that hides Blocks is smaller.
 */
export function estimateTransactionalBytes(email: StoredTransactionalHtml): number {
	const bodies = [email.htmlContent ?? '', ...translatedHtml(email.htmlTranslations)];
	const encoder = new TextEncoder();
	const largest = Math.max(...bodies.map((html) => encoder.encode(html).length));
	return transactionalBytes(largest, email.showUnsubscribe === true);
}

const kb = (bytes: number) => Math.round(bytes / 1024);

/** The verdict on an email of this size, `hasFooter` when the send adds the unsubscribe footer. */
export function sizeVerdict(
	bytes: number,
	hasFooter = true
): Pick<PresendCheck, 'status' | 'summary'> {
	const params = { size: kb(bytes), limit: kb(GMAIL_CLIP_BYTES) };
	const summary: LocalizedText =
		bytes > GMAIL_CLIP_BYTES
			? {
					key: hasFooter
						? 'components.campaigns.presendChecks.size.clipped'
						: 'components.campaigns.presendChecks.size.clippedNoFooter',
					params,
				}
			: bytes >= GMAIL_CLIP_WARNING_BYTES
				? { key: 'components.campaigns.presendChecks.size.near', params }
				: { key: 'components.campaigns.presendChecks.size.pass', params };
	return { status: bytes >= GMAIL_CLIP_WARNING_BYTES ? 'warning' : 'pass', summary };
}
