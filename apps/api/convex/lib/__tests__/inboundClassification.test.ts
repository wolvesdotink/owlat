import { describe, it, expect } from 'vitest';
import { isAutomatedMail, extractAntiLoopHeaders } from '../inboundClassification';

describe('extractAntiLoopHeaders', () => {
	const CRLF = '\r\n';

	it('pulls the anti-loop headers off a raw message and feeds isAutomatedMail', () => {
		const eml = [
			'From: list@example.com',
			'To: me@owlat.app',
			'Subject: Weekly digest',
			'List-Id: News <news.example.com>',
			'Precedence: bulk',
			'',
			'Body text mentioning List-Id: not-a-header here.',
		].join(CRLF);
		const h = extractAntiLoopHeaders(eml);
		expect(h['list-id']).toBe('News <news.example.com>');
		expect(h['precedence']).toBe('bulk');
		expect(isAutomatedMail(h)).toBe(true);
	});

	it('ignores header-looking lines in the body (stops at the blank line)', () => {
		const eml = ['From: a@b.com', 'Subject: hi', '', 'List-Id: <evil>'].join(CRLF);
		const h = extractAntiLoopHeaders(eml);
		expect(h['list-id']).toBeUndefined();
		expect(isAutomatedMail(h)).toBe(false);
	});

	it('unfolds folded header values', () => {
		const eml = ['List-Id: News', '\t<news.example.com>', '', 'body'].join(CRLF);
		expect(extractAntiLoopHeaders(eml)['list-id']).toBe('News <news.example.com>');
	});

	it('tolerates LF-only endings and returns only the relevant headers', () => {
		const eml = 'Auto-Submitted: auto-replied\nX-Other: keep-out\nFrom: x@y.com\n\nbody';
		const h = extractAntiLoopHeaders(eml);
		expect(h['auto-submitted']).toBe('auto-replied');
		expect(h['x-other']).toBeUndefined();
		expect(Object.keys(h)).toEqual(['auto-submitted']);
		expect(isAutomatedMail(h)).toBe(true);
	});
});
