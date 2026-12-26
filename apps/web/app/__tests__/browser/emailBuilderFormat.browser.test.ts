/**
 * Formatting, joining and dragging text in the real email builder. What the
 * browser's editing commands make of a selection, its undo steps and a real
 * drag have no counterpart in happy-dom.
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { flushPromises } from '@vue/test-utils';
import type { TextBlockContent } from '@owlat/email-builder';
import { CHIP, mountBuilder, openText, press, text } from './emailBuilderHarness';

type Label = 'Bold' | 'Italic' | 'Underline' | 'Link';

/** The nth text node, for placing a selection. */
function textNode(root: Node, index: number): Node {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	let node = walker.nextNode();
	for (let i = 0; i < index; i++) node = walker.nextNode();
	return node!;
}

/** Select from one [text node, offset] to another; one place alone is the caret. */
function select(root: Node, from: [number, number], to = from) {
	window
		.getSelection()!
		.setBaseAndExtent(textNode(root, from[0]), from[1], textNode(root, to[0]), to[1]);
}

async function click(label: string, within: ParentNode = document) {
	within.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!.click();
	await flushPromises();
}

const KEYS: Record<Label, string> = { Bold: 'b', Italic: 'i', Underline: 'u', Link: 'k' };

/** The side panel's text field, in the settings of the selected block. */
async function openPanel(html: string, patch?: Partial<TextBlockContent>) {
	const builder = await mountBuilder([text(html, patch)], { toolbar: true });
	document.querySelector<HTMLElement>('[data-block-id="t1"]')!.click();
	// The settings open below the toolbar, which gets its place in the next frame.
	const settings = await vi.waitFor(() => {
		const button = document.querySelector<HTMLElement>('button[aria-label="Content"]')!;
		expect(button.getBoundingClientRect().top).toBeGreaterThan(0);
		return button;
	});
	settings.click();
	await flushPromises();
	const editor = document.querySelector<HTMLElement>('[data-panel-text]')!;
	editor.focus();
	return { editor, save: builder.save };
}

/** Every way to format text: where it is edited, and what the author uses for it. */
const ROUTES = {
	'canvas toolbar': async (html: string, patch?: Partial<TextBlockContent>) => {
		const builder = await mountBuilder([text(html, patch)], { toolbar: true });
		return { editor: await openText(), save: builder.save, format: (l: Label) => click(l) };
	},
	'canvas shortcut': async (html: string, patch?: Partial<TextBlockContent>) => {
		const builder = await mountBuilder([text(html, patch)]);
		return {
			editor: await openText(),
			save: builder.save,
			format: (l: Label) => press(KEYS[l]),
		};
	},
	'panel toolbar': async (html: string, patch?: Partial<TextBlockContent>) => {
		const panel = await openPanel(html, patch);
		return { ...panel, format: (l: Label) => click(l) };
	},
	'panel shortcut': async (html: string, patch?: Partial<TextBlockContent>) => {
		const panel = await openPanel(html, patch);
		return { ...panel, format: (l: Label) => press(KEYS[l]) };
	},
};

