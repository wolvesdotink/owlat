import { describe, it, expect } from 'vitest';
import { imageModule } from '../index';
import { validateBlocks } from '../../../validator';
import { renderEmailHtml } from '../../../renderer';
import { simulateEmailClient } from '../../../simulators/simulate';
import type { EditorBlock, ImageBlockContent } from '@owlat/shared';
import type { RenderArgs } from '../../_module';
import type { RenderContext } from '../../../types';

const ctx = { baseWidth: 600, linkTransform: undefined } as RenderContext;
const args = (
	content: ImageBlockContent,
	placement: 'root' | 'column' = 'root'
): RenderArgs<'image'> => ({
	block: { id: 'b1', type: 'image', content },
	content,
	ctx,
	width: 600,
	placement,
	walk: () => '',
});

describe('image width on a phone', () => {
	const picture = { src: 'https://example.com/img.jpg', alt: '', align: 'center' } as const;
	const inColumn = (content: ImageBlockContent) => ({ ...args(content, 'column'), width: 266 });

	it('fills its box at 100%, with the pixel width only as the attribute for Outlook', () => {
		const html = imageModule.html(inColumn({ ...picture, width: 100 }));
		expect(html).toMatch(/<table width="100%"[^>]*><tr><td><img [^>]*width="266"[^>]*>/);
		expect(html).toContain('width:100%;border:0');
		expect(html).not.toContain('width:266px');
	});

	it('keeps the size of a narrower image', () => {
		const html = imageModule.html(inColumn({ ...picture, width: 50 }));
		expect(html).toContain('width="133"');
		expect(html).toContain('width:133px;max-width:100%');
	});

	it('gives a narrower fluid image a full-width table to grow in', () => {
		const html = imageModule.html(inColumn({ ...picture, width: 50, fluidOnMobile: true }));
		expect(html).toMatch(/<table class="owlat-col-table"[^>]*><tr><td><img [^>]*owlat-fluid-img/);
	});

	it('drops a fixed height on a phone, so the image keeps its proportions', () => {
		const block = { id: 'i', type: 'image', content: { ...picture, width: 100, height: 300 } };
		const html = renderEmailHtml([block as EditorBlock, block as EditorBlock]);
		expect(html).toContain('height:300px');
		expect(html).toContain('class="owlat-img-height"');
		expect(html.split('.owlat-img-height{height:auto!important}')).toHaveLength(2);
	});
});

describe('imageModule.html', () => {
	it('renders image with correct attributes', () => {
		const content: ImageBlockContent = {
			src: 'https://example.com/img.jpg',
			alt: 'Test image',
			width: 100,
			align: 'center',
		};
		const result = imageModule.html(args(content));
		expect(result).toContain('src="https://example.com/img.jpg"');
		expect(result).toContain('alt="Test image"');
		expect(result).toContain('width="600"');
		expect(result).toContain('align="center"');
	});

	it('includes border="0" on img tag', () => {
		const result = imageModule.html(
			args({ src: 'https://example.com/img.jpg', alt: '', width: 100, align: 'center' })
		);
		expect(result).toContain('border="0"');
		expect(result).toContain('border:0');
		expect(result).toContain('outline:none');
	});

	it('returns empty string when no src (via isEmpty)', () => {
		const content: ImageBlockContent = { src: '', alt: '', width: 100, align: 'center' };
		expect(imageModule.isEmpty!(content)).toBe(true);
		expect(imageModule.html(args(content))).toBe('');
	});

	it('wraps in link when linkUrl provided', () => {
		const result = imageModule.html(
			args({
				src: 'https://example.com/img.jpg',
				alt: 'Linked',
				width: 50,
				align: 'center',
				linkUrl: 'https://example.com',
			})
		);
		expect(result).toContain('href="https://example.com"');
		expect(result).toContain('<a ');
		expect(result).toContain('target="_blank"');
	});

	it('applies border radius', () => {
		const result = imageModule.html(
			args({
				src: 'https://example.com/img.jpg',
				alt: '',
				width: 100,
				align: 'center',
				borderRadius: 8,
			})
		);
		expect(result).toContain('border-radius:8px');
	});

	it('emits a padding cell at column placement', () => {
		const result = imageModule.html(
			args({ src: 'https://example.com/img.jpg', alt: '', width: 100, align: 'center' }, 'column')
		);
		expect(result).toContain('padding:8px 0');
		expect(result).toContain('<img');
	});
});

