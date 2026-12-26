import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { renderSocialContent, socialIconUrl } from '../index';
import { renderBlockFragment } from '../../../renderer';
import {
	SOCIAL_PLATFORMS,
	type EditorBlock,
	type SocialBlockContent,
	type SocialPlatform,
} from '@owlat/shared';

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

const PUBLIC_DIR = new URL('../../../../../../apps/web/public', import.meta.url).pathname;

/** Decodes an 8-bit RGBA PNG without interlacing, which the hosted icons are. */
const decodePng = (file: Buffer) => {
	const width = file.readUInt32BE(16);
	const height = file.readUInt32BE(20);
	expect([...file.subarray(24, 29)]).toEqual([8, 6, 0, 0, 0]);
	const parts: Buffer[] = [];
	for (let at = 8; at < file.length; at += 12 + file.readUInt32BE(at)) {
		if (file.toString('latin1', at + 4, at + 8) === 'IDAT') {
			parts.push(file.subarray(at + 8, at + 8 + file.readUInt32BE(at)));
		}
	}
	const raw = inflateSync(Buffer.concat(parts));
	const stride = width * 4;
	const pixels = new Uint8Array(stride * height);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)];
		for (let x = 0; x < stride; x++) {
			const left = x < 4 ? 0 : pixels[y * stride + x - 4]!;
			const up = y === 0 ? 0 : pixels[(y - 1) * stride + x]!;
			const corner = x < 4 || y === 0 ? 0 : pixels[(y - 1) * stride + x - 4]!;
			const guess = left + up - corner;
			const [dLeft, dUp, dCorner] = [left, up, corner].map((v) => Math.abs(guess - v)) as [
				number,
				number,
				number,
			];
			const paeth = dLeft <= dUp && dLeft <= dCorner ? left : dUp <= dCorner ? up : corner;
			const predicted = [0, left, up, (left + up) >> 1, paeth][filter!]!;
			pixels[y * stride + x] = raw[y * (stride + 1) + 1 + x]! + predicted;
		}
	}
	const at = (x: number, y: number) => [
		...pixels.subarray(y * stride + x * 4, y * stride + x * 4 + 4),
	];
	return { width, height, at };
};

describe('the hosted social icons', () => {
	it.each(Object.keys(SOCIAL_PLATFORMS) as SocialPlatform[])(
		'%s fills its image to every edge, so it shows at the size the author set',
		(platform) => {
			const icon = decodePng(readFileSync(PUBLIC_DIR + socialIconUrl({ platform })));
			expect([icon.width, icon.height]).toEqual([128, 128]);
			const edges = [icon.at(64, 0), icon.at(127, 64), icon.at(64, 127), icon.at(0, 64)];
			for (const edge of edges) {
				expect(edge).toEqual(edges[0]);
				expect(edge[3]).toBe(255);
				expect(edge).not.toEqual([255, 255, 255, 255]);
			}
			expect(icon.at(0, 0)[3]).toBe(0);
		}
	);
});

describe('renderSocialContent', () => {
	it('derives default icon URL from platform and iconStyle', () => {
		const html = renderSocialContent(makeContent());
		expect(html).toContain('/social-icons/badge/twitter.png');
		expect(html).toContain('/social-icons/badge/facebook.png');
	});

	it('loads the default icons from the asset base URL when one is given', () => {
		const html = renderSocialContent(makeContent(), 'https://app.owlat.example');
		expect(html).toContain('src="https://app.owlat.example/social-icons/badge/twitter.png"');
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
		expect(html).not.toContain('/social-icons/badge/twitter.png');
	});

	it('adds the dark mode icon next to the light one, hidden and out of sight of Outlook', () => {
		const withDarkIcon = (darkIconUrl: string) =>
			renderSocialContent(
				makeContent({
					links: [{ platform: 'github', url: 'https://example.com', enabled: true, darkIconUrl }],
				})
			);
		const html = withDarkIcon('https://example.com/dark.png');
		expect(html).toMatch(
			/<img src="\/social-icons\/badge\/github\.png"[^>]* class="owlat-light-img"/
		);
		expect(html).toMatch(
			/<!--\[if !mso\]><!--><img src="https:\/\/example\.com\/dark\.png" alt="GitHub" class="owlat-dark-img"[^>]*;display:none"[^>]*><!--<!\[endif\]-->/
		);
		expect(withDarkIcon('javascript:alert(1)')).toBe(withDarkIcon(''));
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
		const [icon, img] = /<a[^>]*>(<img[^>]*alt="Facebook"[^>]*>)/.exec(
			renderSocialContent(makeContent())
		) as unknown as [string, string];
		expect(img).toContain('width="32" height="32"');
		expect(img).toMatch(/;font-size:1\dpx;/);
		// The dark styles recolour a link, not an image.
		expect(img).not.toContain('color:');
		expect(icon).toContain('style="color:#333333;');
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

	it('draws its own box in a container, under labels that are white because of it', () => {
		const nested = (content: Partial<SocialBlockContent>) => {
			const social = { id: 's', type: 'social', content: makeContent(content) };
			const container = { id: 'c', type: 'container', content: { items: [social] } };
			return renderBlockFragment(container as unknown as EditorBlock);
		};
		const boxed = nested({
			showLabels: true,
			backgroundColor: '#111827',
			paddingTop: 4,
			paddingRight: 24,
			paddingBottom: 4,
			paddingLeft: 24,
			borderWidth: 2,
			borderStyle: 'solid',
			borderColor: '#b91c1c',
		});
		expect(boxed).toMatch(
			/ class="owlat-own-bg" style="background-color:#111827;border:2px solid #b91c1c"><tr><td style="padding:4px 24px 4px 24px">/
		);
		expect(boxed).toContain('color:#ffffff;text-decoration:none">Facebook');
		// Without a box it keeps the spacing between the items of a container.
		expect(nested({})).toContain('<tr><td style="padding:8px 0"><div style="text-align:center;');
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
