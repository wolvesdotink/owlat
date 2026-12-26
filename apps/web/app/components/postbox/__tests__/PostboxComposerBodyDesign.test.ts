/**
 * The composer body in Designer mode, with the REAL email builder: it injects
 * its handlers from an ancestor and throws without them, which a stubbed
 * builder never shows. Covered here: the builder opens, what it offers in a
 * personal mail, who may upload and save blocks, and that a design (the text
 * still being typed included) reaches the composer's blocks and survives a
 * round trip through plain writing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineAsyncComponent, defineComponent, h, onErrorCaptured, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import {
	EmailBuilder,
	createBlock,
	defaultTheme,
	type EditorBlock,
	type ImageBlockContent,
	type TextBlockContent,
} from '@owlat/email-builder';
import UiIconBox from '@owlat/ui/components/ui/IconBox.vue';
import UiInput from '@owlat/ui/components/ui/Input.vue';
import UiTabs from '@owlat/ui/components/ui/Tabs.vue';
import { hasPermission, type Permission } from '@owlat/shared/organizationPermissions';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { useEmailImageCopy } from '~/composables/useEmailImageCopy';
import type { ComposerMode } from '~/composables/postbox/usePostboxCompose';
import EmailBuilderViewportGate from '~/components/email/EmailBuilderViewportGate.vue';
import MediaPickerModal from '~/components/MediaPickerModal.vue';
import PostboxComposerBody from '../PostboxComposerBody.vue';

const role = ref<'owner' | 'admin' | 'editor'>('owner');
const builderFits = ref(true);
const query = vi.fn(async (): Promise<unknown> => []);
const showToast = vi.fn();

const ASSET = {
	_id: 'asset-1',
	url: 'https://files.example.com/team.png',
	storageId: 'storage-1',
	filename: 'team.png',
	mimeType: 'image/png',
	fileSize: 10,
};

beforeEach(() => {
	role.value = 'owner';
	builderFits.value = true;
	query.mockReset().mockResolvedValue([]);
	showToast.mockReset();
	vi.stubGlobal('defineAsyncComponent', defineAsyncComponent);
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('usePostboxGhostGate', () => ({ ghostSuggestionsEnabled: ref(false) }));
	vi.stubGlobal('usePermissions', () => ({
		can: (permission: Permission) => hasPermission(role.value, permission),
	}));
	vi.stubGlobal('useEmailBuilderViewport', () => builderFits);
	vi.stubGlobal('useToast', () => ({ showToast }));
	vi.stubGlobal('useEmailImageCopy', useEmailImageCopy);
	vi.stubGlobal('useBackendOperation', () => ({
		run: vi.fn(async () => ({ ok: true, result: 'id-1' })),
	}));
	vi.stubGlobal('requireConvex', () => ({ query }));
	vi.stubGlobal('useDebouncedSearch', () => ({ searchQuery: ref(''), debouncedSearch: ref('') }));
	vi.stubGlobal('usePaginatedQuery', () => ({
		results: ref([ASSET]),
		status: ref('Exhausted'),
		loadMore: vi.fn(),
		isLoading: ref(false),
	}));
	vi.stubGlobal('useDropZone', () => ({
		isDragOver: ref(false),
		handleDragOver: vi.fn(),
		handleDragLeave: vi.fn(),
		handleDrop: vi.fn(),
	}));
});

function text(id: string, html: string): EditorBlock {
	const block = createBlock('text', defaultTheme);
	return { ...block, id, content: { ...block.content, html } } as EditorBlock;
}

/** The composer around the body: it owns the mode and the blocks. */
async function mountBody(blocks: EditorBlock[] = [], startMode: ComposerMode = 'full') {
	const bodyBlocks = ref<EditorBlock[]>(blocks);
	const mode = ref<ComposerMode>(startMode);
	const errors: string[] = [];
	const wrapper = mount(
		defineComponent({
			setup() {
				onErrorCaptured((error) => {
					errors.push(error.message);
					return false;
				});
				return () =>
					h(PostboxComposerBody, {
						mailboxId: 'mbx-1' as never,
						composerMode: mode.value,
						bodyPending: false,
						inlineImageSources: { scope: 'draft-1', urls: new Map() },
						persistentToolbar: false,
						rewriteEnabled: false,
						embedImage: async () => null,
						onRemoveEmbeddedImage: () => {},
						bindEditor: () => {},
						bodyHtml: '<p>Hello</p>',
						'onUpdate:bodyHtml': () => {},
						subject: 'Team lunch',
						'onUpdate:subject': () => {},
						bodyBlocks: bodyBlocks.value,
						'onUpdate:bodyBlocks': (next: EditorBlock[]) => (bodyBlocks.value = next),
						onReturnToWriting: () => (mode.value = 'simple'),
					});
			},
		}),
		{
			attachTo: document.body,
			global: {
				plugins: [createTestI18n()],
				components: { EmailBuilderViewportGate, MediaPickerModal, UiIconBox, UiInput, UiTabs },
				stubs: { PostboxBasicEditor: true },
				mocks: { formatCompactFileSize: (bytes: number) => `${bytes} B` },
			},
		}
	);
	await vi.dynamicImportSettled();
	await flushPromises();
	return { wrapper, bodyBlocks, mode, errors };
}

/** A button by its accessible name, wherever it is (teleported toolbars included). */
function button(name: string): HTMLButtonElement | undefined {
	return [...document.querySelectorAll('button')].find(
		(el) => (el.getAttribute('aria-label') ?? el.textContent ?? '').trim() === name
	);
}

/** Open the media picker from the image block's settings. */
async function browseImages() {
	button('Content')!.click();
	await flushPromises();
	button('Browse or upload images')!.click();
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
