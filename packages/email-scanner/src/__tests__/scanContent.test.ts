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

describe('scanContent with a body over the scan limit', () => {
	const padding = 'Notes about the garden. '.repeat(50_000);
	const link = '<a href="https://evil.example/steal">paypal.com</a>';
	const types = (html: string) => scanContent('Notes', html).flags.map((flag) => flag.type);

	it('reads the end as well as the start', () => {
		expect(types(link + padding)).toContain('url_mismatch');
		expect(types(padding + link)).toContain('url_mismatch');
	});

	it('does not let a comment opened in the start hide the end', () => {
		const text = '<p>Free money</p>';
		const hidden = `${padding.slice(0, 400_000)}<!--${padding}-->${text}<!-- -->`;
		expect(types(hidden)).toContain('spam_keywords');
	});

	it('calls a body with an unread middle suspicious, in either part', () => {
		expect(scanContent('Notes', padding.slice(0, 1_000_000)).level).toBe('clean');
		expect(scanContent('Notes', padding + link + padding).level).toBe('suspicious');
		expect(scanContent('Notes', '<p>Hi</p>', { plainText: padding }).level).toBe('suspicious');
	});

	it('finds no phrase across the unread middle of the text part', () => {
		const start = padding.slice(0, 499_992) + ' confirm';
		const end = 'password ' + padding.slice(0, 499_991);
		const { flags } = scanContent('Notes', '', { plainText: start + padding + end });
		expect(flags.map((flag) => flag.type)).toEqual(['suspicious_pattern']);
	});
});

describe('scanContent with a plain-text part', () => {
	const flagsOf = (html: string, plainText: string) =>
		scanContent('June news', html, { plainText }).flags.map(({ type }) => type);

	it('judges wording and links that stand only in the text part', () => {
		expect(flagsOf('<p>Hello</p>', 'Please confirm your password.')).toEqual([
			'prohibited_content',
		]);
		for (const link of [
			'https://bit.ly/a',
			'(HTTPS://BIT.LY/a).',
			'[offer](https://bit.ly/a)',
			'https://shop.example/,https://bit.ly/a',
			'bit.ly/a',
			'„https://bit.ly“',
		]) {
			expect(flagsOf('<p>Hello</p>', `See ${link}`), link).toEqual(['url_shortener']);
		}
		expect(flagsOf('<p>Hello</p>', 'Great.Work was done.Top of the class')).toEqual([]);
		// The last word of the HTML and the first of the text are no phrase.
		expect(flagsOf('<p>Login improvements. View update</p>', 'Login improvements.')).toEqual([]);
	});

	it('counts what both parts say once', () => {
		const html = '<p>Win cash at <a href="https://bit.ly/a?x=1&amp;y=2">our shop</a></p>';
		expect(flagsOf(html, 'Win cash at our shop (https://bit.ly/a?x=1&y=2)')).toEqual(
			flagsOf(html, '')
		);
	});
});

describe('hasPhishingSigns', () => {
	const shop = { from: 'news@shop.example', ownDomain: 'shop.example' };
	const link = (href: string, shownHost: string | null = null) => ({
		href,
		host: URL.canParse(href) ? new URL(href).hostname || null : null,
		shownHost,
	});
	const signs = (links: Array<ReturnType<typeof link>>, text = '', sender = shop) =>
		hasPhishingSigns({ text, links }, sender);

	it('overlooks spam wording and ordinary newsletter links', () => {
		expect(signs([link('https://shop.example/sale')], 'ACT NOW! You won. Free money!!!')).toBe(
			false
		);
		// Links that name the sender's own site and go through a click tracker.
		for (const shown of ['shop.example', 'www.shop.example']) {
			expect(signs([link('https://click.tracker.example/1', shown)])).toBe(false);
		}
	});

	it('reports a single link that shows another address than it opens', () => {
		for (const shown of ['bank.example', 'shop.example.evil.test', 'my_shop.example"', 'a.b']) {
			expect(signs([link('https://a.evil.example', shown)])).toBe(true);
		}
		expect(signs([link('https://www.bank.example/a', 'bank.example')])).toBe(false);
		expect(signs([link('https://files.example/1', 'offer.pdf')])).toBe(false);
	});

	it('reports a phishing address and a dangerous scheme, whatever the link shows', () => {
		for (const href of [
			'https://paypa1.fake.xyz/login',
			'JAVASCRIPT:alert(1)',
			'data:text/html,x',
		]) {
			expect(signs([link(href, 'shop.example')])).toBe(true);
		}
		expect(signs([link('https://раураl.com/x')])).toBe(true);
	});

	it('reports a look-alike domain in a link or the sender, and no honest international one', () => {
		const imitation = 'xn--pypal-4ve.com';
		expect(signs([link(`https://user:secret@${imitation}/`)])).toBe(true);
		expect(signs([], '', { from: `a@${imitation}`, ownDomain: imitation })).toBe(true);
		for (const honest of ['xn--mller-kva.example', 'xn--e1afmkfd.xn--p1ai']) {
			const sender = { from: `a@${honest}`, ownDomain: honest };
			expect(signs([link(`https://${honest}/`)], '', sender)).toBe(false);
			expect(signs([link(`https://${honest}/`)])).toBe(false);
		}
	});

	it('reports a request for a password only with a link that leaves the site', () => {
		const request = 'Please verify your password.';
		expect(signs([link('https://evil.example/a')], request)).toBe(true);
		expect(signs([link('https://my.shop.example/a')], request)).toBe(false);
	});

	it('gives a sender at a shared mailbox domain no site of its own', () => {
		const sender = { from: 'someone@gmail.com', ownDomain: '' };
		expect(signs([link('https://a.evil.example', 'gmail.com')], '', sender)).toBe(true);
	});
});
