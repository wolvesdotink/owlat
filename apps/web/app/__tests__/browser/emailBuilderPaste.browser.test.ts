/**
 * Pasting into the real email builder, through Chrome's own clipboard.
 *
 * A real Ctrl+C whose `copy` event is answered with another program's HTML
 * puts that HTML on the clipboard unsanitised, as the program would. A real
 * Ctrl+V then runs the builder's handler and Chrome's editing commands: where
 * the paste lands, what it replaces, the caret after it and the undo step are
 * the browser's, and happy-dom has none of them.
 */
import { describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { flushPromises } from '@vue/test-utils';
import {
	createBlock,
	type ColumnItem,
	type ColumnsBlockContent,
	defaultTheme,
} from '@owlat/email-builder';
import { PASTE_FIXTURES } from '@owlat/ui/utils/__tests__/pastedHtmlFixtures';
import { CHIP, mountBuilder, openText, press, text } from './emailBuilderHarness';

async function copyFromElsewhere(data: Record<string, string>) {
	const answer = (event: ClipboardEvent) => {
		event.preventDefault();
		event.stopImmediatePropagation();
		for (const [type, value] of Object.entries(data)) event.clipboardData!.setData(type, value);
	};
	window.addEventListener('copy', answer, { capture: true, once: true });
	await press('c');
}

describe('pasting into a text block', () => {
	it.each(['wordWindows', 'googleDocs', 'gmail', 'googleSheetsRange'] as const)(
		'writes %s as the editor would, in one undo step',
		async (name) => {
			const fixture = PASTE_FIXTURES[name];
			const builder = await mountBuilder([text('<p>Start</p>')]);
			const editor = await openText();
			await userEvent.keyboard('{Control>}a{/Control}');
			await copyFromElsewhere({ 'text/html': fixture.html, 'text/plain': 'x' });
			await press('v');
			const pasted = editor.innerHTML;
			await press('z');
			expect(editor.innerHTML).toBe('<p>Start</p>');
			await press('y');
			expect(editor.innerHTML).toBe(pasted);
			expect(await builder.save()).toBe(fixture.text);
		}
	);

	it('joins the sentence around the caret and leaves the caret after the paste', async () => {
		const builder = await mountBuilder([text('<p>One two three</p>')]);
		const editor = await openText();
		const node = editor.querySelector('p')!.firstChild!;
		window.getSelection()!.setBaseAndExtent(node, 4, node, 7);
		await copyFromElsewhere({ 'text/html': PASTE_FIXTURES.googleSheetsCell.html });
		await press('v');
		await userEvent.keyboard('!');
		expect(await builder.save()).toBe('<p>One <strong>Total!</strong> three</p>');
	});

	it.each([
		['<span> and </span><b>more</b>', ' and <strong>more</strong>'],
		[
			'<div data-owlat-text=""> see <a href="https://example.com">x</a></div>',
			' see <a href="https://example.com">x</a>',
		],
		[
			'Set <code>&lt;i contenteditable="false"&gt;</code>',
			'Set <code>&lt;i contenteditable="false"&gt;</code>',
		],
	])('keeps the spaces and the text of %s at the end of a paragraph', async (html, pasted) => {
		const builder = await mountBuilder([text('<p>one two</p>')]);
		await openText();
		await copyFromElsewhere({ 'text/html': html });
		await press('v');
		expect(await builder.save()).toBe(`<p>one two${pasted}</p>`);
	});

	it('takes a page that carries the mark of our own copies as a foreign page', async () => {
		const builder = await mountBuilder([text('')]);
		await openText();
		await copyFromElsewhere({
			'text/html': '<p>Intro</p><div data-owlat-text="">middle</div><p>Outro</p>',
		});
		await press('v');
		expect(await builder.save()).toBe('<p>Intro</p><p>middle</p><p>Outro</p>');
	});

	it('adds no paragraph or list to a heading', async () => {
		const builder = await mountBuilder([text('', { blockType: 'h1' })]);
		await openText();
		await copyFromElsewhere({ 'text/html': PASTE_FIXTURES.wordMac.html });
		await press('v');
		expect(await builder.save()).toBe(PASTE_FIXTURES.wordMac.inline);
	});

	it('takes plain text as paragraphs, variables as typed', async () => {
		const builder = await mountBuilder([text('')]);
		await openText();
		await copyFromElsewhere({ 'text/plain': 'Hi {{firstName}},\n\nsee you\nsoon' });
		await press('v');
		expect(await builder.save()).toBe('<p>Hi {{firstName}},</p><p>see you<br>soon</p>');
	});

	const lighter = 'x <span style="font-weight:normal">two</span> x';
	it.each([
		['<h2>one three</h2>', lighter, `<h2>one ${lighter}three</h2>`],
		['<p>five</p>', `<h2>${lighter}</h2><p>four</p>`, `<p>five</p><h2>${lighter}</h2><p>four</p>`],
	])('into %s keeps the weight a part of its own heading was given', async (html, own, pasted) => {
		const builder = await mountBuilder([text(html)]);
		const editor = await openText();
		window.getSelection()!.collapse(editor.firstElementChild!.firstChild, 4);
		await copyFromElsewhere({ 'text/html': `<div data-owlat-text="">${own}</div>` });
		await press('v');
		expect(await builder.save()).toBe(pasted);
	});

	it('loses nothing of what is cut and pasted inside the editor', async () => {
		const html = `<p>Hi <strong>${CHIP}</strong>, <span style="color:#ff0000">red</span></p><ul><li>a<ul><li>b</li></ul></li></ul>`;
		const builder = await mountBuilder([text(html)]);
		await openText();
		await press('a');
		await press('x');
		await press('v');
		expect(await builder.save()).toBe(html);
	});

	it.each([
		['<p>A</p><p>B</p>', '<p>x<em>end</em></p>', '<p>A</p><p>B!<em>end</em></p>'],
		[`<p>A</p><p>${CHIP}</p>`, '<p>x<em>end</em></p>', `<p>A</p><p>${CHIP}!<em>end</em></p>`],
		[CHIP, '<ul><li>x</li></ul>', `<ul><li>${CHIP}!</li></ul>`],
		[
			'<b>B</b>',
			'<p>x<b style="color:#ff0000">end</b></p>',
			'<p><strong>B!</strong><strong style="color:#ff0000">end</strong></p>',
		],
	])("joins %s to %s without the page's font or a lost chip", async (html, host, saved) => {
		const builder = await mountBuilder([text(host)]);
		const editor = await openText();
		const node = editor.querySelector('p, li')!.firstChild!;
		window.getSelection()!.setBaseAndExtent(node, 0, node, 1);
		await copyFromElsewhere({ 'text/html': html });
		await press('v');
		const pasted = editor.innerHTML;
		await press('z');
		await press('y');
		expect(editor.innerHTML).toBe(pasted);
		await userEvent.keyboard('!');
		expect(await builder.save()).toBe(saved);
	});

	it('says that a picture in the text was left out', async () => {
		const builder = await mountBuilder([text('')]);
		await openText();
		await copyFromElsewhere({
			'text/html': '<p>a<img src="file:///C:/clip_image001.png"></p>',
			'text/plain': 'a',
		});
		await press('v');
		expect(builder.onError).toHaveBeenCalledExactlyOnceWith(
			'A picture in the pasted text was left out. Add it with an image block.'
		);
		expect(await builder.save()).toBe('a');
	});
});

describe('pasting around the text blocks', () => {
	it('leaves a paste into the name field to the field', async () => {
		const builder = await mountBuilder([text('<p>Start</p>')]);
		const field = builder.wrapper
			.findAll('input')
			.find((input) => input.element.value === 'Name')!.element;
		await userEvent.click(field);
		await press('a');
		await copyFromElsewhere({ 'text/html': '<b>News</b>', 'text/plain': 'News' });
		await press('v');
		expect(field.value).toBe('News');
		expect(builder.blocks()).toHaveLength(1);
	});

	it('makes blocks of a paste on the canvas', async () => {
		const builder = await mountBuilder([text('<p>Start</p>')]);
		await userEvent.click(document.querySelector('[data-block-id="t1"]')!);
		await copyFromElsewhere({
			'text/html': PASTE_FIXTURES.googleSheetsRange.html,
			'text/plain': 'x',
		});
		await press('v');
		await flushPromises();
		expect(builder.blocks().map((block) => block.type)).toEqual(['text', 'table']);
	});

	it('puts them after the block that holds the selected text', async () => {
		const columns = createBlock('columns', defaultTheme);
		const inner = text('<p>In a column</p>');
		(columns.content as ColumnsBlockContent).columns = [[inner as ColumnItem], []];
		const last = { ...text('<p>Last</p>'), id: 't2' };
		const builder = await mountBuilder([columns, last]);
		await userEvent.click(document.querySelector('[data-block-id="t1"]')!);
		await copyFromElsewhere({ 'text/html': '<p>New</p>', 'text/plain': 'x' });
		await press('v');
		await flushPromises();
		expect(builder.blocks().map((block) => block.type)).toEqual(['columns', 'text', 'text']);
		expect(builder.blocks()[2]!.id).toBe('t2');
		// The new block is the active one, not the text in the column.
		await userEvent.keyboard('{Delete}');
		await flushPromises();
		expect(builder.blocks().map((block) => block.id)).toEqual([columns.id, 't2']);
		expect((builder.blocks()[0]!.content as ColumnsBlockContent).columns[0]).toHaveLength(1);
	});
});
