// @vitest-environment happy-dom
//
// A picture attached to a message is named by its part (`cid:`) in a block, and
// shown from a URL that expires. Whatever way it is copied, the block a paste
// writes has to name the part.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import type { ImageBlockContent, TextBlockContent } from '../../types';
import { EmailBuilderHandlersKey } from '../../composables/useEmailBuilderHandlers';
import RichTextEditor from '../../components/panel/RichTextEditor.vue';
import { writtenHostImages } from '../hostImages';
import { htmlToBlocks } from '../htmlToBlocks';
import { copyFromEditor, pasteIntoEditor } from '../textClipboard';

const URL = 'https://files.example.com/a1?expires=1&key=2';
const CID = 'cid:a1@owlat.inline';
const imageUrl = (src: string) => (src === CID ? URL : undefined);

const SHOWN_URL = URL.replace('&', '&amp;');
/** The picture as the builder shows it, and as plain writing does. */
const IN_DESIGN = `<img src="${SHOWN_URL}" data-written-src="${CID}">`;
const IN_WRITING = `<p>See</p><img src="${SHOWN_URL}" data-inline-cid="a1@owlat.inline">`;
const FOREIGN = `<p>See</p><img src="${SHOWN_URL}" data-inline-cid="b2@owlat.inline">`;

function clipboard(html = '') {
	const data = new Map([['text/html', html]]);
	const clipboardData = {
		items: [],
		setData: (type: string, value: string) => data.set(type, value),
		getData: (type: string) => data.get(type) ?? '',
	};
	return (type: string) =>
		Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clipboardData }) as never;
}

const execCommand = vi.fn();
/** What the last paste put into the editor. */
const inserted = () => execCommand.mock.calls.at(-1)![2] as string;

const page = document.createElement('div');

function editorWith(html: string) {
	const editor = document.createElement('div');
	editor.innerHTML = html;
	page.replaceChildren(editor);
	document.body.append(page);
	document.getSelection()!.selectAllChildren(editor);
	return editor;
}

Object.assign(document, { execCommand });
afterEach(() => {
	execCommand.mockReset();
	page.remove();
});

describe('a picture of the message, pasted', () => {
	it('names its part when it was copied in the same editor', () => {
		const event = clipboard();
		const editor = editorWith(IN_DESIGN);
		copyFromEditor(event('copy'), editor);
		pasteIntoEditor(event('paste'), editor, 'text', imageUrl);
		expect(inserted()).toContain(`src="${SHOWN_URL}"`);
		expect(writtenHostImages(inserted())).toContain(`src="${CID}"`);
	});

	it('names its part when it was copied from plain writing', () => {
		pasteIntoEditor(clipboard(IN_WRITING)('paste'), editorWith(''), 'text', imageUrl);
		expect(writtenHostImages(inserted())).toContain(`src="${CID}"`);
	});

	it.each([
		['plain writing', IN_WRITING],
		['the design', `<p>See</p>${IN_DESIGN}`],
	])('names its part when it is pasted on the canvas from %s', (_from, html) => {
		const image = htmlToBlocks(html, undefined, imageUrl).blocks.at(-1)!;
		expect((image.content as ImageBlockContent).src).toBe(CID);
	});

	it('names its part when text of the design is pasted on the canvas', () => {
		const event = clipboard();
		copyFromEditor(event('copy'), editorWith(`Look ${IN_DESIGN}`));
		const copied = (event('paste') as ClipboardEvent).clipboardData!.getData('text/html');
		const { blocks } = htmlToBlocks(copied, undefined, imageUrl);
		expect((blocks[0]!.content as TextBlockContent).html).toContain(`src="${CID}"`);
	});

	it('keeps the web address of a picture this message has no part for', () => {
		pasteIntoEditor(clipboard(FOREIGN)('paste'), editorWith(''), 'text', imageUrl);
		expect(writtenHostImages(inserted())).toContain(`src="${SHOWN_URL}"`);
		const image = htmlToBlocks(FOREIGN, undefined, imageUrl).blocks.at(-1)!;
		expect((image.content as ImageBlockContent).src).toBe(URL);
	});
});

describe("the settings panel's text field", () => {
	it('shows a picture of the message and stores its part', async () => {
		const wrapper = mount(RichTextEditor, {
			props: { value: `<p>Look</p><img src="${CID}">` },
			global: { provide: { [EmailBuilderHandlersKey as symbol]: { imageUrl } } },
		});
		const field = wrapper.get<HTMLElement>('[contenteditable]');
		expect(field.element.querySelector('img')!.getAttribute('src')).toBe(URL);

		field.element.querySelector('p')!.textContent = 'See';
		await field.trigger('input');
		const stored = wrapper.emitted('update')!.at(-1)![0] as string;
		expect(stored).toContain('<p>See</p>');
		expect(stored).toContain(`src="${CID}"`);
		expect(stored).not.toContain('files.example.com');
	});
});
