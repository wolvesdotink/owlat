/**
 * The Answer mode draft body (utils/answerDraft): an AI draft replaces only
 * what was written, never the quote or the signature; gaps are counted in what
 * was written only; the backend's "gaps left" refusal is recognised by code.
 */
import { describe, it, expect, vi } from 'vitest';
import * as draftText from '~/utils/postboxDraftText';
import {
	aiTextToHtml,
	authoredTextGaps,
	draftTextGapSegments,
	freshDraftGaps,
	freshDraftText,
	hasOwnWriting,
	isDraftGapsRefusal,
	replaceAnswerText,
	splitAnswerBody,
} from '../answerDraft';

const SIGNATURE = '<br><br><div data-postbox-signature="true">Ada</div>';
const QUOTE =
	'<br><br><div class="gmail_quote"><div>On Monday, Jonas wrote:</div>' +
	'<blockquote class="gmail_quote">Could you send [[this]]?</blockquote></div>';

describe('splitAnswerBody', () => {
	it('splits at the signature or the quote, whichever comes first', () => {
		expect(splitAnswerBody(`<p>Hi</p>${SIGNATURE}${QUOTE}`)).toEqual({
			fresh: '<p>Hi</p>',
			tail: `${SIGNATURE}${QUOTE}`,
		});
		expect(splitAnswerBody(`<p>Hi</p>${QUOTE}`)).toEqual({ fresh: '<p>Hi</p>', tail: QUOTE });
	});

	it('treats a body without either as all written', () => {
		expect(splitAnswerBody('<p>Hi</p>')).toEqual({ fresh: '<p>Hi</p>', tail: '' });
	});
});

describe('aiTextToHtml', () => {
	it('makes paragraphs of blank-line blocks and keeps single breaks', () => {
		expect(aiTextToHtml('Hi Jonas,\n\nhere it is.\nBest,\nAda')).toBe(
			'<p>Hi Jonas,</p><p>here it is.<br>Best,<br>Ada</p>'
		);
	});

	it('escapes model output: it is never markup', () => {
		expect(aiTextToHtml('<img src=x onerror=alert(1)> & co')).toBe(
			'<p>&lt;img src=x onerror=alert(1)&gt; &amp; co</p>'
		);
	});
});

describe('replaceAnswerText', () => {
	it('replaces what was written and keeps the signature and quote byte for byte', () => {
		const body = `<p>my notes</p>${SIGNATURE}${QUOTE}`;
		expect(replaceAnswerText(body, 'Hi Jonas')).toBe(`<p>Hi Jonas</p>${SIGNATURE}${QUOTE}`);
	});

	it('leaves only the tail for empty text', () => {
		expect(replaceAnswerText(`<p>x</p>${QUOTE}`, '  ')).toBe(QUOTE);
	});
});

describe('freshDraftGaps / freshDraftText', () => {
	it('counts gaps in what was written, not in the quote', () => {
		const body = `<p>Attached. [[the PO number]]</p>${QUOTE}`;
		expect(freshDraftGaps(body).map((g) => g.label)).toEqual(['the PO number']);
	});

	it('counts a gap in the address of a link after those in the text', () => {
		const link = '<a href="https://example.com/?po=[[the PO]]">Your order</a>';
		expect(
			freshDraftGaps(`<p>${link} [[date]]</p>${QUOTE.replace('Could', link)}`).map((g) => g.label)
		).toEqual(['date', 'the PO']);
	});

	it('never turns the quoted original into text', () => {
		// `draftTextParts` builds the text of both halves.
		const bothHalves = vi.spyOn(draftText, 'draftTextParts');
		const toText = vi.spyOn(draftText, 'draftPlainText');
		freshDraftGaps(`<p>Attached.</p>${QUOTE}`);
		expect(bothHalves).not.toHaveBeenCalled();
		expect(toText.mock.calls).toEqual([['<p>Attached.</p><br><br>']]);
		bothHalves.mockRestore();
		toText.mockRestore();
	});

	it('reads the written text without the signature or the quote', () => {
		expect(freshDraftText(`<p>Here &amp; now</p>${SIGNATURE}${QUOTE}`)).toBe('Here & now');
	});
});

describe('isDraftGapsRefusal', () => {
	it('recognises the typed code on an invalid_state refusal', () => {
		expect(
			isDraftGapsRefusal({
				category: 'invalid_state',
				message: 'gaps',
				data: { code: 'DRAFT_HAS_GAPS' },
			})
		).toBe(true);
		expect(isDraftGapsRefusal({ category: 'invalid_state', message: 'other' })).toBe(false);
	});
});

describe('hasOwnWriting', () => {
	it('counts only words that are not the AI draft as it went in', () => {
		expect(hasOwnWriting('', null)).toBe(false);
		expect(hasOwnWriting('  ', 'Hi')).toBe(false);
		expect(hasOwnWriting('Hi Jana,\n\nhere they are.', 'Hi Jana,\nhere they are.')).toBe(false);
		expect(hasOwnWriting('Hi Jana, here they are. Best', 'Hi Jana, here they are.')).toBe(true);
		expect(hasOwnWriting('My own words', null)).toBe(true);
	});
});

describe('the gaps of a plain-text draft (a Team inbox draft)', () => {
	const TEXT = 'Your refund of [[amount]] is out.\n> Can you check [[ticket 12]]?';

	it('counts only the written part, as the server does', () => {
		expect(authoredTextGaps(TEXT).map((g) => g.label)).toEqual(['amount']);
	});

	it('cuts the text at its written gaps and keeps every character', () => {
		const segments = draftTextGapSegments(TEXT);
		expect(segments).toEqual([
			{ text: 'Your refund of ', gap: false },
			{ text: '[[amount]]', gap: true },
			{ text: ' is out.\n> Can you check [[ticket 12]]?', gap: false },
		]);
		expect(segments.map((s) => s.text).join('')).toBe(TEXT);
		expect(draftTextGapSegments('[[a]][[b]]')).toEqual([
			{ text: '[[a]]', gap: true },
			{ text: '[[b]]', gap: true },
		]);
		expect(draftTextGapSegments('')).toEqual([]);
	});
});
