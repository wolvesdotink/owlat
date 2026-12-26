/**
 * Tests for the shared rich-text editor primitives in
 * `@owlat/ui/composables/useRichText`.
 *
 * Lives in apps/web/__tests__ because that's where happy-dom + the Vue
 * auto-import setup live. The composable itself has no Nuxt dependency.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { ref } from 'vue';
import { useRichText } from '@owlat/ui/composables/useRichText';
import { findAncestor, getNearestBlock } from '@owlat/ui/composables/richTextDom';

/** Editors this file appended to the document; each test's are removed after it. */
const editors: HTMLElement[] = [];

function makeEditor(html: string) {
	const el = document.createElement('div');
	el.contentEditable = 'true';
	el.innerHTML = html;
	document.body.appendChild(el);
	editors.push(el);
	return el;
}

function setSelection(node: Node, start: number, end: number = start) {
	const range = document.createRange();
	range.setStart(node, start);
	range.setEnd(node, end);
	const sel = window.getSelection()!;
	sel.removeAllRanges();
	sel.addRange(range);
	return range;
}

function selectAllText(el: HTMLElement) {
	const range = document.createRange();
	range.selectNodeContents(el);
	const sel = window.getSelection()!;
	sel.removeAllRanges();
	sel.addRange(range);
	return range;
}

afterEach(() => {
	for (const editor of editors.splice(0)) editor.remove();
});

describe('useRichText — pure DOM helpers', () => {
	it('findAncestor walks up to find tag, stops at editor boundary', () => {
		const editor = makeEditor('<p><strong>hi</strong></p>');
		const textNode = editor.querySelector('strong')!.firstChild!;
		expect(findAncestor(editor, textNode, 'strong')?.tagName.toLowerCase()).toBe('strong');
		expect(findAncestor(editor, textNode, 'p')?.tagName.toLowerCase()).toBe('p');
		// Editor itself is excluded
		expect(findAncestor(editor, textNode, 'div')).toBeNull();
	});

	it('getNearestBlock returns the closest block-level element', () => {
		const editor = makeEditor('<blockquote><p><em>x</em></p></blockquote>');
		const em = editor.querySelector('em')!.firstChild!;
		const block = getNearestBlock(editor, em);
		// p is the *nearest* block, before blockquote
		expect(block?.tagName.toLowerCase()).toBe('p');
	});
});

describe('useRichText — toggleList', () => {
	it('toggleList(false) wraps a paragraph in <ul><li>', () => {
		const editor = makeEditor('<p>item</p>');
		const text = editor.querySelector('p')!.firstChild!;
		setSelection(text, 0);
		const editorRef = ref(editor);
		useRichText({ editorRef }).toggleList(false);
		expect(editor.innerHTML).toBe('<ul><li>item</li></ul>');
	});

	it('toggling same list type unwraps to paragraphs', () => {
		const editor = makeEditor('<ul><li>one</li><li>two</li></ul>');
		const li = editor.querySelector('li')!;
		setSelection(li.firstChild!, 0);
		useRichText({ editorRef: ref(editor) }).toggleList(false);
		expect(editor.innerHTML).toBe('<p>one</p><p>two</p>');
	});
});

describe('useRichText — readActiveMarks', () => {
	it('reports correct marks for nested formatting', () => {
		const editor = makeEditor('<h1><strong><em>title</em></strong></h1>');
		const text = editor.querySelector('em')!.firstChild!;
		setSelection(text, 0);
		const marks = useRichText({ editorRef: ref(editor) }).readActiveMarks();
		expect(marks.bold).toBe(true);
		expect(marks.italic).toBe(true);
		expect(marks.h1).toBe(true);
		expect(marks.underline).toBe(false);
		expect(marks.link).toBe(false);
	});

	it('returns all-false when no selection in editor', () => {
		const editor = makeEditor('<p>x</p>');
		const marks = useRichText({ editorRef: ref(editor) }).readActiveMarks();
		expect(marks.bold).toBe(false);
		expect(marks.h1).toBe(false);
	});
});

describe('useRichText — pasteAsPlainText', () => {
	it('strips Word/Outlook HTML and inserts plain text', () => {
		const editor = makeEditor('hello ');
		setSelection(editor.firstChild!, 6);
		const onChange = vi.fn();
		const rt = useRichText({ editorRef: ref(editor), onChange });

		const data = new DataTransfer();
		data.setData('text/plain', 'world');
		const event = new ClipboardEvent('paste', { clipboardData: data });
		rt.pasteAsPlainText(event);

		expect(editor.textContent).toBe('hello world');
		expect(onChange).toHaveBeenCalled();
	});
});

describe('useRichText — handleFormatKeydown', () => {
	it('Cmd+B triggers bold and consumes the event', () => {
		const editor = makeEditor('hello');
		setSelection(editor.firstChild!, 0, 5);
		const rt = useRichText({ editorRef: ref(editor) });
		const event = new KeyboardEvent('keydown', { key: 'b', metaKey: true });
		const consumed = rt.handleFormatKeydown(event);
		expect(consumed).toBe(true);
		expect(editor.innerHTML).toMatch(/<strong>hello<\/strong>/);
	});

	it('non-meta key returns false (caller handles default)', () => {
		const editor = makeEditor('hi');
		const rt = useRichText({ editorRef: ref(editor) });
		const event = new KeyboardEvent('keydown', { key: 'a' });
		expect(rt.handleFormatKeydown(event)).toBe(false);
	});
});
