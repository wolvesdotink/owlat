// @vitest-environment happy-dom
//
// Which part of a paste the canvas takes, and what it leaves to a field, the
// text editor or the host. The editing itself needs a browser:
// apps/web/app/__tests__/browser/emailBuilderPaste.browser.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routeCanvasPaste } from '../canvasPaste';
import { writtenHostImages } from '../hostImages';
import { copyFromEditor, pasteIntoEditor } from '../textClipboard';

const PICTURE = new File(['x'], 'image.png', { type: 'image/png' });
const CELLS = '<table><tr><td>Tea</td><td>3.50</td></tr></table>';
/** A browser's "Copy image": the picture, and HTML that only points at it. */
const COPIED_IMAGE = { 'text/html': '<img src="https://example.com/a.png">' };

const page = document.createElement('div');

/** A paste on `markup`, on a canvas inside a host that sees what bubbles out. */
function setup(markup: string, data: Record<string, string>, { picture = false } = {}) {
	page.innerHTML = `<div id="host"><div id="canvas">${markup}</div></div>`;
	document.body.append(page);
	const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
	Object.assign(event, {
		clipboardData: {
			items: picture ? [{ type: 'image/png', getAsFile: () => PICTURE }] : [],
			getData: (type: string) => data[type] ?? '',
		},
	});
	const host = vi.fn();
	document.getElementById('host')!.addEventListener('paste', host);
	const paste = (handlers: Parameters<typeof routeCanvasPaste>[1]) => {
		document
			.getElementById('canvas')!
			.addEventListener('paste', (e) => routeCanvasPaste(e as ClipboardEvent, handlers));
		document.getElementById('canvas')!.firstElementChild!.dispatchEvent(event);
	};
	return { event, host, paste };
}

const handlers = () => ({ image: vi.fn(), html: vi.fn() });

afterEach(() => page.remove());

describe('routeCanvasPaste', () => {
	it('takes copied cells as HTML, not as the picture Excel adds, and keeps both from the host', () => {
		const taken = handlers();
		const { event, host, paste } = setup('<p>b</p>', { 'text/html': CELLS }, { picture: true });
		paste(taken);
		expect(taken.html).toHaveBeenCalledExactlyOnceWith(CELLS);
		expect(taken.image).not.toHaveBeenCalled();
		expect(event.defaultPrevented).toBe(true);
		expect(host).not.toHaveBeenCalled();
	});

	it('takes a copied picture as a picture', () => {
		const taken = handlers();
		const { paste } = setup('<p>b</p>', COPIED_IMAGE, { picture: true });
		paste(taken);
		expect(taken.image).toHaveBeenCalledExactlyOnceWith(PICTURE);
		expect(taken.html).not.toHaveBeenCalled();
	});

	it('leaves a picture it cannot store to the host', () => {
		const { html } = handlers();
		const { event, host, paste } = setup('<p>b</p>', COPIED_IMAGE, { picture: true });
		paste({ html });
		expect(html).not.toHaveBeenCalled();
		expect(event.defaultPrevented).toBe(false);
		expect(host).toHaveBeenCalledOnce();
	});

	it.each(['<input>', '<textarea></textarea>'])('leaves a paste into %s to the field', (field) => {
		const taken = handlers();
		const { event, paste } = setup(field, { 'text/plain': 'News' }, { picture: true });
		paste(taken);
		expect(taken.html).not.toHaveBeenCalled();
		expect(taken.image).not.toHaveBeenCalled();
		expect(event.defaultPrevented).toBe(false);
	});

	it('takes a picture pasted into the text editor, which cannot hold it', () => {
		const taken = handlers();
		const { event, paste } = setup(
			'<div data-inline-text contenteditable="true"></div>',
			COPIED_IMAGE,
			{ picture: true }
		);
		const editor = document.querySelector<HTMLElement>('[data-inline-text]')!;
		const dropped = vi.fn();
		editor.addEventListener('paste', (e) => dropped(pasteIntoEditor(e, editor, 'text')));
		paste(taken);
		expect(dropped).toHaveBeenCalledExactlyOnceWith(0);
		expect(taken.image).toHaveBeenCalledExactlyOnceWith(PICTURE);
		expect(event.defaultPrevented).toBe(true);
	});

	it('reports a picture pasted into a field where nothing can take it', () => {
		const { event } = setup('<div contenteditable="true"></div>', {}, { picture: true });
		const field = document.querySelector<HTMLElement>('[contenteditable]')!;
		expect(pasteIntoEditor(event, field, 'text')).toBe(1);
		expect(event.defaultPrevented).toBe(true);
	});
});

describe('a picture only the host can show', () => {
	it('keeps its written address when it is copied and pasted in the editor', () => {
		const url = 'https://files.example.com/a1?expires=1';
		const editor = document.createElement('div');
		editor.innerHTML = `<img src="${url}" data-written-src="cid:a1@owlat.inline">`;
		document.body.append(editor);
		getSelection()!.selectAllChildren(editor);

		const clipboard = new Map<string, string>();
		const clipboardData = {
			items: [],
			setData: (type: string, value: string) => clipboard.set(type, value),
			getData: (type: string) => clipboard.get(type) ?? '',
		};
		const event = (type: string) =>
			Object.assign(new Event(type, { cancelable: true }), { clipboardData }) as never;
		const execCommand = vi.fn();
		vi.stubGlobal('document', Object.assign(document, { execCommand }));

		copyFromEditor(event('copy'), editor);
		pasteIntoEditor(event('paste'), editor, 'text', () => url);
		editor.innerHTML = execCommand.mock.calls[0]![2] as string;
		editor.remove();
		expect(editor.querySelector('img')!.getAttribute('src')).toBe(url);
		expect(writtenHostImages(editor.innerHTML)).toContain('src="cid:a1@owlat.inline"');
	});
});
