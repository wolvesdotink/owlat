/**
 * `BODY[<part>]` on multipart mail (RFC 3501 §6.4.5): which octets each part
 * number names, and that reading a part in chunks locates the parts once.
 */

import { describe, expect, it, vi } from 'vitest';
import type * as LocateModule from '@owlat/mail-message/parse/locate';
import { partialsReachEnd, parseBodySectionItem, sectionBytes } from '../bodySection.js';

const located = vi.hoisted(() => ({ calls: 0 }));
vi.mock('@owlat/mail-message/parse/locate', async (importOriginal) => {
	const actual = await importOriginal<typeof LocateModule>();
	return {
		...actual,
		locateMimeTree: (...args: Parameters<typeof actual.locateMimeTree>) => {
			located.calls += 1;
			return actual.locateMimeTree(...args);
		},
	};
});

const crlf = (...lines: string[]): string => lines.join('\r\n');

function section(raw: Buffer, spec: string): string {
	return sectionBytes(parseBodySectionItem(`BODY.PEEK[${spec}]`)!, raw).toString('latin1');
}

const FORWARDED = crlf(
	'Subject: Forwarded',
	'Content-Type: multipart/mixed; boundary=inner',
	'',
	'--inner',
	'Content-Type: text/plain',
	'',
	'inner text',
	'--inner',
	'Content-Type: text/csv',
	'',
	'a,b',
	'--inner--'
);

const ALTERNATIVE = crlf(
	'--alt',
	'Content-Type: text/plain; charset=utf-8',
	'',
	'Hello',
	'',
	'plain',
	'--alt',
	'Content-Type: text/html; charset=utf-8',
	'',
	'<p>Hello</p>',
	'--alt--'
);

/** 1: alternative (1.1 text, 1.2 HTML), 2: base64 file, 3: forwarded message. */
const MIXED = Buffer.from(
	crlf(
		'Subject: Report',
		'Content-Type: multipart/mixed; boundary="mix"',
		'',
		'preamble',
		'--mix',
		'Content-Type: multipart/alternative; boundary="alt"',
		'',
		ALTERNATIVE,
		'--mix',
		'Content-Type: application/pdf; name=report.pdf',
		'Content-Transfer-Encoding: base64',
		'',
		'JVBERi0x',
		'--mix',
		'Content-Type: message/rfc822',
		'',
		FORWARDED,
		'--mix--',
		''
	),
	'latin1'
);

describe('BODY[<part>] on a multipart message', () => {
	it.each([
		['1', ALTERNATIVE],
		['1.1', 'Hello\r\n\r\nplain'],
		['1.2', '<p>Hello</p>'],
		// Still transfer-encoded: the client decodes it.
		['2', 'JVBERi0x'],
		['3', FORWARDED],
	])('BODY[%s] is that part and nothing else', (spec, expected) => {
		expect(section(MIXED, spec)).toBe(expected);
	});

	it('BODY[<part>.MIME] is the part header with its blank line', () => {
		expect(section(MIXED, '2.MIME')).toBe(
			'Content-Type: application/pdf; name=report.pdf\r\n' +
				'Content-Transfer-Encoding: base64\r\n\r\n'
		);
	});

	it('numbers the parts of a forwarded message and splits its header and text', () => {
		const split = FORWARDED.indexOf('\r\n\r\n') + 4;
		expect(section(MIXED, '3.HEADER')).toBe(FORWARDED.slice(0, split));
		expect(section(MIXED, '3.TEXT')).toBe(FORWARDED.slice(split));
		expect(section(MIXED, '3.1')).toBe('inner text');
		expect(section(MIXED, '3.2')).toBe('a,b');
		expect(section(MIXED, '3.2.MIME')).toBe('Content-Type: text/csv\r\n\r\n');
	});

	it.each(['0', '4', '1.3', '2.1', '3.3', '2.HEADER', '1.TEXT'])(
		'BODY[%s] names nothing and is empty',
		(spec) => {
			expect(section(MIXED, spec)).toBe('');
		}
	);

	it('leaves BODY[TEXT] the whole body', () => {
		expect(section(MIXED, 'TEXT').startsWith('preamble\r\n--mix\r\n')).toBe(true);
	});

	it('reads a part that has no header of its own', () => {
		const raw = Buffer.from(
			crlf('Content-Type: multipart/mixed; boundary=b', '', '--b', '', 'one', '', 'two', '--b--')
		);
		expect(section(raw, '1')).toBe('one\r\n\r\ntwo');
		expect(section(raw, '1.MIME')).toBe('\r\n');
	});

	it('keeps 8-bit octets and LF line endings as they were stored', () => {
		const raw = Buffer.from(
			'Content-Type: multipart/mixed; boundary=b\n\n--b\nX: 1\n\ncaf\u00e9\n\nx\n--b--\n',
			'latin1'
		);
		expect(section(raw, '1')).toBe('caf\u00e9\n\nx');
	});
});

describe('BODY[1] on a message that is not multipart', () => {
	const raw = Buffer.from('Subject: Hi\r\n\r\nHello');

	it('is the text, and there is no other part', () => {
		expect(section(raw, '1')).toBe('Hello');
		expect(section(raw, '1.MIME')).toBe('Subject: Hi\r\n\r\n');
		expect(section(raw, '2')).toBe('');
		expect(section(raw, '1.1')).toBe('');
	});
});

describe('reading one part in chunks', () => {
	it('locates the parts once for the message, and once for a forwarded one', () => {
		const raw = Buffer.from(MIXED);
		located.calls = 0;
		const chunks: string[] = [];
		for (let offset = 0; offset < 10; offset += 2) {
			const req = parseBodySectionItem(`BODY.PEEK[3.1]<${offset}.2>`)!;
			chunks.push(sectionBytes(req, raw).toString('latin1', offset, offset + 2));
			// The end is the part's end, not the message's.
			expect(partialsReachEnd([req], raw)).toBe(offset === 8);
		}
		expect(chunks.join('')).toBe('inner text');
		expect(located.calls).toBe(2);
	});

	it('stops at forwards nested deeper than real mail', () => {
		let message = 'Subject: end\r\n\r\ndeep';
		for (let i = 0; i < 40; i += 1) message = `Content-Type: message/rfc822\r\n\r\n${message}`;
		const raw = Buffer.from(message);
		const path = (depth: number) => Array.from({ length: depth }, () => '1').join('.');
		located.calls = 0;
		expect(section(raw, path(5))).toContain('deep');
		expect(section(raw, path(41))).toBe('');
		expect(located.calls).toBeLessThan(40);
	});
});
