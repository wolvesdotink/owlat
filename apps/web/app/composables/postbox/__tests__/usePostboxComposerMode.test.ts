/**
 * Leaving the design for plain writing: the text comes along, the blocks do
 * not, and whoever would lose more than text is asked first.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises } from '@vue/test-utils';
import {
	createBlock,
	defaultTheme,
	type BlockType,
	type EditorBlock,
	type TextBlockContent,
} from '@owlat/email-builder';
import { createTestI18n } from '~/__tests__/i18n';
import { installConfirm, type ConfirmDriver } from '~/__tests__/confirm';
import { createDesignSync } from '~/utils/postboxDesignSync';
import type { ComposerMode } from '../usePostboxCompose';
import { usePostboxComposerMode } from '../usePostboxComposerMode';

const QUOTE = '<br><br><div class="gmail_quote"><p>Could you send the invoice?</p></div>';

let confirm: ConfirmDriver;
beforeEach(() => {
	const i18n = createTestI18n();
	vi.stubGlobal('useI18n', () => i18n.global);
	confirm = installConfirm();
});
afterEach(() => confirm.dispose());

const block = (type: BlockType, content: object = {}) => {
	const made = createBlock(type, defaultTheme);
	return { ...made, content: { ...made.content, ...content } } as EditorBlock;
};
const text = (html: string, content: Partial<TextBlockContent> = {}) =>
	block('text', { html, ...content });

/** A composer whose design is open, its body in step with the blocks. */
function openDesign(blocks: EditorBlock[]) {
	const bodyBlocks = ref<EditorBlock[]>(blocks);
	const bodyHtml = ref(createDesignSync()({ blocks, bodyHtml: QUOTE }).bodyHtml);
	const composerMode = ref<ComposerMode>('full');
	const bodyPending = ref(false);
	const { switchMode } = usePostboxComposerMode({
		bodyBlocks,
		bodyHtml,
		composerMode,
		bodyPending,
	});
	return { bodyBlocks, bodyHtml, composerMode, bodyPending, switchMode };
}

describe('usePostboxComposerMode', () => {
	it('opens the design, which takes the text over itself', async () => {
		const c = openDesign([]);
		c.composerMode.value = 'simple';
		c.bodyHtml.value = `<p>Hi</p>${QUOTE}`;
		await c.switchMode('full');
		expect(c.composerMode.value).toBe('full');
		expect(c.bodyHtml.value).toBe(`<p>Hi</p>${QUOTE}`);
	});

	it('takes a design of plain text back into writing without asking', async () => {
		const c = openDesign([text('<h1>Hi</h1><p>Ines</p>'), text('<p>Friday?</p>')]);
		await c.switchMode('simple');
		expect(confirm.asked).toEqual([]);
		expect(c.composerMode.value).toBe('simple');
		expect(c.bodyHtml.value).toBe(`<h1>Hi</h1><p>Ines</p><p>Friday?</p>${QUOTE}`);
		// The design is gone, so nothing brings it back over the text later.
		expect(c.bodyBlocks.value).toEqual([]);
	});

	it('keeps the rank of a heading block', async () => {
		const c = openDesign([text('Invoice', { blockType: 'h1' }), text('<p>Attached</p>')]);
		await c.switchMode('simple');
		expect(c.bodyHtml.value).toBe(`<h1>Invoice</h1><p>Attached</p>${QUOTE}`);
	});

	it.each([
		['a button', [text('<p>Hi</p>'), block('button', { text: 'Book' })]],
		['a picture', [text('<p>Hi</p>'), block('image', { src: 'https://example.com/a.png' })]],
		['coloured text', [text('<p>Hi</p>', { textColor: '#aa0000' })]],
	])('asks before it leaves %s behind', async (_name, blocks) => {
		const c = openDesign(blocks);
		const before = { blocks: c.bodyBlocks.value, html: c.bodyHtml.value };

		const kept = c.switchMode('simple');
		await vi.waitFor(() => expect(confirm.pending).toHaveLength(1));
		confirm.answer(false);
		await kept;
		expect(c.composerMode.value).toBe('full');
		expect(c.bodyBlocks.value).toBe(before.blocks);
		expect(c.bodyHtml.value).toBe(before.html);

		confirm.answerAll(true);
		await c.switchMode('simple');
		expect(c.composerMode.value).toBe('simple');
		expect(c.bodyBlocks.value).toEqual([]);
		expect(c.bodyHtml.value).toContain('<p>Hi</p>');
		expect(c.bodyHtml.value.endsWith(QUOTE)).toBe(true);
	});

	it('leaves an emptied design without asking', async () => {
		const c = openDesign([]);
		await c.switchMode('simple');
		expect(confirm.asked).toEqual([]);
		expect(c.composerMode.value).toBe('simple');
		expect(c.bodyHtml.value).toBe(QUOTE);
	});

	it('keeps blocks whose text never reached the body, when the designer did not load', async () => {
		const c = openDesign([text('<p>Hi</p>')]);
		c.bodyHtml.value = `<p>Older text</p>${QUOTE}`;
		await c.switchMode('simple');
		expect(c.composerMode.value).toBe('simple');
		expect(c.bodyBlocks.value).toHaveLength(1);
		expect(c.bodyHtml.value).toBe(`<p>Older text</p>${QUOTE}`);
	});

	it('waits for the saved body', async () => {
		const c = openDesign([]);
		c.bodyPending.value = true;
		await c.switchMode('simple');
		await flushPromises();
		expect(c.composerMode.value).toBe('full');
	});
});
