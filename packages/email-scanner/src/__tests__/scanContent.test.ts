import { describe, it, expect } from 'vitest';
import { hasPhishingSigns, scanContent } from '../content/index.js';

describe('scanContent', () => {
	it('returns clean for normal email content', () => {
		const result = scanContent(
			'Welcome to our newsletter',
			'<html><body><p>Thanks for signing up! Here is your weekly update.</p></body></html>'
		);

		expect(result.level).toBe('clean');
		expect(result.pass).toBe(true);
		expect(result.score).toBeLessThan(15);
		expect(result.flags).toHaveLength(0);
	});

	it('detects spam keywords in subject and body', () => {
		const result = scanContent(
			'FREE MONEY - Get Rich Quick!!!',
			'<html><body><p>Make money fast! Double your investment guaranteed!</p></body></html>'
		);

		expect(result.level).not.toBe('clean');
		expect(result.pass).toBe(false);
		expect(result.flags.some((f) => f.type === 'spam_keywords')).toBe(true);
	});

	it('detects phishing URLs', () => {
		const result = scanContent(
			'Important account update',
			'<html><body><a href="https://paypa1.fake.xyz/login">Click here to verify</a></body></html>'
		);

		expect(result.flags.some((f) => f.type === 'phishing_url')).toBe(true);
	});

	it('detects URL shorteners', () => {
		const result = scanContent(
			'Check this out',
			'<html><body><a href="https://bit.ly/abc123">Click here</a></body></html>'
		);

		expect(result.flags.some((f) => f.type === 'url_shortener')).toBe(true);
	});

	it('detects anchor text / href mismatch', () => {
		const result = scanContent(
			'Security alert',
			'<html><body><a href="https://evil-site.com/steal">paypal.com</a></body></html>'
		);

		expect(result.flags.some((f) => f.type === 'url_mismatch')).toBe(true);
	});

	it('detects dangerous URI schemes', () => {
		const result = scanContent(
			'Test',
			'<html><body><a href="javascript:alert(1)">Click</a></body></html>'
		);

		expect(result.flags.some((f) => f.type === 'phishing_url' && f.severity === 'high')).toBe(true);
	});

	it('detects ALL CAPS subject abuse', () => {
		const result = scanContent(
			'THIS IS AN ALL CAPS SUBJECT LINE WITH LOTS OF SHOUTING',
			'<html><body><p>Normal content</p></body></html>'
		);

		expect(result.flags.some((f) => f.type === 'caps_abuse')).toBe(true);
	});

	it('detects excessive punctuation', () => {
		const result = scanContent(
			'Amazing offer!!! Act now!!!',
			'<html><body><p>Normal content</p></body></html>'
		);

		expect(result.flags.some((f) => f.type === 'excessive_punctuation')).toBe(true);
	});

	it('detects prohibited content (advance fee fraud)', () => {
		const result = scanContent(
			'Urgent message',
			'<html><body><p>I am a Nigerian prince and I need your help with a wire transfer immediately.</p></body></html>'
		);

		expect(result.flags.some((f) => f.type === 'prohibited_content')).toBe(true);
	});

	it('detects credential phishing', () => {
		const result = scanContent(
			'Verify your account',
			'<html><body><p>Please confirm your password to continue.</p></body></html>'
		);

		expect(result.flags.some((f) => f.type === 'prohibited_content')).toBe(true);
	});

	it('caps score at 100', () => {
		// Load up tons of flags
		const result = scanContent(
			'FREE MONEY VIAGRA GET RICH QUICK!!!',
			`<html><body>
				<a href="javascript:alert(1)">paypal.com</a>
				<a href="https://paypa1.fake.xyz">amazon.com</a>
				<a href="https://bit.ly/x">click</a>
				<a href="https://evil.com">google.com</a>
				<p>Nigerian prince wire transfer immediately. Confirm your password. Provide your credit card number.</p>
				<p>Congratulations you have won! Double your money guaranteed returns!</p>
			</body></html>`
		);

		expect(result.score).toBeLessThanOrEqual(100);
		expect(result.level).toBe('blocked');
	});

	it('correctly strips HTML for keyword scanning', () => {
		const result = scanContent(
			'Normal subject',
			'<html><body><style>.spam { display: none; }</style><p>Normal &amp; safe content</p></body></html>'
		);

		expect(result.level).toBe('clean');
	});
});