describe.each(Object.entries(ROUTES))('formatting through the %s', (_route, open) => {
	it.each([
		['Bold', '<p>one <strong>two</strong> three</p>'],
		['Italic', '<p>one <em>two</em> three</p>'],
		['Underline', '<p>one <u>two</u> three</p>'],
	] as const)('stores %s one way, and switches it off again', async (label, formatted) => {
		const { editor, save, format } = await open('<p>one two three</p>');
		select(editor, [0, 4], [0, 7]);
		await format(label);
		const html = editor.innerHTML;
		await format(label);
		expect(editor.innerHTML).toBe('<p>one two three</p>');
		await press('z');
		expect(editor.innerHTML).toBe(html);
		await press('z');
		expect(editor.innerHTML).toBe('<p>one two three</p>');
		await press('y');
		expect(await save()).toBe(formatted);
	});

	it.each(['b', 'strong'])('switches off part of a stored <%s>', async (tag) => {
		const { editor, save, format } = await open(`<p>a <${tag}>one two</${tag}> b</p>`);
		select(editor, [1, 0], [1, 3]);
		await format('Bold');
		expect(await save()).toBe('<p>a one<strong> two</strong> b</p>');
	});

	it('formats a selection over two paragraphs, a variable included', async () => {
		const { editor, save, format } = await open(`<p>Hi ${CHIP} there</p><p>two</p>`);
		select(editor, [0, 1], [3, 1]);
		await format('Bold');
		expect(await save()).toBe(
			`<p>H<strong>i ${CHIP} there</strong></p><p><strong>t</strong>wo</p>`
		);
	});

	it('formats a variable alone', async () => {
		const { editor, save, format } = await open(`<p>Hi ${CHIP} there</p>`);
		select(editor, [0, 3], [2, 0]);
		await format('Bold');
		expect(await save()).toBe(
			`<p>Hi ${CHIP.replace('{{firstName}}', '<strong>{{firstName}}</strong>')} there</p>`
		);
	});

	const lighter = 'one <span style="font-weight:normal">two</span> three';
	it.each([
		['Bold', 'one two three', { blockType: 'h1' }, lighter],
		['Bold', '<h2>one two three</h2>', {}, `<h2>${lighter}</h2>`],
		['Bold', 'one two three', { fontWeight: 700 }, lighter],
		['Underline', 'one two three', { textDecoration: 'underline' }, 'one two three'],
		[
			'Bold',
			'one two three',
			{ blockType: 'h1', fontWeight: 400 },
			'one <strong>two</strong> three',
		],
	] as const)(
		'switches %s in %s with %j against what the email shows',
		async (label, html, patch, formatted) => {
			const { editor, save, format } = await open(html, patch);
			select(editor, [0, 4], [0, 7]);
			await format(label);
			expect(await save()).toBe(formatted);
		}
	);

	it('leaves the underline a link has by itself', async () => {
		const html = '<p>a <a href="https://example.com">link</a></p>';
		const { editor, save, format } = await open(html);
		select(editor, [1, 0], [1, 2]);
		await format('Underline');
		expect(await save()).toBe(html);
	});

	it('formats the text typed next', async () => {
		const { editor, save, format } = await open('<p>one</p>');
		select(editor, [0, 3]);
		await format('Bold');
		await userEvent.keyboard('!');
		expect(await save()).toBe('<p>one<strong>!</strong></p>');
	});
});

/** Open the canvas's link dialog, and leave it open for longer than the editor waits out a blur. */
async function openLinkDialog(format: (label: Label) => Promise<void>) {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	onTestFinished(() => void vi.useRealTimers());
	await format('Link');
	const input = document.querySelector<HTMLInputElement>('#link-url')!;
	expect(document.activeElement).toBe(input);
	await vi.runOnlyPendingTimersAsync();
	vi.useRealTimers();
	return input;
}

describe.each(Object.entries(ROUTES))('links through the %s', (route, open) => {
	/** Answer the canvas's dialog, or the panel's prompt. */
	async function link(format: (label: Label) => Promise<void>, url: string) {
		if (route.startsWith('panel')) {
			const prompt = vi.spyOn(window, 'prompt').mockReturnValue(url);
			await format('Link');
			const offered = prompt.mock.calls[0]?.[1];
			prompt.mockRestore();
			return offered;
		}
		const input = await openLinkDialog(format);
		const offered = input.value;
		if (url) {
			await userEvent.fill(input, url);
			await userEvent.keyboard('{Enter}');
		} else {
			[...document.querySelectorAll('button')]
				.find((button) => button.textContent?.trim() === 'Remove link')!
				.click();
		}
		await flushPromises();
		return offered;
	}

	it('stores a new link one way, in one undo step', async () => {
		const { editor, save, format } = await open(`<p>one ${CHIP} three</p>`);
		select(editor, [0, 2], [2, 3]);
		await link(format, 'example.com');
		await press('z');
		expect(editor.innerHTML).toBe(`<p>one ${CHIP} three</p>`);
		await press('y');
		expect(await save()).toBe(`<p>on<a href="https://example.com">e ${CHIP} th</a>ree</p>`);
	});

	it('changes the whole link the caret is in, and removes it', async () => {
		const { editor, save, format } = await open(
			'<p>a <a href="https://example.com/old" target="_blank" rel="noopener">li<b>nk</b></a> b</p>'
		);
		select(editor, [1, 1]);
		expect(await link(format, 'https://example.com/new')).toBe('https://example.com/old');
		expect(editor.innerHTML).toBe('<p>a <a href="https://example.com/new">li<b>nk</b></a> b</p>');
		select(editor, [1, 1]);
		await link(format, '');
		expect(await save()).toBe('<p>a li<strong>nk</strong> b</p>');
	});

	it('adds one at the caret, and what is typed next goes after it', async () => {
		const { editor, save, format } = await open('<p>one two</p>');
		select(editor, [0, 3]);
		await link(format, 'example.com');
		await userEvent.keyboard('!');
		expect(await save()).toBe(
			'<p>one<a href="https://example.com">https://example.com</a>! two</p>'
		);
	});

	it('leaves a link alone when its address stays the same', async () => {
		const html = '<p>a <a href="#top" target="_blank">link</a></p>';
		const { editor, save, format } = await open(html);
		select(editor, [1, 1]);
		await link(format, '#top');
		expect(await save()).toBe(html);
	});
});

