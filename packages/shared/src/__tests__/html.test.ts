import { describe, expect, it, vi } from 'vitest';
import {
	escapeHtml,
	escapeHtmlWithBreaks,
	findAnchors,
	htmlToPlainText,
	replyBodyToHtml,
} from '../html';
import { htmlToPlainText as mailMessageHtmlToPlainText } from '@owlat/mail-message/text/htmlToPlainText';

describe('escapeHtml', () => {
	it('escapes all five metacharacters', () => {
		expect(escapeHtml(`<a href="x">Tom & Jerry's</a>`)).toBe(
			'&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&#39;s&lt;/a&gt;'
		);
	});
});

describe('escapeHtmlWithBreaks', () => {
	it('turns newlines into <br> after escaping', () => {
		expect(escapeHtmlWithBreaks('a < b\nc')).toBe('a &lt; b<br>c');
	});
});

describe('replyBodyToHtml', () => {
	it('wraps the escaped body in a div', () => {
		expect(replyBodyToHtml('Hi <there>')).toBe('<div>Hi &lt;there&gt;</div>');
	});

	it('gives CRLF and LF line endings one <br> each', () => {
		expect(replyBodyToHtml('one\r\ntwo\nthree')).toBe('<div>one<br>two<br>three</div>');
	});
});

describe('htmlToPlainText', () => {
	it('is the mail-message implementation, not a second copy', () => {
		expect(htmlToPlainText).toBe(mailMessageHtmlToPlainText);
	});

	it('drops style and decodes entities for API and web callers', () => {
		expect(htmlToPlainText('<style>p{color:red}</style><p>Tom &amp; Jerry</p>')).toBe(
			'Tom & Jerry'
		);
		expect(htmlToPlainText('<p>a</p><p>b</p>', { preserveBreaks: true })).toBe('a\n\nb');
	});
});

/** The characters `run` passes over with `indexOf` and with `g` patterns. */
function charactersSearched(run: () => unknown): number {
	let read = 0;
	const { indexOf } = String.prototype;
	const { exec } = RegExp.prototype;
	const spies = [
		vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (this: string, text, from) {
			const at = indexOf.call(this, text, from);
			read += (at < 0 ? this.length : at) - (from ?? 0);
			return at;
		}),
		vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, text) {
			const from = this.lastIndex;
			const match = exec.call(this, text);
			read += (match ? this.lastIndex : text.length) - from;
			return match;
		}),
	];
	try {
		run();
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
	return read;
}

describe('findAnchors', () => {
	const links = (html: string) => findAnchors(html).map(({ href, label }) => [href, label]);

	it('reads the first href of each link, quoted or bare, with the markup in it', () => {
		const html =
			'<p><a class="b" HREF = "https://a.example/?x>y" title=t><b>A</b></a>, ' +
			'<a href=\'mailto:b@example.com\'>B</A> and <a href=/c data-href="/d">C</a></p>';
		expect(links(html)).toEqual([
			['https://a.example/?x>y', '<b>A</b>'],
			['mailto:b@example.com', 'B'],
			['/c', 'C'],
		]);
		const [first] = findAnchors(html);
		expect(html.slice(first!.start, first!.end)).toMatch(/^<a class=.*<\/b><\/a>$/);
	});

	it('passes over what is no complete link and reads the one inside or after it', () => {
		expect(links('<a name="x">N</a> <abbr href="/n">n</abbr> <a href="/a">A</a>')).toEqual([
			['/a', 'A'],
		]);
		expect(links('<a href="/open <a href=/b>B</a>')).toEqual([['/b', 'B']]);
		expect(links('<a href="/a">A')).toEqual([]);
	});

	it.each([
		'<a ',
		'<a href=x ',
		'<a href=x>',
		'<a href="',
		'<a href="></a>',
		'<a href="x"',
		'<a href=\'"',
		'<a>',
		'<a>href="',
		'</a><a href',
	])('reads each character a fixed number of times on many %s', (unit) => {
		for (const end of ['', '</a>', '">x</a>']) {
			const html = unit.repeat(20_000) + end;
			const read = charactersSearched(() => findAnchors(html));
			expect(read).toBeGreaterThan(0);
			expect(read).toBeLessThanOrEqual(8 * html.length);
		}
	});
});
