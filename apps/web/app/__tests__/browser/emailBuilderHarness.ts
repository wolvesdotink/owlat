/** The real email builder with one open text block, for the tests that edit in it. */
import { expect, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { flushPromises, mount } from '@vue/test-utils';
import {
	createBlock,
	defaultTheme,
	EmailBuilder,
	EmailBuilderHandlersKey,
	type EditorBlock,
	type TextBlockContent,
} from '@owlat/email-builder';

export const CHIP =
	'<span class="variable-tag" data-variable="firstName" contenteditable="false">{{firstName}}</span>';

/** A paragraph text block, the one every test edits. */
export const text = (html: string, patch: Partial<TextBlockContent> = {}): EditorBlock => {
	const block = createBlock('text', defaultTheme);
	return { ...block, id: 't1', content: { ...block.content, html, ...patch } } as EditorBlock;
};

/** The real builder. Its toolbar is a stub unless a test uses it. */
export async function mountBuilder(
	blocks: EditorBlock[],
	{
		toolbar = false,
		imageUrl,
	}: { toolbar?: boolean; imageUrl?: (src: string) => string | undefined } = {}
) {
	const onError = vi.fn();
	let current = blocks;
	const wrapper = mount(EmailBuilder, {
		attachTo: document.body,
		props: {
			blocks,
			subject: 'Subject',
			name: 'Name',
			variables: [],
			'onUpdate:blocks': (next: EditorBlock[]) => (current = next),
		},
		global: {
			provide: { [EmailBuilderHandlersKey as symbol]: { onError, imageUrl } },
			stubs: { EditorHeader: true, FloatingBlockSidebar: true, UnifiedToolbar: !toolbar },
		},
	});
	await vi.dynamicImportSettled();
	await flushPromises();
	return {
		wrapper,
		onError,
		blocks: () => current,
		/**
		 * The text block's HTML as saved when its editor closes, with the plain
		 * space for Chrome's no-break one, and without the caret's landing places.
		 */
		async save() {
			await userEvent.keyboard('{Escape}');
			await flushPromises();
			return (current[0]!.content as TextBlockContent).html
				.replaceAll('\u00a0', ' ')
				.replaceAll('\u200b', '')
				.replaceAll('<br />', '<br>');
		},
	};
}

/** Open the text block, with the caret where a double-click leaves it: at the end. */
export async function openText(): Promise<HTMLElement> {
	await userEvent.dblClick(document.querySelector('[data-block-id="t1"]')!);
	const editor = await vi.waitFor(() => {
		const el = document.querySelector<HTMLElement>('[data-inline-text]');
		expect(document.activeElement).toBe(el);
		return el!;
	});
	window.getSelection()!.selectAllChildren(editor);
	window.getSelection()!.collapseToEnd();
	return editor;
}

/** The side panel's text field, in the settings of the selected block. */
export async function openPanel(html: string, patch?: Partial<TextBlockContent>) {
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

export const press = (key: string) => userEvent.keyboard(`{Control>}${key}{/Control}`);
