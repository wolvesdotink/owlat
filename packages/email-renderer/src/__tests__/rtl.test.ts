/**
 * What a right-to-left document changes in the blocks: the default alignment
 * and the spacing beside bullets, labels and arrows mirror, an alignment the
 * author chose does not.
 */
import { describe, expect, it } from 'vitest';
import type { EditorBlock } from '@owlat/shared';
import { renderEmailHtml } from '../renderer';

const block = (type: string, content: Record<string, unknown>): EditorBlock =>
	({ id: 'b', type, content }) as unknown as EditorBlock;
const render = (item: EditorBlock, direction?: 'ltr' | 'rtl') =>
	renderEmailHtml([item], { direction, inlineCss: false });

describe('right-to-left documents', () => {
	const text = (textAlign?: string) =>
		block('text', { html: 'مرحبا', blockType: 'paragraph', fontSize: 16, textAlign });

	it('declares the direction on the content too, for clients that drop <html>', () => {
		expect(render(text(), 'rtl')).toContain('<div class="owlat-wrap" dir="rtl"');
		expect(render(text())).not.toContain('dir=');
	});

	it('declares the language on the content too, unless nobody knows it', () => {
		const wrap = (lang: string | null | undefined, direction?: 'rtl') =>
			/<div class="owlat-wrap"([^>]*) style=/.exec(
				renderEmailHtml([text()], { lang, direction })
			)?.[1];
		expect(wrap('de')).toBe(' lang="de"');
		expect(wrap('ar', 'rtl')).toBe(' dir="rtl" lang="ar"');
		expect(wrap(undefined)).toBe(' lang="en"');
		expect(wrap(null)).toBe('');
	});

	it('leaves default text to the document and keeps an explicit left alignment', () => {
		expect(render(text(), 'rtl')).not.toContain('text-align:left');
		expect(render(text('left'), 'rtl')).toContain('text-align:left');
		expect(render(text('left'))).not.toContain('text-align:left');
	});

	it('moves the accordion arrow to the left edge', () => {
		const accordion = block('accordion', { sections: [{ id: 's', title: 'A', items: [] }] });
		expect(render(accordion, 'rtl')).toContain('float:left');
		expect(render(accordion, 'rtl')).not.toContain('float:right');
		expect(render(accordion)).toContain('float:right');
	});

	it('puts the bullet gap between the bullet and its text', () => {
		const list = block('list', { items: ['A', 'B'], listType: 'bullet', itemSpacing: 6 });
		expect(render(list, 'rtl')).toContain('padding:0 0 6px 8px;width:24px');
		expect(render(list)).toContain('padding:0 8px 6px 0;width:24px');
	});

	it('mirrors the progress bar ends and its label', () => {
		const bar = block('progressBar', {
			value: 50,
			height: 20,
			borderRadius: 10,
			showLabel: true,
			labelPosition: 'right',
		});
		const rtl = render(bar, 'rtl');
		expect(rtl.indexOf('border-radius:0 10px 10px 0')).toBeLessThan(
			rtl.indexOf('border-radius:10px 0 0 10px')
		);
		expect(rtl).toContain('padding:0 8px 0 0;vertical-align:middle;text-align:left');
		expect(render(bar)).toContain('padding:0 0 0 8px;vertical-align:middle;text-align:right');
	});
});
