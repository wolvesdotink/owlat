import { describe, it, expect } from 'vitest';
import { extractUrls, scanPhishingUrls } from '../content/phishingUrls.js';

describe('extractUrls', () => {
	it('extracts unquoted hrefs (valid HTML5)', () => {
		const urls = extractUrls('<a href=http://evil.com/login>Click</a>');
		expect(urls).toEqual([{ href: 'http://evil.com/login', text: 'Click' }]);
	});

	it('extracts unquoted hrefs terminated by another attribute', () => {
		const urls = extractUrls('<a href=http://evil.com target=_blank>Click</a>');
		expect(urls[0]?.href).toBe('http://evil.com');
	});
});

describe('scanPhishingUrls', () => {
	const isMismatch = (href: string, text: string) =>
		scanPhishingUrls(`<a href="${href}">${text}</a>`).some((f) => f.type === 'url_mismatch');

	it('takes a link text and a target that differ only by www. for the same site', () => {
		expect(isMismatch('https://www.example.com/sale', 'example.com')).toBe(false);
		expect(isMismatch('https://example.com', 'www.example.com')).toBe(false);
		expect(isMismatch('https://example.com', 'https://www.example.com/sale')).toBe(false);
	});

	it('still flags a link text that names another host', () => {
		expect(isMismatch('https://www.example.net', 'www.example.com')).toBe(true);
		expect(isMismatch('https://shop.example.com', 'example.com')).toBe(true);
		expect(isMismatch('https://www.example.com.example.net', 'example.com')).toBe(true);
		// Here `www` is the name itself.
		expect(isMismatch('https://www.com', 'https://com.')).toBe(true);
		expect(isMismatch('https://www.com.', 'https://com.')).toBe(true);
		expect(isMismatch('https://www.co.uk', 'co.uk')).toBe(true);
		expect(isMismatch('https://www.github.io/login', 'github.io')).toBe(true);
	});

	it('flags a phishing pattern in an unquoted href', () => {
		const flags = scanPhishingUrls('<a href=https://paypa1.fake.xyz/login>verify</a>');
		expect(flags.some((f) => f.type === 'phishing_url')).toBe(true);
	});

	it('flags a leading-space javascript: scheme', () => {
		const flags = scanPhishingUrls('<a href=" javascript:alert(1)">Click</a>');
		expect(flags.some((f) => f.type === 'phishing_url' && f.severity === 'high')).toBe(true);
	});

	it('still flags a plain javascript: scheme', () => {
		const flags = scanPhishingUrls('<a href="javascript:alert(1)">Click</a>');
		expect(flags.some((f) => f.type === 'phishing_url' && f.severity === 'high')).toBe(true);
	});
});
