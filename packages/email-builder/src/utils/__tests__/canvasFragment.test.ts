// @vitest-environment happy-dom
//
// The canvas shows the renderer's HTML in the author's own signed-in page.
// These nodes must not run anything, leave the Block's box or navigate.
import { describe, expect, it } from 'vitest';
import { renderCanvasBlock } from '@owlat/email-renderer';
import {
	EDITABLE_MARK,
	LINK_ATTRIBUTE,
	parseCanvasFragment,
	patchChildren,
	slotAtMark,
} from '../canvasFragment';
import { createBlock } from '../blocks';
import type { BlockType, EditorBlock } from '../../types';

function parse(html: string): HTMLElement {
	const root = document.createElement('div');
	root.append(parseCanvasFragment(html));
	return root;
}
function render(type: BlockType, content: Record<string, unknown>): HTMLElement {
	const created = createBlock(type);
	const block = { ...created, content: { ...created.content, ...content } } as EditorBlock;
	return parse(renderCanvasBlock(block));
}

describe('parseCanvasFragment', () => {
	it('keeps a colour field from covering the app', () => {
		const attack = 'red;position:fixed;inset:0;z-index:99999;transform:scale(9);margin-top:-900px';
		for (const root of [
			render('button', { text: 'Go', textColor: attack, backgroundColor: attack }),
			render('text', { html: 'Hi', textColor: attack }),
			render('hero', { items: [], backgroundColor: attack }),
		]) {
			for (const el of root.querySelectorAll<HTMLElement>('[style]')) {
				expect(el.getAttribute('style')).not.toMatch(/position|inset|z-index|transform|-900px/);
			}
		}
	});

	it('leaves links nothing to navigate to, and keeps the address readable', () => {
		const root = render('button', { text: 'Go', url: 'https://example.com/x' });
		const link = root.querySelector('a')!;
		expect(link.hasAttribute('href')).toBe(false);
		expect(link.hasAttribute('target')).toBe(false);
		expect(link.getAttribute(LINK_ATTRIBUTE)).toBe('https://example.com/x');
	});

	it('drops elements and attributes that run or load documents', () => {
		const root = parse(
			'<p onclick="x()" id="app">Hi<script>x()</script><img src="a.png" onerror="x()">' +
				'<iframe src="https://example.com"></iframe><svg onload="x()"></svg>' +
				'<form action="/x"><input></form><style>p{color:red}</style><!-- c --></p>'
		);
		expect(root.querySelector('script, iframe, svg, form, input, style')).toBeNull();
		expect(root.innerHTML).not.toMatch(/on(?:click|error|load)|<!--|id=/);
		expect(root.querySelector('img')!.getAttribute('src')).toBe('a.png');
		expect(root.textContent).toBe('Hi');
	});
});

describe('slotAtMark', () => {
	it('puts one slot where the mark is', () => {
		const root = parse(`<div><h2>${EDITABLE_MARK}</h2><p>${EDITABLE_MARK}</p></div>`);
		slotAtMark(root, 'title');
		expect(root.querySelectorAll('slot')).toHaveLength(1);
		expect(root.querySelector('h2 > slot')!.getAttribute('name')).toBe('title');
	});
});

describe('patchChildren', () => {
	it('updates in place, so images do not reload and slots keep their children', () => {
		const root = parse('<div style="padding:1px"><img src="a.png"><slot></slot>old</div>');
		const [image, slot] = [root.querySelector('img'), root.querySelector('slot')];
		patchChildren(
			root,
			parseCanvasFragment(
				'<div style="padding:2px"><img src="a.png"><slot></slot>new<b>x</b></div>'
			)
		);
		expect(root.querySelector('img')).toBe(image);
		expect(root.querySelector('slot')).toBe(slot);
		expect(root.querySelector('div')!.style.padding).toBe('2px');
		expect(root.textContent).toBe('newx');

		patchChildren(root, parseCanvasFragment('<p>only</p>'));
		expect(root.innerHTML).toBe('<p>only</p>');
	});
});