describe('hasPhishingSigns', () => {
	const shop = { from: 'news@shop.example', ownDomain: 'shop.example' };
	const link = (href: string, text: string) => ({ href, text });
	const signs = (links: Array<{ href: string; text: string }>, sender = shop, text = '') =>
		hasPhishingSigns({ text, links }, sender);

	it('overlooks spam wording and ordinary newsletter links', () => {
		const wording = 'ACT NOW! Congratulations, you won. Free money!!!';
		expect(signs([link('https://shop.example/sale', 'Shop')], shop, wording)).toBe(false);
		// A link that names the sender's own site and goes through a click tracker.
		expect(
			signs([
				link('https://click.tracker.example/1', 'shop.example'),
				link('https://click.tracker.example/2', 'www.shop.example/sale'),
			])
		).toBe(false);
	});

	it.each([
		'example.org',
		'https://www.example.org/login',
		'HTTPS://EXAMPLE.ORG',
		'exam\u00ADple.org',
		'example.org.',
		'https://example.org"',
		'example.org#.zip',
		'https://my_shop.example',
	])('reports a single link that shows %s and goes elsewhere', (text) => {
		expect(signs([link('https://a.evil.example', text)])).toBe(true);
	});

	it.each([
		'//evil.example',
		'HTTPS://evil.example',
		'ht\ntps://evil.example',
		'https://example.org%2F@evil.example/',
		'https://shop.example%23@evil.example/',
		'https://shop.example@evil.example/',
		'https:\\\\evil.example',
	])('reads where %j goes the way a browser does', (href) => {
		expect(signs([link(href, 'example.org')])).toBe(true);
		expect(signs([link(href, 'Sign in')], shop, 'Please confirm your password')).toBe(true);
	});

	it('reports a phishing address and a dangerous scheme', () => {
		for (const href of [
			'https://paypa1.fake.xyz/login',
			'https://shop.example%2F@paypa1.fake.xyz/',
			'JAVASCRIPT:alert(1)',
			'java\tscript:alert(1)',
			'\u0001data:text/html,hi',
		]) {
			// Naming the sender does not help: only where the link goes counts.
			expect(signs([link(href, 'shop.example')])).toBe(true);
		}
	});

	it('accepts a link that shows another name of the site it opens', () => {
		expect(signs([link('https://www.example.org/a', 'example.org')])).toBe(false);
		for (const text of ['Details...', '3.5', 'Angebot.pdf', 'Vertrag_2026.docx', 'Fotos.zip']) {
			expect(signs([link('https://partner.example/a', text)])).toBe(false);
		}
	});

	it('reports a request for a password only with a link that leaves the site', () => {
		const request = 'Please verify your password.';
		expect(signs([link('https://evil.example/a', 'Sign in')], shop, request)).toBe(true);
		expect(signs([link('https://my.shop.example/a', 'Sign in')], shop, request)).toBe(false);
	});

	it('reads another alphabet as wording, and look-alike letters in a domain as a disguise', () => {
		for (const text of ['Читать далее...', 'Подробнее. Читать', 'Περισσότερα...']) {
			expect(signs([link('https://shop.example/x', text)])).toBe(false);
		}
		expect(signs([link('https://shop.example/x', 'раураl.com')])).toBe(true);
		expect(signs([link('https://раураl.com/x', 'Open')])).toBe(true);
		expect(signs([link('https://%D1%80ay.com/x', 'Open')])).toBe(true);
		expect(signs([link('\u0001https://раураl.com', 'Open')])).toBe(true);
	});

	it('gives a sender at a shared mailbox domain no site of its own', () => {
		const sender = { from: 'someone@gmail.com', ownDomain: '' };
		expect(signs([link('https://a.evil.example', 'gmail.com')], sender)).toBe(true);
	});
});