describe('the focus while text is edited on the canvas', () => {
	it.each<[string, () => Promise<void>]>([
		['Cancel', () => userEvent.click(page.getByRole('button', { name: 'Cancel' }))],
		['Close dialog', () => userEvent.click(page.getByRole('button', { name: 'Close dialog' }))],
		['Escape', () => userEvent.keyboard('{Escape}')],
		['a click beside it', () => userEvent.click(document.body, { position: { x: 5, y: 5 } })],
	])('goes back to the selected text when the link dialog is left with %s', async (_how, leave) => {
		const { editor, save, format } = await ROUTES['canvas shortcut']('<p>one two three</p>');
		select(editor, [0, 4], [0, 7]);
		await openLinkDialog(format);
		await leave();
		await flushPromises();
		expect(document.activeElement).toBe(editor);
		expect(String(window.getSelection())).toBe('two');
		await userEvent.keyboard('2');
		expect(await save()).toBe('<p>one 2 three</p>');
	});

	it('stays in the text when a toolbar button is pressed', async () => {
		const { editor } = await ROUTES['canvas toolbar']('<p>one two three</p>');
		select(editor, [0, 4], [0, 7]);
		const centre = page.getByRole('button', { name: 'Align center' });
		await userEvent.click(centre);
		await flushPromises();
		expect(centre.element().getAttribute('aria-pressed')).toBe('true');
		expect(document.activeElement).toBe(editor);
		expect(String(window.getSelection())).toBe('two');
	});

	it.each([
		['block', ' /', 'Block types'],
		['variable', ' @', 'Variables'],
	])('stays in the text when the %s menu is pressed beside its options', async (_, typed, name) => {
		const { wrapper } = await mountBuilder([text('<p>one</p>')]);
		await wrapper.setProps({ variables: [{ key: 'firstName', label: 'First name' }] });
		const editor = await openText();
		await userEvent.keyboard(typed);
		const menu = page.getByRole('listbox', { name });
		await userEvent.click(menu, { position: { x: 12, y: 12 } });
		expect(document.activeElement).toBe(editor);
		expect(menu.query()).not.toBeNull();
	});
});

