/**
 * `buildRfc822` composition against the neutral `ComposeInput`, plus the
 * attachment `Buffer | base64 string` boundary the Convex send path relies on
 * (storage fetching decodes to bytes before the composer runs).
 */

import { describe, it, expect } from 'vitest';
import { buildRfc822, parseMessage } from '../src/index';
import { makeInput } from './helpers';

describe('buildRfc822 (ComposeInput)', () => {
	it('emits exactly one domain-scoped Message-ID and never leaks Bcc into headers', () => {
		const { raw } = buildRfc822(
			makeInput({ toAddresses: ['a@x.test'], bccAddresses: ['secret@y.test'] }),
			[],
			'<abc@acme.test>',
			undefined,
			undefined
		);
		const eml = raw.toString('utf-8');
		expect(eml).toMatch(/^Message-ID: <abc@acme\.test>\r\n/);
		expect((eml.match(/^Message-ID: /gm) ?? []).length).toBe(1);
		expect(eml.split('\r\n\r\n')[0]).not.toContain('secret@y.test');
	});

	it('asks for a read receipt only when the input names an address for it', () => {
		const header = (input: Parameters<typeof makeInput>[0]) =>
			buildRfc822(makeInput(input), [], '<id@owlat.test>', undefined, undefined)
				.raw.toString('utf-8')
				.split('\r\n\r\n')[0];
		expect(header({ dispositionNotificationTo: 'ada@owlat.test' })).toContain(
			'\r\nDisposition-Notification-To: ada@owlat.test\r\n'
		);
		expect(header({})).not.toContain('Disposition-Notification-To');
	});

	const composed = (
		input: Parameters<typeof makeInput>[0],
		attachments: Parameters<typeof buildRfc822>[1] = [],
		references?: string
	) => buildRfc822(makeInput(input), attachments, '<id@owlat.test>', undefined, references).raw;

	it.each([
		'Rechnung März 2026.pdf',
		"Übersicht (1) *neu* 100% 'final'.pdf",
		'契約書.pdf',
		`${'ü'.repeat(400)}.pdf`,
	])('keeps the attachment name %s in an ASCII header', (filename) => {
		const raw = composed({}, [
			{ filename, contentType: 'application/pdf', isInline: false, data: Buffer.from('x') },
		]);
		expect(raw.every((byte) => byte < 0x80)).toBe(true);
		expect(
			Math.max(
				...raw
					.toString('latin1')
					.split('\r\n')
					.map((l) => l.length)
			)
		).toBeLessThan(998);
		// The plain name stays for readers without RFC 2231.
		expect(raw.toString('latin1')).toMatch(/; filename="[\x20-\x7E]+\.pdf";\r\n filename\*/);
		expect(parseMessage(raw).attachments[0]?.filename).toBe(filename);
	});

	it('names no Bcc recipient when there is nobody else, and writes no empty To', () => {
		const header = (to: string[], cc: string[]) =>
			composed({ toAddresses: to, ccAddresses: cc, bccAddresses: ['secret@y.test'] })
				.toString('latin1')
				.split('\r\n\r\n')[0]!;
		expect(header([], [])).toContain('\r\nTo: undisclosed-recipients:;\r\n');
		expect(header([], ['c@x.test'])).not.toMatch(/^To:/m);
		expect(header([], [])).not.toContain('secret@y.test');
	});

	it('writes an internationalized domain in its ASCII form', () => {
		const raw = composed({ toAddresses: ['anna@bücher.example'] }).toString('latin1');
		expect(raw).toContain('\r\nTo: anna@xn--bcher-kva.example\r\n');
	});

	it('folds the References of a long thread below the line limit', () => {
		const ids = Array.from({ length: 40 }, (_, i) => `<${'m'.repeat(40)}${i}@example.com>`);
		const raw = composed({}, [], ids.join(' '));
		const lines = raw.toString('latin1').split('\r\n');
		expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(998);
		expect(parseMessage(raw).references).toEqual(ids);
	});

	it('never emits Content-Transfer-Encoding: 8bit', () => {
		const { raw } = buildRfc822(
			makeInput({ bodyHtml: '<p>Grüße — café ☕</p>', bodyText: undefined }),
			[],
			'<id@owlat.test>',
			undefined,
			undefined
		);
		const eml = raw.toString('utf-8');
		expect(eml).not.toContain('Content-Transfer-Encoding: 8bit');
		expect(eml).toMatch(/Content-Transfer-Encoding: (quoted-printable|base64)/);
	});

	it('treats a base64-string attachment identically to its decoded Buffer', () => {
		const bytes = Buffer.from('hello attachment payload');
		const common = {
			filename: 'note.txt',
			contentType: 'text/plain',
			isInline: false,
		};
		const fromBuffer = buildRfc822(
			makeInput(),
			[{ ...common, data: bytes }],
			'<id@owlat.test>',
			undefined,
			undefined
		).raw.toString('utf-8');
		const fromBase64 = buildRfc822(
			makeInput(),
			[{ ...common, data: bytes.toString('base64') }],
			'<id@owlat.test>',
			undefined,
			undefined
		).raw.toString('utf-8');

		// The base64 payload line must match between the two representations. Strip
		// the non-deterministic Date header and boundary tokens before comparing.
		const normalize = (eml: string) =>
			eml.replace(/^Date: .*$/m, 'Date: X').replace(/--_owlat_[0-9a-f]+/g, '--_owlat_B');
		expect(normalize(fromBase64)).toBe(normalize(fromBuffer));
		expect(fromBuffer).toContain('Content-Disposition: attachment; filename="note.txt"');
	});

	it('rejects a string attachment that is not valid base64 (raw text passed by mistake)', () => {
		expect(() =>
			buildRfc822(
				makeInput(),
				[
					{
						filename: 'note.txt',
						contentType: 'text/plain',
						isInline: false,
						data: 'this is raw text, not base64!',
					},
				],
				'<id@owlat.test>',
				undefined,
				undefined
			)
		).toThrow(/base64/);
	});
});
