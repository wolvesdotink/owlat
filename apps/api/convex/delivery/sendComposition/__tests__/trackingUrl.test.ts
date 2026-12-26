import { describe, it, expect } from 'vitest';
import {
	decodeTrackedTarget,
	encodeTrackedTarget,
	getTrackingPixelUrl,
	trackedLinkPath,
	trackedLinkSigningInput,
} from '../trackingUrl';

describe('getTrackingPixelUrl', () => {
	it('builds the expected URL format', () => {
		expect(getTrackingPixelUrl('https://example.com', 'abc123')).toBe(
			'https://example.com/t/o/abc123'
		);
	});

	it('preserves trailing slash on convexSiteUrl (the caller owns sanitization)', () => {
		expect(getTrackingPixelUrl('https://example.com/', 'abc123')).toBe(
			'https://example.com//t/o/abc123'
		);
	});
});

describe('encodeTrackedTarget / decodeTrackedTarget', () => {
	const IDN_TARGET = 'https://bücher.de/ä?q=ü';

	it.each([
		['plain ASCII', 'https://target.com/page'],
		['query parameters', 'https://target.com/page?param=value&other=123'],
		['query and fragment', 'https://target.com/page?foo=bar#section'],
		['a long path', 'https://target.com/very/long/path/with/many/segments?p1=v1&p2=v2&p3=v3'],
		['a Latin-1 character', 'https://target.com/page?name=José'],
		['an IDN host and umlauts', IDN_TARGET],
		['an emoji', 'https://example.com/🎉?party=🥳'],
	])('round-trips a target with %s', (_label, original) => {
		expect(decodeTrackedTarget(encodeTrackedTarget(original))).toBe(original);
	});

	it('decodes an IDN target as UTF-8, so the redirect keeps its host', () => {
		const decoded = decodeTrackedTarget(encodeTrackedTarget(IDN_TARGET));
		const url = new URL(decoded);
		expect(url.host).toBe('xn--bcher-kva.de');
		expect(url.pathname).toBe('/%C3%A4');
		expect(url.searchParams.get('q')).toBe('ü');
	});

	// Links already in recipients' mailboxes were encoded by Node's Buffer
	// before the shared codec existed. They must keep decoding to the same href.
	it.each([
		'https://target.com/page?x=1',
		IDN_TARGET,
		'https://example.com/🎉',
		'https://target.com/ûï¾',
	])('decodes a segment encoded by Buffer base64url identically: %s', (href) => {
		const legacySegment = Buffer.from(href, 'utf-8').toString('base64url');
		expect(encodeTrackedTarget(href)).toBe(legacySegment);
		expect(decodeTrackedTarget(legacySegment)).toBe(href);
	});
});

describe('tracked-link signature', () => {
	const emailSendId = 'jd7abc123';

	it('signs `{emailSendId}.{encodedUrl}`', () => {
		expect(trackedLinkSigningInput(emailSendId, 'aHR0cHM')).toBe('jd7abc123.aHR0cHM');
	});

	it('builds the signed click path the handler parses', () => {
		expect(trackedLinkPath('https://track.example.com', emailSendId, 'ZW5j', 'c2ln')).toBe(
			'https://track.example.com/t/c/jd7abc123/ZW5j/c2ln'
		);
	});
});
