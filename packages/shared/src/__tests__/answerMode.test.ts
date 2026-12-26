import { describe, expect, it } from 'vitest';
import {
	aiTextToHtml,
	findDraftGaps,
	findLinkGaps,
	formatDraftGap,
	hasDraftGaps,
	isUntouchedAiAnswer,
} from '../answerMode';

describe('findLinkGaps', () => {
	const labels = (html: string) => findLinkGaps(html).map((gap) => gap.label);

	it('finds the gaps in link addresses, decoded, and leaves the text to findDraftGaps', () => {
		expect(
			labels(
				'<p>[[name]] <a class="x" href="https://example.com/?a=[[A &amp; B]]&amp;b=[[C]]">[[text]]</a> ' +
					"<a href='https://example.com/[[D]]'>x</a></p>"
			)
		).toEqual(['A & B', 'C', 'D']);
	});

	it('finds none in other attributes, plain links or empty brackets', () => {
		expect(
			labels('<a title="[[a]]" data-href="[[b]]" href="https://example.com/[[ ]]">x</a>')
		).toEqual([]);
		expect(labels('<img src="[[c]]" alt="">')).toEqual([]);
	});

	it.each([
		['an address quoted in another attribute', `<a title="see href='x'" href="/[[a]]">x</a>`],
		['a ">" in another attribute', '<a title="a > b" href="/[[a]]">x</a>'],
		['entities for the brackets', '<a href="/&#91;&#91;a&#93;&#x5d;">x</a>'],
		['no quotes', '<a href=/[[a]]>x</a>'],
		['no space before it', '<a title="x"href="/[[a]]">x</a>'],
		['a line break and capitals', '<A\nHREF = "/[[a]]">x</A>'],
	])('reads the address the browser reads: %s', (_name, html) => {
		expect(labels(html)).toEqual(['a']);
	});

	it.each([
		['the title', `<a title="see href='[[a]]'" href="/">x</a>`],
		['a comment', '<!-- <a href="/[[a]]">x</a> --><p>x</p>'],
		['a style', '<style>/* <a href="/[[a]]"> */</style>'],
		['a second address, which browsers ignore', '<a href="/" href="/[[a]]">x</a>'],
		['another tag', '<abbr href="/[[a]]">x</abbr>'],
	])('skips brackets that are no link address: %s', (_name, html) => {
		expect(labels(html)).toEqual([]);
	});
});

describe('draft gaps', () => {
	it('finds each placeholder with its offsets and label', () => {
		const text = 'Hi Jonas, [[attach the September invoice]] and see [[ date ]].';
		expect(findDraftGaps(text)).toEqual([
			{ start: 10, end: 42, label: 'attach the September invoice' },
			{ start: 51, end: 61, label: 'date' },
		]);
		expect(hasDraftGaps(text)).toBe(true);
	});

	it('ignores single brackets, empty and multi-line brackets', () => {
		expect(hasDraftGaps('see [1] and [[ ]] and [[a\nb]]')).toBe(false);
	});

	it('formats a label into a placeholder it can find again', () => {
		const gap = formatDraftGap('the [PO] number\n');
		expect(gap).toBe('[[the  PO  number]]');
		expect(findDraftGaps(gap)[0]?.label).toBe('the  PO  number');
	});
});

describe('isUntouchedAiAnswer', () => {
	const ai = "Hi Sam,\n\nIt's ready & attached.";
	const quote = '<br><br><div class="gmail_quote">On Monday Sam wrote: ready?</div>';

	it('holds for the AI text as the composer wrote it, above the quote', () => {
		expect(isUntouchedAiAnswer(`${aiTextToHtml(ai)}${quote}`, ai)).toBe(true);
	});

	it('holds when the editor re-serialized the markup', () => {
		expect(isUntouchedAiAnswer("<p>Hi Sam,</p><p>It's ready &amp; attached.</p>", ai)).toBe(true);
	});

	it('fails for a changed word, or text a person kept above the AI text', () => {
		expect(isUntouchedAiAnswer(`${aiTextToHtml(`${ai} Thanks!`)}${quote}`, ai)).toBe(false);
		expect(isUntouchedAiAnswer(`<p>Quick note.</p>${aiTextToHtml(ai)}${quote}`, ai)).toBe(false);
	});

	it('fails without AI text', () => {
		expect(isUntouchedAiAnswer(quote, '  ')).toBe(false);
	});
});
