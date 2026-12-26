/**
 * composeDraft inline-image (multipart/related) coverage.
 *
 * The Postbox Simple composer embeds pasted/dropped images in the body as
 * `cid:` references and uploads their bytes as INLINE draft attachments
 * (isInline + Content-ID). Those inline parts must ship in a multipart/related
 * alongside the HTML that references them — NOT as ordinary attachments — so
 * mail clients resolve the `cid:` src and render the image in place. File
 * attachments stay in the outer multipart/mixed.
 */

import { describe, it, expect } from 'vitest';
import { composeDraft, type DraftRow } from '../rfc822';

function makeDraft(overrides: Partial<DraftRow> = {}): DraftRow {
	return {
		_id: 'draft1' as DraftRow['_id'],
		mailboxId: 'mailbox1' as DraftRow['mailboxId'],
		toAddresses: ['rcpt@example.com'],
		ccAddresses: [],
		bccAddresses: [],
		fromAddress: 'sender@owlat.test',
		subject: 'With a picture',
		bodyHtml: '<p>See <img src="cid:pic-1"></p>',
		bodyText: 'See [image]',
		state: 'pending_send',
		attachments: [],
		...overrides,
	};
}

const PNG = Buffer.from('\x89PNG\r\n\x1a\n_fake_png_bytes_', 'latin1');

/** The media type of every part in document order, multiparts included. */
function mediaTypes(eml: string): string[] {
	return [...eml.matchAll(/^Content-Type: ([^;\r]+(?:; type="[^"]+")?)/gm)].map((m) => m[1]!);
}

describe('composeDraft inline images (multipart/related, RFC 2387)', () => {
	it('emits a multipart/related with the inline part carrying a matching Content-ID', () => {
		const raw = composeDraft(
			makeDraft(),
			[
				{
					filename: 'pic.png',
					contentType: 'image/png',
					isInline: true,
					contentId: 'pic-1',
					data: PNG,
				},
			],
			{ messageId: '<id@owlat.test>' }
		);
		const eml = raw.toString('utf-8');

		// A client that shows the text part must not be offered the image with it, so
		// the related part holds the HTML and its images only.
		expect(mediaTypes(eml)).toEqual([
			'multipart/alternative',
			'text/plain',
			'multipart/related; type="text/html"',
			'text/html',
			'image/png',
		]);
		expect(eml).toContain('Content-ID: <pic-1>');
		expect(eml).toContain('Content-Disposition: inline; filename="pic.png"');
		// The body still references the image by cid.
		expect(eml).toContain('cid:pic-1');
		// An embedded image is NOT a file attachment: no mixed wrapper, no
		// attachment disposition when it is the only part.
		expect(eml).not.toContain('multipart/mixed');
		expect(eml).not.toContain('Content-Disposition: attachment');
	});

	it('nests the related body inside multipart/mixed when a file attachment is also present', () => {
		const raw = composeDraft(
			makeDraft(),
			[
				{
					filename: 'pic.png',
					contentType: 'image/png',
					isInline: true,
					contentId: 'pic-1',
					data: PNG,
				},
				{
					filename: 'report.pdf',
					contentType: 'application/pdf',
					isInline: false,
					data: Buffer.from('%PDF-1.4'),
				},
			],
			{ messageId: '<id@owlat.test>' }
		);
		const eml = raw.toString('utf-8');

		// The related (with the inline image) comes before the attached file part.
		expect(mediaTypes(eml)).toEqual([
			'multipart/mixed',
			'multipart/alternative',
			'text/plain',
			'multipart/related; type="text/html"',
			'text/html',
			'image/png',
			'application/pdf',
		]);
		expect(eml).toContain('Content-Disposition: inline; filename="pic.png"');
		expect(eml).toContain('Content-Disposition: attachment; filename="report.pdf"');
		expect(eml).toContain('Content-ID: <pic-1>');
	});

	it('treats an inline part with no Content-ID as an ordinary attachment (no related wrapper)', () => {
		const raw = composeDraft(
			makeDraft({ bodyHtml: '<p>hi</p>', bodyText: 'hi' }),
			[{ filename: 'x.png', contentType: 'image/png', isInline: true, data: PNG }],
			{ messageId: '<id@owlat.test>' }
		);
		const eml = raw.toString('utf-8');
		expect(eml).not.toContain('multipart/related');
		expect(eml).toContain('Content-Type: multipart/mixed');
	});
});
