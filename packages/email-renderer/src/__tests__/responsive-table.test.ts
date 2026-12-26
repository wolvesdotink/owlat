import { describe, it, expect } from 'vitest';
import { renderEmailHtml, renderBlockFragment } from '../renderer';
import type { EditorBlock } from '@owlat/shared';

describe('Responsive Table Reflow', () => {
	const tableBlock: EditorBlock = {
		id: 'tbl-1',
		type: 'table',
		content: {
			headers: ['Name', 'Price', 'Qty'],
			rows: [
				['Widget A', '$10', '5'],
				['Widget B', '$20', '3'],
			],
			headerBackgroundColor: '#f5f5f5',
			headerTextColor: '#333',
			borderColor: '#e0e0e0',
			striped: true,
			stripeColor: '#fafafa',
			cellPadding: 8,
			textAlign: 'left',
		},
	};

	it('default mode renders basic table', () => {
		const html = renderBlockFragment(tableBlock);
		expect(html).toContain('<table');
		expect(html).toContain('Name');
		expect(html).not.toContain('owlat-stack');
	});

	it('stack mode repeats the column names inside the cells', () => {
		const block = {
			...tableBlock,
			content: { ...tableBlock.content, responsiveMode: 'stack' as const },
		};
		const html = renderEmailHtml([block]);
		expect(html).toContain('>Name</span>');
		expect(html).toContain('>Price</span>');
		expect(html).toContain('>Qty</span>');
		// Should inject responsive CSS rules
		expect(html).toContain('.owlat-table-stack td{');
	});

	it('scroll mode scrolls on iPhones only', () => {
		const block = {
			...tableBlock,
			content: { ...tableBlock.content, responsiveMode: 'scroll' as const },
		};
		const html = renderEmailHtml([block]);
		// Some Android apps cut a scroll box off, so none may stand outside the condition.
		const scrolling = /@supports \(-webkit-touch-callout:none\)\{(?:[^{}]*\{[^{}]*\})*\}/;
		expect(scrolling.exec(html)?.[0]).toContain('.owlat-table-scroll{');
		expect(html.replace(scrolling, '')).not.toMatch(/overflow(?:-x)?:(?:auto|scroll)/);
	});

	it('scroll mode breaks words only where they do not fit on a phone', () => {
		const box = (headers: string[]) =>
			/<div class="([^"]*owlat-table-scroll[^"]*)"/.exec(
				renderBlockFragment({
					...tableBlock,
					content: { ...tableBlock.content, headers, rows: [], responsiveMode: 'scroll' as const },
				})
			)?.[1];
		expect(box(['Order number', 'Article', 'Price'])).toBe('owlat-table-scroll');
		expect(box(['Order number', 'Article', 'Price', 'Quantity', 'Colour', 'Delivery'])).toBe(
			'owlat-table-scroll owlat-table-fit'
		);
	});

	it('hide-columns mode adds hide class to marked columns', () => {
		const block = {
			...tableBlock,
			content: {
				...tableBlock.content,
				responsiveMode: 'hide-columns' as const,
				hideOnMobileColumns: [2], // hide Qty column
			},
		};
		const html = renderBlockFragment(block);
		expect(html).toContain('owlat-hide-col');
	});
});
