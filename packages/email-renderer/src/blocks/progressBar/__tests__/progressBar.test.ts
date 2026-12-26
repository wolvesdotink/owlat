import { describe, it, expect } from 'vitest';
import { renderEmailHtml } from '../../../renderer';
import { contrastRatio, parseCssColor } from '@owlat/shared/cssColor';
import type { EditorBlock, ProgressBarBlockContent } from '@owlat/shared';

describe('ProgressBar Block', () => {
	const makeProgressBlock = (content: Partial<ProgressBarBlockContent>): EditorBlock => ({
		id: 'progress-1',
		type: 'progressBar',
		content: {
			value: 75,
			barColor: '#4CAF50',
			trackColor: '#e0e0e0',
			height: 20,
			...content,
		} as ProgressBarBlockContent,
	});

	it('should render progress bar with correct percentage width', () => {
		const html = renderEmailHtml([makeProgressBlock({})], { inlineCss: false });
		expect(html).toContain('width:75%');
	});

	it('should render with custom colors', () => {
		const html = renderEmailHtml(
			[
				makeProgressBlock({
					barColor: '#ff0000',
					trackColor: '#cccccc',
				}),
			],
			{ inlineCss: false }
		);
		expect(html).toContain('background-color:#ff0000');
		expect(html).toContain('background-color:#cccccc');
	});

	it('should clamp value to 0-100 range', () => {
		const html = renderEmailHtml([makeProgressBlock({ value: 150 })], { inlineCss: false });
		expect(html).toContain('width:100%');
	});

	it('should handle zero progress', () => {
		const html = renderEmailHtml([makeProgressBlock({ value: 0 })], { inlineCss: false });
		// At 0%, only the track cell is rendered (no bar cell)
		expect(html).toContain('background-color:#e0e0e0');
		expect(html).not.toContain('background-color:#4CAF50');
	});

	it('should apply border radius', () => {
		const html = renderEmailHtml([makeProgressBlock({ borderRadius: 10 })], { inlineCss: false });
		expect(html).toContain('border-radius:10px');
	});

	it('should use custom maxValue', () => {
		const html = renderEmailHtml([makeProgressBlock({ value: 50, maxValue: 200 })], {
			inlineCss: false,
		});
		expect(html).toContain('width:25%');
	});

	it.each([
		['#fde68a', '#000000'],
		['#4CAF50', '#000000'],
		['#ff0000', '#000000'],
		['hsl(48, 97%, 77%)', '#000000'],
		['#1e3a8a', '#ffffff'],
		['indigo', '#ffffff'],
		['#c0392b', '#ffffff'],
	])('writes the label inside a %s bar in %s, which is readable on it', (barColor, ink) => {
		for (const value of [75, 100]) {
			const html = renderEmailHtml(
				[makeProgressBlock({ value, barColor, showLabel: true, labelPosition: 'inside' })],
				{ inlineCss: false }
			);
			expect(html).toContain(`<span style="color:${ink};`);
		}
		const [label, bar] = [parseCssColor(ink)!, parseCssColor(barColor)!];
		expect(contrastRatio(label, bar)).toBeGreaterThanOrEqual(4.5);
	});
});
