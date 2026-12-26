/**
 * The composer body in Designer mode, with the REAL email builder. Covered here:
 * the builder opens, what it offers in a personal mail, who may upload and save
 * blocks, and that a design (the text still being typed included) reaches the
 * composer's blocks and survives a round trip through plain writing. What the
 * message held before is in `PostboxComposerBodyDesignText.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import {
	EmailBuilder,
	createBlock,
	defaultTheme,
	type EditorBlock,
	type ImageBlockContent,
	type TextBlockContent,
} from '@owlat/email-builder';
import MediaPickerModal from '~/components/MediaPickerModal.vue';
import {
	ASSET,
	builderFits,
	button,
	mountBody,
	role,
	showToast,
	stubDesignHost,
	text,
} from './composerBodyDesignHarness';

beforeEach(stubDesignHost);

/** Open the media picker from the image block's settings. */
async function browseImages() {
	button('Content')!.click();
	await flushPromises();
	button('Browse or upload images: Image')!.click();
	await flushPromises();
}

const imageBlock = (id: string): EditorBlock => ({ ...createBlock('image', defaultTheme), id });

describe('PostboxComposerBody in Designer mode', () => {
	it('opens the email builder', async () => {
		const { wrapper, errors } = await mountBody([text('t1', '<p>Hi</p>')]);
		expect(errors).toEqual([]);
		expect(wrapper.findComponent(EmailBuilder).exists()).toBe(true);
		expect(wrapper.find('[data-block-id="t1"]').exists()).toBe(true);
	});

	it('offers no control the composer does not answer', async () => {
		const { wrapper } = await mountBody([text('t1', '<p>Hi</p>')]);
		expect(button('Undo (Ctrl + Z)')).toBeDefined();
		for (const name of ['Back', 'Save', 'Enter focus mode', 'Email background color']) {
			expect(button(name), name).toBeUndefined();
		}
		expect(wrapper.find('[data-testid="subject-fields"]').exists()).toBe(false);
	});

	it('puts an image from the media library into the design', async () => {
		const { wrapper, bodyBlocks, errors } = await mountBody([imageBlock('i1')]);
		await wrapper.get('[data-block-id="i1"]').trigger('click');
		await flushPromises();
		expect(document.querySelector('img[alt="team.png"]')).toBeNull();

		await browseImages();
		document.querySelector('img[alt="team.png"]')!.closest('button')!.click();
		await flushPromises();

		expect(errors).toEqual([]);
		expect((bodyBlocks.value[0]!.content as ImageBlockContent).src).toBe(ASSET.url);
		expect(wrapper.findComponent(MediaPickerModal).props('open')).toBe(false);
	});

	it('leaves a pasted image to the composer, which attaches it', async () => {
		const { wrapper, bodyBlocks } = await mountBody([text('t1', '<p>Hi</p>')]);
		const event = new Event('paste', { bubbles: true, cancelable: true });
		const image = new File(['x'], 'shot.png', { type: 'image/png' });
		Object.assign(event, {
			clipboardData: {
				items: [{ type: 'image/png', getAsFile: () => image }],
				getData: () => '<img src="https://example.com/shot.png">',
			},
		});
		wrapper.get('[data-block-id="t1"]').element.dispatchEvent(event);
		await flushPromises();

		expect(event.defaultPrevented).toBe(false);
		expect(bodyBlocks.value.map((block) => block.id)).toEqual(['t1']);
	});

	it('says so when pasted text had a picture the mail cannot carry', async () => {
		const { wrapper, bodyBlocks } = await mountBody([text('t1', '<p>Hi</p>')]);
		const event = new Event('paste', { bubbles: true, cancelable: true });
		const html = '<p>Look</p><img src="file:///C:/clip_image001.png">';
		Object.assign(event, {
			clipboardData: { items: [], getData: (type: string) => (type === 'text/html' ? html : '') },
		});
		wrapper.get('[data-block-id="t1"]').element.dispatchEvent(event);
		await flushPromises();

		expect(bodyBlocks.value.map((block) => (block.content as TextBlockContent).html)).toEqual([
			'<p>Hi</p>',
			'Look',
		]);
		expect(showToast).toHaveBeenCalledExactlyOnceWith(
			'A picture in the pasted text was left out. Add it with an image block.',
			'warning'
		);
	});

	it.each([
		['owner', true],
		['editor', false],
	] as const)('offers saving a block and uploading to an %s: %s', async (as, allowed) => {
		role.value = as;
		const { wrapper, errors } = await mountBody([imageBlock('i1')]);
		await wrapper.get('[data-block-id="i1"]').trigger('click');
		await flushPromises();
		expect(button('Save as reusable block') !== undefined).toBe(allowed);

		await browseImages();
		expect(document.querySelector('img[alt="team.png"]')).not.toBeNull();
		const tabs = [...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
		expect(tabs.some((label) => label?.trim() === 'Upload')).toBe(allowed);
		expect(errors).toEqual([]);
	});

	it('has the text in the blocks while it is still being typed', async () => {
		const { wrapper, bodyBlocks } = await mountBody([text('t1', '<p>Hi</p>')]);
		const block = wrapper.get('[data-block-id="t1"]');
		await block.trigger('click');
		await block.trigger('dblclick');
		await flushPromises();
		const editor = wrapper.get<HTMLElement>('[data-inline-text]');
		editor.element.innerHTML = '<p>Lunch at noon</p>';
		await editor.trigger('input');
		await flushPromises();

		expect((bodyBlocks.value[0]!.content as TextBlockContent).html).toBe('<p>Lunch at noon</p>');
		// Still open, on the same element: the caret has not moved.
		expect(wrapper.get('[data-inline-text]').element).toBe(editor.element);
	});

	it('shows a design restored over an edited one, and types on from it', async () => {
		const { wrapper, bodyBlocks } = await mountBody([text('t1', '<p>Hi</p>')]);
		const type = async (html: string) => {
			const block = wrapper.get('[data-block-id="t1"]');
			await block.trigger('click');
			await block.trigger('dblclick');
			await flushPromises();
			const editor = wrapper.get<HTMLElement>('[data-inline-text]');
			const before = editor.element.innerHTML;
			editor.element.innerHTML = html;
			await editor.trigger('input');
			await flushPromises();
			return before;
		};
		await type('<p>Edited</p>');

		bodyBlocks.value = [text('t1', '<p>Restored</p>')];
		await flushPromises();
		expect(wrapper.find('[data-inline-text]').exists()).toBe(false);
		expect(await type('<p>Restored, then edited</p>')).toBe('<p>Restored</p>');
		expect((bodyBlocks.value[0]!.content as TextBlockContent).html).toBe(
			'<p>Restored, then edited</p>'
		);
	});

	it('closes an open builder menu on Escape before the composer sees the key', async () => {
		const { wrapper } = await mountBody([text('t1', '<p>Hi</p>'), imageBlock('i1')]);
		// Stands for the composer's own Escape, a capture listener around the body.
		const composerKeys = vi.fn();
		document.addEventListener('keydown', composerKeys, true);
		const escape = (on: Element) =>
			on.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
			);

		await wrapper.get('[data-block-id="i1"]').trigger('click');
		await flushPromises();
		button('Content')!.click();
		await flushPromises();
		expect(button('Content')!.getAttribute('aria-expanded')).toBe('true');
		escape(button('Content')!);
		await flushPromises();
		expect(button('Content')!.getAttribute('aria-expanded')).toBe('false');

		const block = wrapper.get('[data-block-id="t1"]');
		await block.trigger('click');
		await block.trigger('dblclick');
		await flushPromises();
		const editor = wrapper.get<HTMLElement>('[data-inline-text]').element;
		editor.innerHTML = '/';
		window.getSelection()!.collapse(editor.firstChild, 1);
		await wrapper.get('[data-inline-text]').trigger('input');
		await flushPromises();
		expect(document.querySelector('[role="listbox"]')).not.toBeNull();
		escape(editor);
		await flushPromises();
		expect(document.querySelector('[role="listbox"]')).toBeNull();
		expect(wrapper.find('[data-inline-text]').exists()).toBe(true);

		expect(composerKeys).not.toHaveBeenCalled();
		document.removeEventListener('keydown', composerKeys, true);
	});

	it('keeps the design through plain writing and back', async () => {
		const { wrapper, bodyBlocks, mode, errors } = await mountBody([text('t1', '<p>Hi</p>')]);
		mode.value = 'simple';
		await flushPromises();
		expect(wrapper.findComponent(EmailBuilder).exists()).toBe(false);
		mode.value = 'full';
		await flushPromises();
		expect(wrapper.find('[data-block-id="t1"]').exists()).toBe(true);
		expect(bodyBlocks.value.map((block) => block.id)).toEqual(['t1']);
		expect(errors).toEqual([]);
	});

	it('on a screen too narrow for the canvas, says so and leads back to writing', async () => {
		builderFits.value = false;
		const { wrapper, bodyBlocks, mode } = await mountBody([text('t1', '<p>Hi</p>')]);
		expect(wrapper.findComponent(EmailBuilder).exists()).toBe(false);
		await wrapper.get('button').trigger('click');
		expect(mode.value).toBe('simple');
		expect(bodyBlocks.value.map((block) => block.id)).toEqual(['t1']);
	});
});
