import { describe, it, expect } from 'vitest';
import { analyzeEmail } from '../analyzer';
import { getEmailHealthScore } from '../emailHealthScore';
import { renderEmailHtml } from '../renderer';
import type { EditorBlock, ImageBlockContent } from '@owlat/shared';

describe('analyzeEmail', () => {
	const minimalHtml =
		'<html><body><p>Hello world, this is a test email with enough text content to pass the threshold check for having text content in the analysis.</p></body></html>';

	it('returns linkCount, hasTextContent, textToImageRatio, displayNoneCount', () => {
		const result = analyzeEmail(minimalHtml);
		expect(result).toHaveProperty('linkCount');
		expect(result).toHaveProperty('hasTextContent');
		expect(result).toHaveProperty('textToImageRatio');
		expect(result).toHaveProperty('displayNoneCount');
	});

	it('counts <a tags correctly', () => {
		const html =
			'<html><body><a href="https://a.com">A</a> text <a href="https://b.com">B</a> more <a href="https://c.com">C</a></body></html>';
		const result = analyzeEmail(html);
		expect(result.linkCount).toBe(3);
	});

	it('hasTextContent is true for text-heavy HTML', () => {
		const result = analyzeEmail(minimalHtml);
		expect(result.hasTextContent).toBe(true);
	});

	it('hasTextContent is false for image-only HTML', () => {
		const html = '<html><body><img src="a.jpg" /><img src="b.jpg" /></body></html>';
		const result = analyzeEmail(html);
		expect(result.hasTextContent).toBe(false);
	});

	it('calculates textToImageRatio correctly', () => {
		const html =
			'<html><body><p>Some reasonable text content here</p><img src="a.jpg" /></body></html>';
		const result = analyzeEmail(html);
		expect(result.textToImageRatio).toBeGreaterThan(0);
		expect(result.imageCount).toBe(1);
	});

	it('displayNoneCount subtracts 2 for preheader divs', () => {
		// 2 display:none from preheader + 1 extra
		const html =
			'<html><body><div style="display:none">preheader</div><div style="display:none">padding</div><div style="display:none">hidden</div></body></html>';
		const result = analyzeEmail(html);
		expect(result.displayNoneCount).toBe(1);
	});

	it('displayNoneCount is 0 when only preheader display:none exists', () => {
		const html =
			'<html><body><div style="display:none">preheader</div><div style="display:none">padding</div><p>content</p></body></html>';
		const result = analyzeEmail(html);
		expect(result.displayNoneCount).toBe(0);
	});

	it('warns when link count exceeds 60', () => {
		const links = Array.from(
			{ length: 61 },
			(_, i) => `<a href="https://example.com/${i}">Link ${i}</a>`
		).join('');
		const html = `<html><body>${links}</body></html>`;
		const result = analyzeEmail(html);
		expect(result.warnings.some((w) => w.includes('link count'))).toBe(true);
	});

	it('warns for image-only email', () => {
		const html = '<html><body><img src="a.jpg" /><img src="b.jpg" /></body></html>';
		const result = analyzeEmail(html);
		expect(result.warnings.some((w) => w.includes('image-only'))).toBe(true);
	});

	it('warns for low text-to-image ratio', () => {
		const html =
			'<html><body><p>Hi</p><img src="a.jpg" /><img src="b.jpg" /><img src="c.jpg" /></body></html>';
		const result = analyzeEmail(html);
		expect(result.warnings.some((w) => w.includes('text-to-image ratio'))).toBe(true);
	});

	it('warns when subject line exceeds 70 chars', () => {
		const result = analyzeEmail(minimalHtml, { subjectLine: 'A'.repeat(71) });
		expect(result.warnings.some((w) => w.includes('Subject line'))).toBe(true);
	});

	it('warns for ALL CAPS subject line', () => {
		const result = analyzeEmail(minimalHtml, { subjectLine: 'BUY NOW FREE SALE' });
		expect(result.warnings.some((w) => w.includes('ALL CAPS'))).toBe(true);
	});

	it('does not warn for normal subject line', () => {
		const result = analyzeEmail(minimalHtml, { subjectLine: 'Your weekly update' });
		expect(result.warnings.some((w) => w.includes('Subject line'))).toBe(false);
		expect(result.warnings.some((w) => w.includes('ALL CAPS'))).toBe(false);
	});
});