describe.each([
	['canvas', ROUTES['canvas shortcut']],
	['panel', ROUTES['panel shortcut']],
])('joining paragraphs in the %s', (_where, open) => {
	it.each([
		['{Backspace}', '<p>one</p><p>two</p>', [1, 0], '<p>one!two</p>'],
		['{Delete}', '<p>one</p><p>two</p>', [0, 3], '<p>one!two</p>'],
		['{Backspace}', '<h2>one</h2><p>t<em>wo</em></p>', [1, 0], '<h2>one!t<em>wo</em></h2>'],
		['{Backspace}', '<p>one</p><h2>two</h2>', [1, 0], '<p>one!two</p>'],
		['{Backspace}', '<p>one</p><ul><li>two</li></ul>', [1, 0], '<p>one!two</p>'],
		[
			'{Backspace}',
			'<p>one</p><p><span style="color:#ff0000">two</span></p>',
			[1, 0],
			'<p>one!<span style="color:rgb(255, 0, 0)">two</span></p>',
		],
	] as const)('with %s in %s writes no style', async (key, html, caret, joined) => {
		const { editor, save } = await open(html);
		select(editor, [...caret]);
		await userEvent.keyboard(key);
		await press('z');
		expect(editor.innerHTML).toBe(html);
		await press('y');
		await userEvent.keyboard('!');
		// The style that keeps the browser from writing one is gone again.
		await vi.waitFor(() => expect(editor.style.fontSize).toBe(''));
		expect(await save()).toBe(joined);
	});

	it('keeps the weight a part of a heading was given', async () => {
		const { editor, save } = await open(
			'<h2>x</h2><h2><span style="font-weight:normal">two</span> one</h2>'
		);
		select(editor, [1, 0]);
		await userEvent.keyboard('{Backspace}');
		await userEvent.keyboard('!');
		expect(await save()).toBe('<h2>x!<span style="font-weight:normal">two</span> one</h2>');
	});

	it.each([
		['<p>x</p><h2><span style="font-weight:normal">two</span> one</h2>', '<p>x!two one</p>'],
		[
			'<p>x</p><p><strong>two</strong> one</p><h2>a <span style="font-weight:normal">b</span></h2>',
			'<p>x!<strong>two</strong> one</p><h2>a <span style="font-weight:normal">b</span></h2>',
		],
	])('makes nothing typed after joining %s bold', async (html, joined) => {
		const { editor, save } = await open(html);
		select(editor, [1, 0]);
		await userEvent.keyboard('{Backspace}');
		await userEvent.keyboard('!');
		expect(await save()).toBe(joined);
	});

	it("leaves the block's own weight in place", async () => {
		const { editor, save } = await open('<p>one</p><p>two</p>', { fontWeight: 700 });
		select(editor, [1, 0]);
		await userEvent.keyboard('{Backspace}');
		await vi.waitFor(() => expect(editor.style.fontSize).toBe(''));
		select(editor, [0, 0], [0, 3]);
		await press('b');
		expect(await save()).toBe('<p><span style="font-weight:normal">one</span>two</p>');
	});

	it('writes none when typing replaces the end of one and the start of the next', async () => {
		const { editor, save } = await open('<p>one</p><p>two</p>');
		select(editor, [0, 1], [1, 1]);
		await userEvent.keyboard('X');
		expect(await save()).toBe('<p>oXwo</p>');
	});
});

/** Where a caret offset is drawn, from the top left corner of `within`. */
function pointAt(within: Element, [index, offset]: [number, number], to = offset) {
	const range = document.createRange();
	const node = textNode(within, index);
	range.setStart(node, offset);
	range.setEnd(node, to);
	const at = range.getBoundingClientRect();
	const box = within.getBoundingClientRect();
	return { x: at.x + at.width / 2 - box.x, y: at.y + at.height / 2 - box.y };
}

/** Something to drag in from outside the editor, as another program offers it. */
function outside(data: Record<string, string>): HTMLElement {
	const source = document.createElement('div');
	source.draggable = true;
	source.textContent = 'Drag me';
	source.style.cssText = 'position:fixed;right:0;bottom:0;z-index:9999';
	// Another program's drag starts with no press in this page, which would close the panel.
	source.addEventListener('mousedown', (event) => event.stopPropagation());
	source.addEventListener('dragstart', (event) => {
		for (const [type, value] of Object.entries(data)) event.dataTransfer!.setData(type, value);
	});
	document.body.append(source);
	onTestFinished(() => source.remove());
	return source;
}

