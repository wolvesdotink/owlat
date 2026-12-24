import { describe, expect, it } from 'vitest';
import { parseMessage } from '@owlat/mail-message';
import { prepareSubmittedMessage } from '../submittedMessage.js';

const NOW = new Date('2026-01-02T03:04:05Z');
const prepare = (message: string | Buffer) =>
	prepareSubmittedMessage(Buffer.from(message as string), 'abc', NOW);

function sent(message: string | Buffer): string {
	const prepared = prepare(message);
	if (!prepared.ok) throw new Error(prepared.error);
	return prepared.bytes.toString('latin1');
}

const HEAD =
	'From: a@example.com\r\nTo: b@example.org\r\nMessage-ID: <1@example.com>\r\nDate: x\r\n';

describe('prepareSubmittedMessage', () => {
	it('leaves a 7-bit message as the client wrote it', () => {
		const message = `${HEAD}Subject: a\r\n folded\r\nX-Mailer: m\r\n\r\nhi\r\n`;
		expect(sent(message)).toBe(message);
	});

	it('withholds the fields that are not the recipient’s to see or the client’s to set', () => {
		const withheld = [
			'Bcc: secret@example.net,\r\n secret2@example.net',
			'BCC : secret@example.net',
			'Resent-Bcc: secret@example.net',
			'Return-Path: <x@example.net>',
			'Sender: ceo@example.net',
			'X-Owlat-Org-Id: other',
			'CFBL-Address: x@example.net',
			'not a field',
		];
		expect(sent(`${withheld.join('\r\n')}\r\n${HEAD}\r\nBcc: in the body\r\n`)).toBe(
			`${HEAD}\r\nBcc: in the body\r\n`
		);
	});

	it('adds what a message cannot go out without, the same for every retry', () => {
		const message = 'From: a@example.com\r\nBcc: c@example.net\r\n\r\nhi';
		expect(sent(message)).toBe(
			'Message-ID: <abc@example.com>\r\nDate: Fri, 02 Jan 2026 03:04:05 +0000\r\n' +
				'To: undisclosed-recipients:;\r\nFrom: a@example.com\r\n\r\nhi'
		);
	});

	it('takes a message that is only a header', () => {
		expect(sent(HEAD)).toBe(`${HEAD}\r\n`);
	});

	it('ends every line with CRLF, which is what DKIM signs and the wire carries', () => {
		expect(sent(`${HEAD}\r\n`.replace(/\r/g, '') + 'one\rtwo\nthree\r\n')).toBe(
			`${HEAD}\r\none\r\ntwo\r\nthree\r\n`
		);
	});

	it('encodes 8-bit header values and bodies, in any charset', () => {
		const latin1 = Buffer.concat([
			Buffer.from(
				`${HEAD}Reply-To: "Jörg, Ä" <j@example.com>\r\nSubject: Grüße\r\n` +
					'Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n' +
					'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\nä = b\r\nzwei\r\n' +
					'--b\r\nContent-Type: text/html; charset=iso-8859-1\r\n\r\n'
			),
			Buffer.from('<p>ö</p>\r\n--b--\r\n', 'latin1'),
		]);
		const out = sent(latin1);
		expect(out).not.toMatch(/[\x80-\xff]/);
		expect(out).not.toMatch(/8bit/);
		const parsed = parseMessage(out);
		expect(parsed.subject).toBe('Grüße');
		expect(parsed.replyTo).toMatchObject({
			value: [{ name: 'Jörg, Ä', address: 'j@example.com' }],
		});
		expect(parsed.text).toBe('ä = b\nzwei');
		expect(parsed.html).toBe('<p>ö</p>');
	});

	it('breaks a body line no server has to accept', () => {
		const out = sent(`${HEAD}\r\n${'a'.repeat(3000)}`);
		expect(Math.max(...out.split('\r\n').map((line) => line.length))).toBeLessThanOrEqual(998);
		expect(parseMessage(out).text).toBe('a'.repeat(3000));
	});

	it('does not touch what a signature covers', () => {
		const signed =
			`${HEAD}Content-Type: multipart/signed; boundary=s\r\n\r\n--s\r\n` +
			'Content-Type: text/plain\r\n\r\nä\r\n--s\r\nContent-Type: application/pgp-signature\r\n\r\nx\r\n--s--\r\n';
		expect(sent(signed)).toBe(Buffer.from(signed).toString('latin1'));
	});

	it.each([
		['no From', 'To: b@example.org\r\n\r\nhi'],
		['two From fields', 'From: a@example.com\r\nFrom : c@example.com\r\n\r\nhi'],
		['two From addresses', 'From: a@example.com, c@example.com\r\n\r\nhi'],
	])('refuses %s', (_label, message) => {
		expect(prepare(message)).toMatchObject({ ok: false, error: expect.stringContaining('From') });
	});

	it('lists everything but the text bodies as files, decoded', () => {
		const message =
			`${HEAD}Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n` +
			'--b\r\nContent-Type: text/plain; name=a.txt\r\nContent-Transfer-Encoding: base64\r\n\r\nYWJj\r\n' +
			'--b\r\nContent-Type: application/octet-stream\r\n\r\nMZ\r\n--b--\r\n';
		const prepared = prepare(message);
		const files = prepared.ok ? [...prepared.files()] : [];
		expect(files.map((file) => [file.filename, file.bytes.toString()])).toEqual([
			['a.txt', 'abc'],
			['', 'MZ'],
		]);
	});
});