describe('dark-mode picture', () => {
	const LIGHT = 'https://example.com/logo.png';
	const LIGHT_2X = 'https://example.com/logo@2x.png';
	const DARK = 'https://example.com/logo-dark.png';
	const pair: ImageBlockContent = {
		src: LIGHT,
		srcset: `${LIGHT_2X} 2x`,
		sizes: '100vw',
		darkSrc: DARK,
		alt: 'Logo',
		width: 100,
		align: 'center',
	};
	const render = (content: ImageBlockContent): string =>
		renderEmailHtml([{ id: 'i', type: 'image', content }]);
	const images = (html: string): string[] => html.match(/<img\b[^>]*>/g) ?? [];
	/** The file a screen with two pixels per point loads for the image with `className`. */
	const fileAt2x = (html: string, className: string): string | undefined => {
		const image = images(html).find((tag) => tag.includes(className)) ?? '';
		return (/ srcset="(\S+) 2x"/.exec(image) ?? / src="([^"]*)"/.exec(image))?.[1];
	};

	it('shows its own file on a sharp screen', () => {
		const { html } = simulateEmailClient(render(pair), 'appleMail', { colorScheme: 'dark' });
		expect(fileAt2x(html, 'owlat-light-img')).toBe(LIGHT_2X);
		expect(fileAt2x(html, 'owlat-dark-img')).toBe(DARK);
	});

	it('takes neither srcset nor sizes from the light picture', () => {
		const [light, dark] = images(render(pair));
		expect(light).toContain(`srcset="${LIGHT_2X} 2x" sizes="100vw"`);
		expect(dark).toContain(`src="${DARK}"`);
		expect(dark).not.toMatch(/ (?:srcset|sizes)=/);
	});

	it('is left out of Outlook on Windows, which draws a hidden image', () => {
		const shown = images(simulateEmailClient(render(pair), 'outlookDesktop').html);
		expect(shown).toHaveLength(1);
		expect(shown[0]).toContain(`src="${LIGHT}"`);
	});

	it('sits in the same link as the light picture', () => {
		const html = render({ ...pair, linkUrl: 'https://example.com/shop' });
		const link =
			/<a href="https:\/\/example\.com\/shop"[^>]*>([\s\S]*?)<\/a>/.exec(html)?.[1] ?? '';
		expect(images(link)).toHaveLength(2);
	});

	it.each(['', '   ', 'data:image/png;base64,AA'])(
		'leaves the light picture alone when it has no usable address: "%s"',
		(darkSrc) => {
			expect(render({ ...pair, darkSrc })).toBe(render({ ...pair, darkSrc: undefined }));
		}
	);
});

describe('decorative images', () => {
	const decorative: ImageBlockContent = {
		src: 'https://example.com/ornament.png',
		alt: '',
		width: 100,
		align: 'center',
		decorative: true,
	};

	// The alignment table already carries role="presentation", so assert on the
	// <img> tags specifically.
	const presentationalImages = (html: string) =>
		(html.match(/<img[^>]*role="presentation"/g) ?? []).length;

	it('renders an intentional empty alt plus role="presentation"', () => {
		const result = imageModule.html(args(decorative));
		expect(result).toContain('alt=""');
		expect(presentationalImages(result)).toBe(1);
	});

	it('drops any leftover alt text and the link aria-label', () => {
		const result = imageModule.html(
			args({ ...decorative, alt: 'stale text', linkUrl: 'https://example.com' })
		);
		expect(result).not.toContain('stale text');
		expect(result).not.toContain('aria-label');
	});

	it('marks both variants of a dark-mode pair as presentational', () => {
		const result = imageModule.html(
			args({ ...decorative, darkSrc: 'https://example.com/ornament-dark.png' })
		);
		expect(presentationalImages(result)).toBe(2);
	});

	it('leaves non-decorative images without a presentation role', () => {
		const result = imageModule.html(args({ ...decorative, decorative: false, alt: 'A logo' }));
		expect(result).toContain('alt="A logo"');
		expect(presentationalImages(result)).toBe(0);
	});

	it('satisfies the missing-alt audit', () => {
		const result = validateBlocks([{ id: 'b1', type: 'image', content: decorative }], {
			accessibilityAudit: true,
		});
		expect(result.issues.some((i) => i.code === 'IMAGE_NO_ALT')).toBe(false);
	});

	it('still reports missing alt when the image is not decorative', () => {
		const content: ImageBlockContent = { ...decorative, decorative: false };
		const result = validateBlocks([{ id: 'b1', type: 'image', content }], {
			accessibilityAudit: true,
		});
		expect(result.issues.some((i) => i.code === 'IMAGE_NO_ALT')).toBe(true);
	});
});
