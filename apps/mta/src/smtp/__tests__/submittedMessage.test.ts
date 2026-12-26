import { describe, expect, it } from 'vitest';
import { parseMessage } from '@owlat/mail-message';
import { normalizeSubmission, prepareSubmittedMessage } from '../submittedMessage.js';

const prepare = (message: string | Buffer) =>
	prepareSubmittedMessage(normalizeSubmission(Buffer.from(message as string)), 'abc');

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
			'Message-ID: <abc@example.com>\r\nTo: undisclosed-recipients:;\r\n' +
				'From: a@example.com\r\n\r\nhi'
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

	it('says how an encoded body is to be read when the client did not', () => {
		const plain = sent(`${HEAD}\r\nGrüße`);
		expect(plain).toMatch(/^MIME-Version: 1\.0\r$/m);
		expect(plain).toMatch(/^Content-Type: text\/plain; charset=utf-8\r$/m);
		expect(parseMessage(plain).text).toBe('Grüße');
		const html = sent(`${HEAD}MIME-Version: 1.0\r\nContent-Type: text/html;\r\n\r\n<p>ü</p>`);
		expect(html.match(/MIME-Version/g)).toHaveLength(1);
		expect(html).toContain('Content-Type: text/html; charset=utf-8;\r\n\r\n');
	});

	it('encodes a part without a header as the text it is', () => {
		const out = sent(
			`${HEAD}MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n` +
				'--b\r\n\r\nHallo Jörg\r\n\r\nzweiter Absatz\r\n--b--\r\n'
		);
		expect(out).not.toMatch(/[\x80-\xff]/);
		expect(out).toContain('\r\n\r\nHallo J=C3=B6rg\r\n\r\nzweiter Absatz\r\n--b--');
	});

	it('gives over-long encoded bodies shorter lines and nothing else', () => {
		const base64 = Buffer.from('x'.repeat(3001)).toString('base64');
		const qp = `${'a=3Db'.repeat(400)}=\r\nend ü`;
		const out = sent(
			`${HEAD}MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n` +
				`--b\r\nContent-Type: application/x\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64}*\r\n` +
				`--b\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${qp}\r\n--b--\r\n`
		);
		expect(Math.max(...out.split('\r\n').map((line) => line.length))).toBeLessThanOrEqual(100);
		expect(out.replace(/\r\n/g, '')).toContain(base64);
		expect(parseMessage(out).text).toBe(`${'a=b'.repeat(400)}end ü`);
	});

	it('gives a From name the quotes it needs', () => {
		const fromOf = (from: string) =>
			/^From:(.*(?:\r\n .*)*)/m.exec(sent(HEAD.replace('a@example.com', from) + '\r\n'))?.[1];
		expect(fromOf('Acme, Inc. <a@example.com>')).toBe(' "Acme, Inc." <a@example.com>');
		expect(fromOf('a@example.com <a@example.com>')).toBe(' "a@example.com" <a@example.com>');
		expect(fromOf('"Acme, Inc." <a@example.com>')).toBe(' "Acme, Inc." <a@example.com>');
		const from = parseMessage(`From:${fromOf('Müller, Inc. <a@example.com>')}\r\n\r\n`).from;
		expect(from).toMatchObject({ value: [{ name: 'Müller, Inc.', address: 'a@example.com' }] });
	});

	it.each([
		['Info <info@müller.example>', 'info@xn--mller-kva.example', 'Info'],
		['Jörg <info@müller.example>', 'info@xn--mller-kva.example', 'Jörg'],
		['Jörg, Info <jörg@example.com>', 'jörg@example.com', 'Jörg, Info'],
	])('keeps the address of From: %s', (from, address, name) => {
		const prepared = prepare(HEAD.replace('a@example.com', from) + '\r\n');
		expect(prepared).toMatchObject({ ok: true, fromAddress: address });
		const parsed = parseMessage(prepared.ok ? prepared.bytes : '').from;
		expect(parsed).toMatchObject({ value: [{ name, address }] });
	});

	it('leaves nothing but a non-ASCII mailbox unencoded in the header', () => {
		const out = sent(
			HEAD.replace('b@example.org', 'b@müller.example, Bö <c@bücher.example>') +
				'Content-Type: application/pdf; name="Jörgs Akte.pdf"; x=1\r\n' +
				'Content-Disposition: attachment; filename=Übersicht.pdf\r\n' +
				'Content-Description: Für dich\r\n\r\n%PDF-'
		);
		expect(out).not.toMatch(/[\x80-\xff]/);
		const parsed = parseMessage(out);
		expect(parsed.to).toMatchObject({
			value: [
				{ address: 'b@xn--mller-kva.example' },
				{ name: 'Bö', address: 'c@xn--bcher-kva.example' },
			],
		});
		expect(out).toContain("name*=UTF-8''J%C3%B6rgs%20Akte.pdf; x=1");
		expect(out).toContain("filename*=UTF-8''%C3%9Cbersicht.pdf");
	});

	it('never writes a message id as an encoded word', () => {
		const fieldsOf = (fields: string) =>
			sent(`From: a@example.com\r\nTo: b@example.org\r\nDate: x\r\n${fields}\r\n`);
		const kept = fieldsOf(
			'Message-ID: <1@müller.example>\r\nReferences: <ü@example.com>\r\n <2@müller.example>\r\n' +
				'In-Reply-To: <ü@example.com>\r\nContent-ID: <3@müller.example>\r\n'
		);
		expect(kept).toContain('\r\nMessage-ID: <1@xn--mller-kva.example>\r\n');
		expect(kept).toContain('\r\nReferences: <2@xn--mller-kva.example>\r\n');
		expect(kept).toContain('\r\nContent-ID: <3@xn--mller-kva.example>\r\n');
		expect(kept).not.toContain('In-Reply-To');
		expect(fieldsOf('Message-ID: <ü@example.com>\r\n')).toContain('Message-ID: <abc@example.com>');
	});

	it('writes a folded file name once', () => {
		const disposition = (parameters: string) =>
			sent(`${HEAD}Content-Disposition: attachment; ${parameters}\r\n\r\nx`);
		expect(disposition('filename="Jörgs\r\n Akte.pdf"')).toContain(
			"filename*=UTF-8''J%C3%B6rgs%20Akte.pdf\r\n"
		);
		expect(disposition(`filename="Ü.pdf"; filename*=UTF-8''%C3%9C.pdf`)).toContain(
			`filename="_.pdf"; filename*=UTF-8''%C3%9C.pdf\r\n`
		);
	});

	it('keeps every address of a long list with 8-bit names', () => {
		const names = Array.from({ length: 2000 }, (_, i) => `"Jörg \\"${i}\\"" Ä <r${i}@example.org>`);
		const out = sent(`${HEAD}Cc: ${names.join(',\r\n ')}, plain@example.org\r\n\r\n`);
		expect(out).not.toMatch(/[\x80-\xff]/);
		expect(out.match(/<r\d+@example\.org>/g)).toHaveLength(2000);
		expect(out).toContain('plain@example.org');
		const short = sent(`${HEAD}Cc: ${names[1]}, =?utf-8?q?=C3=96?= ü <x@example.org>\r\n\r\n`);
		expect(parseMessage(short).cc).toMatchObject({
			value: [
				{ name: 'Jörg "1" Ä', address: 'r1@example.org' },
				{ name: 'Ö ü', address: 'x@example.org' },
			],
		});
	});

	it('encodes a header value that mixes encoded words and 8-bit text once', () => {
		const out = sent(`${HEAD}Subject: =?utf-8?q?Gr=C3=BC=C3=9Fe?= an Jörg\r\n\r\n`);
		expect(parseMessage(out).subject).toBe('Grüße an Jörg');
	});

	it('breaks a body line no server has to accept', () => {
		const out = sent(`${HEAD}\r\n${'a'.repeat(3000)}`);
		expect(Math.max(...out.split('\r\n').map((line) => line.length))).toBeLessThanOrEqual(998);
		expect(parseMessage(out).text).toBe('a'.repeat(3000));
	});

	it('encodes a very large 8-bit text as base64', () => {
		const text = 'ä\n'.repeat(400_000);
		const out = sent(`${HEAD}\r\n${text}`);
		expect(out).toMatch(/^Content-Transfer-Encoding: base64\r$/m);
		expect(out).toMatch(/^Content-Type: text\/plain; charset=utf-8\r$/m);
		expect(parseMessage(out).text?.replace(/\r\n/g, '\n') === text).toBe(true);
	});

	it('does not touch what a signature covers', () => {
		const signed =
			`${HEAD}Content-Type: multipart/signed; boundary=s\r\n\r\n--s\r\n` +
			'Content-Type: text/plain\r\n\r\nä\r\n--s\r\nContent-Type: application/pgp-signature\r\n\r\nx\r\n--s--\r\n';
		expect(sent(signed)).toBe(Buffer.from(signed).toString('latin1'));
	});

	it('does not turn the attached messages of a digest into text', () => {
		const digest =
			`${HEAD}Content-Type: multipart/digest; boundary=d\r\n\r\n--d\r\n\r\n` +
			'From: x@example.net\r\nSubject: inner\r\n\r\nGrüße\r\n--d--\r\n';
		expect(sent(digest)).toBe(Buffer.from(digest).toString('latin1'));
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

	it('hands screening the text a mail client would show', () => {
		const html = `${Buffer.from('<p>H').toString('base64')}=\r\n${Buffer.from('i <a>').toString('base64')}`;
		const prepared = prepare(
			`${HEAD}Content-Type: multipart/mixed; boundary=b\r\n\r\n` +
				`--b\r\nContent-Type: text/html\r\nContent-Transfer-Encoding: base64\r\n\r\n${html}\r\n` +
				'--b\r\n\r\nfirst\r\n\r\nsecond\r\n--b--\r\n'
		);
		expect(prepared).toMatchObject({
			ok: true,
			html: '<p>Hi <a>',
			text: 'first\r\n\r\nsecond\nsecond',
		});
		expect(prepared.ok && [...prepared.files()]).toEqual([]);
		expect(
			prepare(`${HEAD}Content-Type: text/html\r\n\r\n<a href="https://spaß.example/">`)
		).toMatchObject({ html: '<a href="https://spaß.example/">' });
	});

	it('checks a part that only looks like it has a header both ways', () => {
		const wrap = (part: string) =>
			`${HEAD}Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n\r\n${part}\r\n--b--\r\n`;
		const file = prepare(
			wrap(
				'Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n' +
					'Content-Disposition: attachment; filename="run.exe"\r\n\r\nTVo='
			)
		);
		expect(file.ok && [...file.files()]).toEqual([
			{ filename: 'run.exe', bytes: Buffer.from('MZ') },
		]);
		const charset = prepare(
			wrap('Content-Type: text/plain; charset=utf-16le\r\n\r\nsee http://x.example')
		);
		expect(charset).toMatchObject({ text: expect.stringContaining('see http://x.example') });
		const multipart = prepare(
			wrap(
				'Content-Type: multipart/mixed; boundary=z\r\n\r\none\r\n--z\r\n\r\nx\r\n--z--\r\nzwei ü'
			)
		);
		expect(multipart).toMatchObject({ text: expect.stringMatching(/one[^]*zwei ü/) });
		expect(multipart.ok && multipart.bytes.toString('latin1')).not.toMatch(/[\x80-\xff]/);
	});

	it('finds the header after leading blank lines', () => {
		expect(sent(`\r\n\n${HEAD}\r\nhi`)).toBe(`${HEAD}\r\nhi`);
	});

	it('reads a damaged base64 file the way a mail client opens it', () => {
		const content = `${Buffer.from('MZ').toString('base64')}*\r\n!${Buffer.from('abcd').toString('base64')}`;
		const prepared = prepare(
			`${HEAD}Content-Type: application/x; name=a.bin\r\nContent-Transfer-Encoding: base64\r\n\r\n${content}`
		);
		const files = prepared.ok ? [...prepared.files()] : [];
		expect(files.map((file) => file.bytes.toString())).toEqual(['MZabcd']);
	});

	describe('files in attached messages', () => {
		const EXE =
			'Content-Type: application/x; name=run.exe\r\nContent-Transfer-Encoding: base64\r\n\r\nTVo=';
		const inner = `Subject: inner\r\nContent-Type: multipart/mixed; boundary=i\r\n\r\n--i\r\n${EXE}\r\n--i--`;
		const wrap = (type: string, part: string) =>
			`${HEAD}Content-Type: multipart/${type}; boundary=o\r\n\r\n--o\r\n${part}\r\n--o--\r\n`;
		const checked = (message: string) => {
			const prepared = prepare(message);
			if (!prepared.ok) throw new Error(prepared.error);
			return [...prepared.files()].map((file) => file.error ?? file.filename);
		};
		const base64 = (text: string) => Buffer.from(text).toString('base64');

		it.each([
			['of a digest, without a type', wrap('digest', `Content-Description: x\r\n\r\n${inner}`)],
			['of a digest, without a header', wrap('digest', `\r\n${inner}`)],
			['of a digest, with an empty type', wrap('digest', `Content-Type: ;x=y\r\n\r\n${inner}`)],
			['declared', wrap('mixed', `Content-Type: message/rfc822\r\n\r\n${inner}`)],
			[
				'declared, for UTF-8 headers',
				wrap('mixed', `Content-Type: message/global\r\n\r\n${inner}`),
			],
			[
				'in base64',
				wrap(
					'mixed',
					`Content-Type: message/rfc822\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64(`\r\n${inner}`)}`
				),
			],
			[
				'in another one',
				wrap(
					'digest',
					`Content-Description: x\r\n\r\nContent-Type: message/rfc822\r\n\r\n${inner}`
				),
			],
			['that is the whole message', `${HEAD}Content-Type: message/rfc822\r\n\r\n${inner}`],
		])('are checked: a message %s', (_label, message) => {
			expect(checked(message)).toContain('run.exe');
		});

		it('are not made up for a digest of plain texts', () => {
			expect(checked(wrap('digest', '\r\nSubject: inner\r\n\r\nhi'))).toEqual([]);
		});

		it('are refused when the parts of all messages together are too many', () => {
			const digest = (part: string) =>
				`Content-Type: multipart/digest; boundary=x\r\n\r\n${`--x\r\n${part}\r\n`.repeat(300)}--x--`;
			const attached = `Content-Type: message/rfc822\r\n\r\n${digest('Content-Type: a/b\r\n\r\nx')}`;
			const files = checked(wrap('mixed', Array(4).fill(attached).join('\r\n--o\r\n')));
			expect(files.at(-1)).toMatch(/too many/);
			expect(files.length).toBeLessThan(1010);
		});

		it('are refused when the messages are nested too deeply', () => {
			let message = 'Subject: x\r\n\r\nhi';
			for (let depth = 0; depth < 30; depth++) {
				message = `Content-Type: message/rfc822\r\n\r\n${message}`;
			}
			const files = checked(HEAD + message);
			expect(files.at(-1)).toMatch(/too deep/);
			expect(files.length).toBeLessThan(30);
		});
	});
});
