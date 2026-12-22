import { describe, it, expect } from 'vitest';
import { renderSocialContent } from '../index';
import type { SocialBlockContent } from '@owlat/shared';

const makeContent = (overrides?: Partial<SocialBlockContent>): SocialBlockContent => ({
	links: [
		{ platform: 'twitter', url: 'https://x.com/test', enabled: true },
		{ platform: 'facebook', url: 'https://facebook.com/test', enabled: true },
	],
	iconStyle: 'filled',
	align: 'center',
	iconSize: 32,
	iconSpacing: 8,
	iconColor: '#333333',
	...overrides,
});

describe('renderSocialContent', () => {
	it('derives default icon URL from platform and iconStyle', () => {
		const html = renderSocialContent(makeContent());
		expect(html).toContain('/social-icons/filled/twitter.png');
		expect(html).toContain('/social-icons/filled/facebook.png');
	});

	it('loads the default icons from the asset base URL when one is given', () => {
		const html = renderSocialContent(makeContent(), 'https://app.owlat.example');
		expect(html).toContain('src="https://app.owlat.example/social-icons/filled/twitter.png"');
		expect(html).not.toContain('src="/social-icons/');
	});

	it('uses the hosted icons for a stored outline style, which has no icons of its own', () => {
		expect(renderSocialContent(makeContent({ iconStyle: 'outline' }))).toBe(
			renderSocialContent(makeContent())
		);
	});

	it('uses custom iconUrl when provided', () => {
		const html = renderSocialContent(
			makeContent({
				links: [
					{
						platform: 'twitter',
						url: 'https://x.com/test',
						enabled: true,
						iconUrl: 'https://cdn.example.com/custom-x.png',
					},
				],
			})
		);
		expect(html).toContain('https://cdn.example.com/custom-x.png');
		expect(html).not.toContain('/social-icons/filled/twitter.png');
	});

	it('sets alt attribute to platform name on img tag', () => {
		const html = renderSocialContent(makeContent());
		expect(html).toContain('alt="X"');
		expect(html).toContain('alt="Facebook"');
	});

	it('renders vertical mode with tr per icon', () => {
		const html = renderSocialContent(makeContent({ mode: 'vertical' }));
		const trMatches = html.match(/<tr>/g) || [];
		expect(trMatches.length).toBe(2);
	});

	it('gives the alt text a size and colour, so blocked images still name the network', () => {
		const img = /<img[^>]*alt="Facebook"[^>]*>/.exec(renderSocialContent(makeContent()))![0];
		expect(img).toContain('width="32" height="32"');
		expect(img).toMatch(/;font-size:1\dpx;/);
		expect(img).toContain(';color:#333333');
	});

	it.each(['horizontal', 'vertical'] as const)(
		'puts the network name in a cell next to each %s icon',
		(mode) => {
			const html = renderSocialContent(makeContent({ mode, showLabels: true }));
			const row = /<td width="32"[^>]*>(.*?)<\/td><td[^>]*>(.*?)<\/td>/g;
			const cells = [...html.matchAll(row)];
			expect(cells).toHaveLength(2);
			expect(cells[1]![1]).toContain('/facebook.png" alt=""');
			expect(cells[1]![2]).toMatch(/^<a href="https:\/\/facebook.com\/test"[^>]*>Facebook<\/a>$/);
			// Reached and announced once, through the label.
			expect(cells[1]![1]).toContain('aria-hidden="true" tabindex="-1"');
		}
	);

	it('keeps the labels readable on a dark background of the block', () => {
		const color = (content: Partial<SocialBlockContent>) =>
			/color:(#\w+);text-decoration:none">Facebook/.exec(
				renderSocialContent(makeContent({ showLabels: true, ...content }))
			)![1];
		expect(color({})).toBe('#333333');
		expect(color({ backgroundColor: '#ffffff' })).toBe('#333333');
		expect(color({ backgroundColor: '#111827' })).toBe('#ffffff');
	});

	it('breaks a row that is too wide for Outlook, which cannot wrap cells', () => {
		const links = (['facebook', 'instagram', 'linkedin', 'mastodon', 'youtube'] as const).map(
			(platform) => ({ platform, url: 'https://example.com', enabled: true })
		);
		const rows = (width: number, showLabels: boolean) =>
			renderSocialContent(makeContent({ links, iconSize: 64, showLabels }), '', { width }).match(
				/<tr><td align="center">/g
			)?.length ?? 1;
		expect(rows(552, false)).toBe(1);
		expect(rows(552, true)).toBe(2);
		expect(rows(200, false)).toBe(3);
	});

	it('returns empty string when no enabled links with URLs', () => {
		const html = renderSocialContent(
			makeContent({
				links: [
					{ platform: 'twitter', url: '', enabled: true },
					{ platform: 'facebook', url: 'https://fb.com', enabled: false },
				],
			})
		);
		expect(html).toBe('');
	});
});
