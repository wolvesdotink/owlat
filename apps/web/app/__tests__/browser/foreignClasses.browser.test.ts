/**
 * HTML somebody else wrote, held by the text editors of the app's own page.
 *
 * The app's stylesheet applies there, so a class such as `fixed` in a quoted
 * mail could lay a link over the whole app. Only a browser with that
 * stylesheet shows whether it does: each test asks what lies in the corner of
 * the window, far from the editor. The drags are Chrome's own, because what a
 * dropped selection brings along is up to the browser.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { mount } from '@vue/test-utils';
import PostboxBasicEditor from '~/components/postbox/PostboxBasicEditor.vue';
import { buildQuotedReply } from '~/composables/postbox/usePostboxQuotedText';
import type { EditorSnippet } from '~/composables/postbox/usePostboxSnippetPicker';
import { mountBuilder, openPanel, openText, text } from './emailBuilderHarness';

// The editor's AI helpers import the generated API; nothing here calls them.
vi.mock('@owlat/api', () => {
	const anyPath: unknown = new Proxy(function () {}, { get: () => anyPath, apply: () => anyPath });
	return { api: anyPath };
});
vi.stubGlobal('useToast', () => ({ showToast: () => {} }));
vi.stubGlobal('requireConvex', () => {
	throw new Error('the editor never calls the backend');
});

const COVER = '<a class="fixed inset-0 z-50" href="https://example.com/">Sign in again</a>';

/** What of `editor` lies in the corner of the window. */
function inCorner(editor: Element) {
	const el = document.elementFromPoint(5, 5);
	return el !== editor && editor.contains(el) ? el : null;
}

let host: HTMLElement;
beforeEach(() => {
	host = document.createElement('div');
	host.style.cssText = 'position:absolute;left:400px;top:300px;width:400px;height:200px';
	document.body.append(host);
});
afterEach(() => host.remove());

function mountEditor(modelValue: string) {
	const wrapper = mount(PostboxBasicEditor, {
		attachTo: host,
		props: { modelValue, snippetInsert: { variableContext: {} } },
		global: {
			stubs: {
				PostboxEditorToolbar: true,
				PostboxFloatingFormatBar: true,
				PostboxRewriteLayer: true,
				PostboxSnippetSurface: true,
				PostboxEmojiPicker: true,
			},
		},
	});
	return { wrapper, editor: wrapper.get<HTMLElement>('[role="textbox"]').element };
}

/** Drag all of `source`'s text, held at its first letters, to `target`. */
async function dragText(
	source: Element,
	target: Element,
	targetPosition: { x: number; y: number }
) {
	window.getSelection()!.selectAllChildren(source);
	await userEvent.dragAndDrop(source, target, { sourcePosition: { x: 8, y: 8 }, targetPosition });
}

/** Text of another page. The transform holds its fixed parts in place, as a frame does. */
function foreignPage(): HTMLElement {
	const page = document.createElement('p');
	page.style.cssText = 'position:absolute;left:0;top:500px;width:300px;transform:scale(1)';
	page.innerHTML =
		'One<b class="fixed inset-0">Two</b>' +
		'<b style="position:fixed;left:0;top:0;color:#ff0000">Three</b>';
	document.body.append(page);
	onTestFinished(() => page.remove());
	return page;
}

describe('foreign HTML in the composer', () => {
	it('stays inside the editor when it is quoted', () => {
		const { editor } = mountEditor(
			buildQuotedReply(
				{ fromAddress: 'ada@example.com', receivedAt: 0, htmlBodyInline: `<p>Hi</p>${COVER}` },
				true
			)
		);
		expect(editor.querySelector('.gmail_quote a')!.textContent).toBe('Sign in again');
		expect(inCorner(editor)).toBeNull();
	});

	it('stays inside the editor when it is a saved reply', () => {
		const { wrapper, editor } = mountEditor('');
		const reply: EditorSnippet = { _id: 'r', name: 'Reply', shortcut: 'r', bodyHtml: COVER };
		(wrapper.vm as unknown as { insertSnippet: (reply: EditorSnippet) => void }).insertSnippet(
			reply
		);
		expect(editor.textContent).toBe('Sign in again');
		expect(inCorner(editor)).toBeNull();
	});

	it('stays inside the editor when it is dropped there, with its own styles too', async () => {
		const { editor } = mountEditor('');
		await dragText(foreignPage(), editor, { x: 20, y: 20 });
		expect(editor.textContent).toBe('OneTwoThree');
		expect(editor.innerHTML).toContain('color: rgb(255, 0, 0)');
		expect(inCorner(editor)).toBeNull();
	});

	it('leaves a move inside the editor to the browser, and still cleans the next drop', async () => {
		const { editor } = mountEditor('<p>A</p><p>B</p>');
		await dragText(editor.firstElementChild!, editor.lastElementChild!, { x: 300, y: 8 });
		expect(editor.textContent).toBe('BA');
		document.execCommand('undo');
		expect(editor.innerHTML).toBe('<p>A</p><p>B</p>');
		await dragText(foreignPage(), editor.lastElementChild!, { x: 300, y: 8 });
		expect(editor.textContent).toBe('ABOneTwoThree');
		expect(inCorner(editor)).toBeNull();
	});
});

describe('foreign HTML in the email builder', () => {
	// A variable chip keeps the page's styles, so its class is worth a try.
	it.each([
		COVER.replace('fixed', 'variable-tag fixed'),
		'<a class="variable-tag -translate-y-full -translate-x-1/2" style="display:block;width:2000px;height:2000px" href="https://example.com/">Sign in again</a>',
	])('stays inside the block on the canvas: %s', async (link) => {
		await mountBuilder([text(`<p>Hi</p>${link}`)]);
		const editor = await openText();
		expect(editor.querySelector('a')!.textContent).toBe('Sign in again');
		expect(inCorner(editor)).toBeNull();
	});

	it('stays inside the field of the panel, which keeps its class names for custom CSS', async () => {
		const { editor, save } = await openPanel(`<p>${COVER}</p>`);
		expect(inCorner(editor)).toBeNull();
		await userEvent.keyboard('!');
		expect(await save()).toContain('class="fixed inset-0 z-50"');
	});

	it('is cleaned when it is dropped after a drag whose end nobody reported', async () => {
		await mountBuilder([text('<p>A</p><p>B</p>')]);
		const editor = await openText();
		window.getSelection()!.selectAllChildren(editor.firstElementChild!);
		// WebKit sends no `dragend` when a drag is given up.
		editor.firstElementChild!.dispatchEvent(
			new DragEvent('dragstart', { bubbles: true, dataTransfer: new DataTransfer() })
		);
		await dragText(foreignPage(), editor.lastElementChild!, { x: 200, y: 8 });
		expect(editor.textContent).toBe('ABOneTwoThree');
		expect(editor.innerHTML).not.toMatch(/fixed/);
	});
});