describe('analyzeEmail: style checks', () => {
	const page = (...styles: string[]) =>
		`<html><head>${styles.map((css) => `<style>${css}</style>`).join('')}</head><body><p>Hi</p></body></html>`;
	const filler = (length: number) => '.a{}'.repeat(length / 4);
	const cssWarnings = (html: string) =>
		analyzeEmail(html).warnings.filter((w) => w.includes('CSS'));

	it('has nothing to say about the CSS of a plain email', () => {
		const html = renderEmailHtml([
			{
				id: 't',
				type: 'text',
				content: {
					html: '<p>Hello</p>',
					blockType: 'paragraph',
					fontSize: 16,
					textColor: '#333333',
				},
			},
		]);
		const result = analyzeEmail(html, { includeBreakdown: true });
		expect(cssWarnings(html)).toEqual([]);
		expect(result.exceedsGmailCssLimit).toBe(false);
		expect(result.cssValidationIssues).toBeUndefined();
		expect(result.optimizations!.filter((o) => o.category === 'css')).toEqual([]);
	});

	it('counts the characters of every <style> together against the Gmail limit', () => {
		const atLimit = page(filler(8192), filler(8192));
		expect(analyzeEmail(atLimit).exceedsGmailCssLimit).toBe(false);
		expect(cssWarnings(atLimit)).toEqual([
			expect.stringContaining('100% of the 16,384 characters'),
		]);

		const over = page(filler(8192), filler(8196));
		expect(analyzeEmail(over).exceedsGmailCssLimit).toBe(true);
		expect(cssWarnings(over)).toEqual([
			expect.stringMatching(/16,388 characters.*limit of 16,384.*every <style> block after it/),
		]);

		// Gmail counts characters, so text outside ASCII is not over by its bytes.
		const wide = page(`/*${'ä'.repeat(10_000)}*/`);
		expect(analyzeEmail(wide).styleBlockSizeBytes).toBeGreaterThan(16_384);
		expect(analyzeEmail(wide).exceedsGmailCssLimit).toBe(false);
	});

	it('reports a string only when it is not closed', () => {
		const issues = (...styles: string[]) => analyzeEmail(page(...styles)).cssValidationIssues;
		expect(issues('a[href="x"] b[title="it\'s"]{color:red}')).toBeUndefined();
		expect(issues('/* don\'t { */a{content:"\\"}"}')).toBeUndefined();
		const unclosed = ['Possible unclosed string in CSS'];
		expect(issues('a{content:"x;\n}')).toEqual(unclosed);
		expect(issues("a{color:red}b[title='x]{}")).toContain(unclosed[0]);
		expect(issues('a{}/*"*/', '/*"*/b{}')).toBeUndefined();
	});
});

describe('getEmailHealthScore — accessibility sub-score', () => {
	const html =
		'<html><body><p>Enough copy here to count as real text content for the analyzer.</p></body></html>';
	const imageBlock = (content: Partial<ImageBlockContent>): EditorBlock => ({
		id: 'img-1',
		type: 'image',
		content: {
			src: 'https://example.com/a.png',
			alt: '',
			width: 100,
			align: 'center',
			...content,
		} as ImageBlockContent,
	});

	it('penalizes an image with no alt text', () => {
		const score = getEmailHealthScore([imageBlock({})], html);
		expect(score.accessibility).toBeLessThan(100);
		expect(score.recommendations.some((r) => r.category === 'accessibility')).toBe(true);
	});

	it('treats a decorative image as satisfying the alt-text requirement', () => {
		const score = getEmailHealthScore([imageBlock({ decorative: true })], html);
		expect(score.accessibility).toBe(100);
		expect(score.recommendations.some((r) => r.category === 'accessibility')).toBe(false);
	});

	it('treats a described image as satisfying the alt-text requirement', () => {
		const score = getEmailHealthScore([imageBlock({ alt: 'A red bicycle' })], html);
		expect(score.accessibility).toBe(100);
	});
});