describe.each([
	['canvas', ROUTES['canvas shortcut']],
	['panel', ROUTES['panel shortcut']],
])('dragging text in the %s', (_where, open) => {
	/** Select a part of one text node and drag it to a caret position. */
	async function move(editor: HTMLElement, from: [number, number, number], to: [number, number]) {
		select(editor, [from[0], from[1]], [from[0], from[2]]);
		await userEvent.dragAndDrop(editor, editor, {
			sourcePosition: pointAt(editor, [from[0], from[1]], from[2]),
			targetPosition: pointAt(editor, to),
		});
	}

	it('cleans what comes from elsewhere, in one undo step', async () => {
		const { editor, save } = await open('<p>one three</p>');
		await userEvent.dragAndDrop(
			outside({
				'text/html': '<p class="MsoNormal" style="font-family:Calibri"><b>two</b> or <i>so</i></p>',
				'text/plain': 'two or so',
			}),
			editor,
			{ targetPosition: pointAt(editor, [0, 4]) }
		);
		await press('z');
		expect(editor.innerHTML).toBe('<p>one three</p>');
		await press('y');
		expect(await save()).toBe('<p>one <strong>two</strong> or <em>so</em>three</p>');
	});

	it('takes one line of plain text as it is', async () => {
		const { editor, save } = await open('<p>one three</p>');
		await userEvent.dragAndDrop(outside({ 'text/plain': '<b> & two' }), editor, {
			targetPosition: pointAt(editor, [0, 9]),
		});
		expect(await save()).toContain('&lt;b&gt; &amp; two');
	});

	it('moves formatted text once, in one undo step', async () => {
		const html = '<p>one <strong>two</strong> three</p><p>four</p>';
		const { editor, save } = await open(html);
		await move(editor, [1, 0, 3], [3, 4]);
		await press('z');
		expect(editor.innerHTML).toBe(html);
		await press('y');
		expect(await save()).toBe('<p>one  three</p><p>four<strong>two</strong></p>');
	});

	it('moves whole paragraphs', async () => {
		const { editor, save } = await open('<p>one</p><p>two</p><p>three</p>');
		select(editor, [0, 0], [1, 3]);
		await userEvent.dragAndDrop(editor, editor, {
			sourcePosition: pointAt(editor, [0, 0], 3),
			targetPosition: pointAt(editor, [2, 5]),
		});
		expect(await save()).toBe('<p>threeone</p><p>two</p>');
	});

	it.each(['{{unsubscribeUrl}}', '#top', 'https://example.com'])(
		'moves a link to %s with its address as written',
		async (href) => {
			const html = `<p>abc <a href="${href}">link</a> z</p><p>end</p>`;
			const { editor, save } = await open(html);
			await move(editor, [1, 0, 4], [3, 3]);
			await press('z');
			expect(editor.innerHTML).toBe(html);
			await press('y');
			expect(await save()).toBe(`<p>abc  z</p><p>end<a href="${href}">link</a></p>`);
		}
	);

	it('moves a variable along with its text', async () => {
		const { editor, save } = await open(`<p>Hi ${CHIP}, you</p><p>four</p>`);
		select(editor, [0, 0], [2, 1]);
		await userEvent.dragAndDrop(editor, editor, {
			sourcePosition: pointAt(editor, [0, 0], 2),
			targetPosition: pointAt(editor, [3, 4]),
		});
		expect(await save()).toBe(`<p> you</p><p>fourHi ${CHIP},</p>`);
	});
});

it('keeps the canvas text open while a drag into it takes longer than the wait after a blur', async () => {
	const { editor, save } = await ROUTES['canvas shortcut']('<p>one three</p>');
	const source = outside({ 'text/plain': 'two' });
	// The press took the focus from the text. Let that wait run out before the drop.
	source.addEventListener('dragstart', () => {
		vi.runOnlyPendingTimers();
		vi.useRealTimers();
	});
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	onTestFinished(() => void vi.useRealTimers());
	await userEvent.dragAndDrop(source, editor, { targetPosition: pointAt(editor, [0, 4]) });
	expect(document.activeElement).toBe(editor);
	expect(await save()).toBe('<p>one two three</p>');
});

describe('a picture attached to the message', () => {
	const shown = 'https://example.com/shown.png';
	const mount = async (html: string) => {
		const imageUrl = (src: string) => (src === 'cid:a1' ? shown : undefined);
		const builder = await mountBuilder([text(html)], { imageUrl });
		return { ...builder, editor: await openText() };
	};

	it('keeps its address when it is dropped in from another editor', async () => {
		const html = `<p>two <img src="${shown}" data-written-src="cid:a1" alt="a"></p>`;
		const { editor, save } = await mount('<p>one</p>');
		await userEvent.dragAndDrop(
			outside({ 'application/x-owlat-text': html, 'text/html': html }),
			editor,
			{ targetPosition: pointAt(editor, [0, 3]) }
		);
		expect(await save()).toBe('<p>onetwo <img src="cid:a1" alt="a" /></p>');
	});

	it('keeps its address when it is moved with its text', async () => {
		const { editor, save } = await mount('<p>one <img src="cid:a1" alt="a" /> two</p><p>three</p>');
		select(editor, [0, 0], [1, 4]);
		await userEvent.dragAndDrop(editor, editor, {
			sourcePosition: pointAt(editor, [0, 0], 3),
			targetPosition: pointAt(editor, [2, 5]),
		});
		expect(await save()).toBe('<p>threeone <img src="cid:a1" alt="a" /> two</p>');
	});

	it('is no change next to a stored <b>', async () => {
		const html = '<p><b>one</b> <img src="cid:a1" alt="a" /></p>';
		const { blocks, save } = await mount(html);
		const before = blocks();
		await save();
		expect(blocks()).toBe(before);
	});
});
