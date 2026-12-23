import { describe, it, expect } from 'vitest';
import { renderEmailHtml } from '../../../renderer';
import type { EditorBlock, CarouselBlockContent } from '@owlat/shared';

const styleText = (html: string): string =>
	(html.match(/<style[^>]*>[\s\S]*?<\/style>/g) ?? []).join('\n');

describe('Carousel Block', () => {
	const makeCarouselBlock = (content: Partial<CarouselBlockContent>): EditorBlock => ({
		id: 'carousel-1',
		type: 'carousel',
		content: {
			images: [
				{ src: 'https://example.com/img1.jpg', alt: 'Image 1' },
				{ src: 'https://example.com/img2.jpg', alt: 'Image 2' },
				{ src: 'https://example.com/img3.jpg', alt: 'Image 3' },
			],
			...content,
		} as CarouselBlockContent,
	});

	it('should render carousel with radio inputs', () => {
		const html = renderEmailHtml([makeCarouselBlock({})], { inlineCss: false });
		expect(html).toContain('type="radio"');
		expect(html).toContain('checked="checked"');
	});

	it('should render all images', () => {
		const html = renderEmailHtml([makeCarouselBlock({})], { inlineCss: false });
		expect(html).toContain('img1.jpg');
		expect(html).toContain('img2.jpg');
		expect(html).toContain('img3.jpg');
	});

	it('should render navigation dots', () => {
		const html = renderEmailHtml([makeCarouselBlock({})], { inlineCss: false });
		expect(html).toContain('border-radius:50%');
	});

	it('should render thumbnail strip when configured', () => {
		const html = renderEmailHtml([makeCarouselBlock({ thumbnailWidth: 60 })], { inlineCss: false });
		expect(html.match(/<img[^>]*width="60"/g)).toHaveLength(3);
	});

	it('should render link-wrapped images', () => {
		const block = makeCarouselBlock({
			images: [
				{
					src: 'https://example.com/img1.jpg',
					alt: 'Image 1',
					linkUrl: 'https://example.com/page1',
				},
			],
		});
		const html = renderEmailHtml([block], { inlineCss: false });
		expect(html).toContain('href="https://example.com/page1"');
	});

	it('should return empty for no images', () => {
		const html = renderEmailHtml([makeCarouselBlock({ images: [] })], { inlineCss: false });
		// Should not contain carousel-related markup
		expect(html).not.toContain('type="radio"');
	});

	it('should apply border radius to images', () => {
		const html = renderEmailHtml([makeCarouselBlock({ borderRadius: 8 })], { inlineCss: false });
		expect(html).toContain('border-radius:8px');
	});

	it('should wrap radio inputs in MSO conditional comments', () => {
		const html = renderEmailHtml([makeCarouselBlock({})], { inlineCss: false });
		expect(html).toContain('<!--[if !mso]><!-->');
		expect(html).toContain('<!--<![endif]-->');
	});

	const OUTLOOK_HIDDEN = /<!--\[if !mso\]><!-->[\s\S]*?<!--<!\[endif\]-->/g;
	const bodyOf = (html: string): string => html.slice(html.indexOf('<body'));
	const carouselCss = (html: string): string =>
		styleText(html)
			.split('\n')
			.filter((line) => line.includes('.owlat-car-'))
			.join('\n');

	it('renders the same HTML twice, with ids taken from the block id', () => {
		const block = makeCarouselBlock({});
		const html = renderEmailHtml([block]);
		expect(renderEmailHtml([block])).toBe(html);
		expect(html).toContain('id="owlat-car-carousel-1-0"');
		expect(html).toContain('for="owlat-car-carousel-1-0"');
	});

	it('shows only the first slide and no controls when no CSS is applied', () => {
		const body = bodyOf(renderEmailHtml([makeCarouselBlock({ thumbnailWidth: 60 })]));
		const slides = body.match(/<div class="owlat-car-slide [^>]*>/g) ?? [];
		expect(slides).toHaveLength(3);
		expect(slides.map((slide) => slide.includes('display:none'))).toEqual([false, true, true]);
		const controls = body.match(/<div class="owlat-car-nav"[^>]*>/g) ?? [];
		expect(controls).toHaveLength(2);
		for (const control of controls) expect(control).toContain('display:none');
		for (const input of body.match(/<input[^>]*>/g) ?? []) expect(input).toContain('display:none');
	});

	it('sends Outlook desktop the first image only', () => {
		const body = bodyOf(renderEmailHtml([makeCarouselBlock({ thumbnailWidth: 60 })]));
		const outlook = body.replace(OUTLOOK_HIDDEN, '');
		expect(outlook.match(/<img/g)).toHaveLength(1);
		expect(outlook).toContain('img1.jpg');
		expect(outlook).not.toMatch(/<input|<label/);
	});

	it('sizes slides in pixels inside the padding of the block', () => {
		const html = renderEmailHtml([
			makeCarouselBlock({ paddingLeft: 24, paddingRight: 24, marginLeft: 6, marginRight: 6 }),
		]);
		const slide = bodyOf(html).match(/<img[^>]*img1\.jpg[^>]*>/)?.[0];
		expect(slide).toContain('width="540"');
		expect(slide).toContain('width:100%');
	});

	it('only changes slides and controls through a checked radio', () => {
		const css = carouselCss(renderEmailHtml([makeCarouselBlock({})]));
		expect(css).toContain('.owlat-car-1:checked~div .owlat-car-s1');
		const inner = css.slice(css.indexOf('{') + 1);
		const selectors = [...inner.matchAll(/([^{}]+)\{[^{}]*\}/g)].flatMap((m) => m[1]!.split(','));
		expect(selectors.length).toBeGreaterThan(3);
		for (const selector of selectors) expect(selector).toMatch(/\.[\w-]+:checked/);
	});

	it('keeps the CSS small and shares it between carousels', () => {
		const images = Array.from({ length: 8 }, (_, i) => ({
			src: `https://example.com/${i}.jpg`,
			alt: `Image ${i}`,
		}));
		const block = makeCarouselBlock({ images, thumbnailWidth: 60 });
		const one = carouselCss(renderEmailHtml([block]));
		const two = carouselCss(renderEmailHtml([block, { ...block, id: 'carousel-2' }]));
		expect(one.length).toBeLessThan(1000);
		expect(two).toBe(one);
	});

	it('keeps only colour values in the controls', () => {
		const html = renderEmailHtml([
			makeCarouselBlock({
				iconColor: 'red}body{display:none}',
				iconInactiveColor: '#ccc}p{color:red}',
				thumbnailWidth: 60,
			}),
		]);
		expect(html).not.toContain('body{display:none}');
		expect(html).not.toContain('p{color:red}');
		// An invalid icon colour falls back to the theme's primary colour.
		expect(html).toMatch(/<label[^>]*color:#c4785a/);
		expect(html).toMatch(/<label[^>]*solid #cccccc/);
	});

	it('uses a valid icon colour unchanged', () => {
		const html = renderEmailHtml([makeCarouselBlock({ iconColor: 'rgb(10, 20, 30)' })]);
		expect(html).toMatch(/<label[^>]*color:rgb\(10, 20, 30\)/);
	});
});
