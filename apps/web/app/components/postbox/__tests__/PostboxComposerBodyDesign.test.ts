/**
 * The composer body in Designer mode, with the REAL email builder: it injects
 * its handlers from an ancestor and throws without them, which a stubbed
 * builder never shows. Covered here: the builder opens, what it offers in a
 * personal mail, who may upload and save blocks, and that a design (the text
 * still being typed included) reaches the composer's blocks and survives a
 * round trip through plain writing. What the message held before the design was
 * opened stays in it: the written text in a first text block, the signature and
 * the quoted mail below the design.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineAsyncComponent, defineComponent, h, onErrorCaptured, ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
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
import { applySignatureToBody } from '~/composables/postbox/usePostboxSignatureBody';
import { replaceAnswerText, splitAnswerBody } from '~/utils/answerDraft';
import { appendShareLinkBlock } from '~/utils/postboxShareLink';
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
async function mountBody(
	blocks: EditorBlock[] = [],
	startMode: ComposerMode = 'full',
	startBody = ''
) {
	const bodyBlocks = ref<EditorBlock[]>(blocks);
	const bodyHtml = ref(startBody);
	const imageUrls = ref(new Map<string, string>());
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
						inlineImageSources: { scope: 'draft-1', urls: imageUrls.value },
						persistentToolbar: false,
						rewriteEnabled: false,
						embedImage: async () => null,
						onRemoveEmbeddedImage: () => {},
						bindEditor: () => {},
						bodyHtml: bodyHtml.value,
						'onUpdate:bodyHtml': (next: string) => (bodyHtml.value = next),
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
	return { wrapper, bodyBlocks, bodyHtml, imageUrls, mode, errors };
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

describe('what the message already holds when the design opens', () => {
	const SIGNATURE = '<br><br><div data-postbox-signature="true"><p>Ines Ortiz</p></div>';
	const QUOTE =
		'<br><br><div class="gmail_quote"><div>On Monday, Jonas wrote:</div>' +
		'<blockquote class="gmail_quote"><p>Could you send the invoice?</p></blockquote></div>';
	const WRITTEN = '<p>Here it <b>is</b></p>';

	const htmlOf = (block: EditorBlock | undefined) => (block?.content as TextBlockContent).html;
	const written = (bodyHtml: string) => splitAnswerBody(bodyHtml).fresh;
	const below = (wrapper: VueWrapper) => wrapper.find('[data-testid="postbox-design-tail"]');

	async function typeInto(wrapper: VueWrapper, id: string, html: string) {
		const block = wrapper.get(`[data-block-id="${id}"]`);
		await block.trigger('click');
		await block.trigger('dblclick');
		await flushPromises();
		const editor = wrapper.get<HTMLElement>('[data-inline-text]');
		editor.element.innerHTML = html;
		await editor.trigger('input');
		await flushPromises();
	}

	it('starts the design with the written text', async () => {
		const { wrapper, bodyBlocks, errors } = await mountBody([], 'full', WRITTEN);
		expect(errors).toEqual([]);
		expect(bodyBlocks.value.map((block) => [block.type, htmlOf(block)])).toEqual([
			['text', WRITTEN],
		]);
		expect(wrapper.find(`[data-block-id="${bodyBlocks.value[0]!.id}"]`).exists()).toBe(true);
		// Where the design begins: undo cannot take the text away.
		expect(button('Undo (Ctrl + Z)')!.disabled).toBe(true);
	});

	it('starts empty when nothing but an empty line was written', async () => {
		const { bodyBlocks, bodyHtml } = await mountBody([], 'full', `<p><br></p>${QUOTE}`);
		expect(bodyBlocks.value).toEqual([]);
		expect(bodyHtml.value).toBe(QUOTE);
	});

	it('shows the signature and the quoted mail below the design and leaves them as they are', async () => {
		const { wrapper, bodyBlocks, bodyHtml } = await mountBody(
			[],
			'full',
			`${WRITTEN}${SIGNATURE}${QUOTE}`
		);
		expect(below(wrapper).text()).toContain('Ines Ortiz');
		expect(below(wrapper).text()).toContain('Could you send the invoice?');
		expect(JSON.stringify(bodyBlocks.value)).not.toMatch(/Ines Ortiz|Could you send/);

		await typeInto(wrapper, bodyBlocks.value[0]!.id, '<p>Attached</p>');
		expect(splitAnswerBody(bodyHtml.value).tail).toBe(`${SIGNATURE}${QUOTE}`);
		// The text the checks before sending read is the design's.
		expect(written(bodyHtml.value)).toContain('<p>Attached</p>');
		expect(written(bodyHtml.value)).not.toContain('Here it');
	});

	it('shows nothing below a design in a message without either', async () => {
		const { wrapper } = await mountBody([], 'full', WRITTEN);
		expect(below(wrapper).exists()).toBe(false);
	});

	it('shows a signature picked while the design is open', async () => {
		const { wrapper, bodyHtml, bodyBlocks } = await mountBody([], 'full', `${WRITTEN}${QUOTE}`);
		const before = bodyBlocks.value;
		bodyHtml.value = applySignatureToBody(bodyHtml.value, '<p>Ines Ortiz</p>');
		await flushPromises();
		expect(below(wrapper).text()).toMatch(/Ines Ortiz.*Jonas wrote/);
		expect(bodyBlocks.value).toBe(before);
	});

	it('does not add the text again when the draft is opened a second time', async () => {
		const first = await mountBody([], 'full', `${WRITTEN}${QUOTE}`);
		first.wrapper.unmount();
		const again = await mountBody(first.bodyBlocks.value, 'full', first.bodyHtml.value);
		expect(again.bodyBlocks.value).toHaveLength(1);
		expect(again.bodyHtml.value).toBe(first.bodyHtml.value);
	});

	it('stays empty when every block was deleted', async () => {
		const first = await mountBody([], 'full', `${WRITTEN}${QUOTE}`);
		first.bodyBlocks.value = [];
		await flushPromises();
		expect(first.bodyHtml.value).toBe(QUOTE);
		first.wrapper.unmount();
		const again = await mountBody([], 'full', first.bodyHtml.value);
		expect(again.bodyBlocks.value).toEqual([]);
	});

	it('keeps text an older draft holds beside its design', async () => {
		const { bodyBlocks } = await mountBody([text('t1', '<p>Hi</p>')], 'full', WRITTEN);
		expect(bodyBlocks.value.map(htmlOf)).toEqual([WRITTEN, '<p>Hi</p>']);
	});

	it('takes the text over on a screen too narrow for the canvas', async () => {
		builderFits.value = false;
		const { bodyBlocks } = await mountBody([], 'full', WRITTEN);
		expect(bodyBlocks.value.map(htmlOf)).toEqual([WRITTEN]);
	});

	it('puts a share link that replaces an attachment into the design', async () => {
		const { bodyBlocks, bodyHtml } = await mountBody([], 'full', WRITTEN);
		bodyHtml.value = appendShareLinkBlock(
			bodyHtml.value,
			'<p><a href="https://example.com/s/1">plan.pdf</a></p>'
		);
		await flushPromises();
		expect(bodyBlocks.value).toHaveLength(2);
		expect(htmlOf(bodyBlocks.value[0])).toBe(WRITTEN);
		expect(htmlOf(bodyBlocks.value[1])).toContain('https://example.com/s/1');
		expect(written(bodyHtml.value).split('https://example.com/s/1')).toHaveLength(2);
	});

	it('puts an AI draft in place of the written text, and that text back on Discard', async () => {
		const divider = { ...createBlock('divider', defaultTheme), id: 'd1' };
		const { bodyBlocks, bodyHtml } = await mountBody([], 'full', `${WRITTEN}${QUOTE}`);
		bodyBlocks.value = [...bodyBlocks.value, divider];
		await flushPromises();
		const writtenBefore = written(bodyHtml.value);

		bodyHtml.value = replaceAnswerText(bodyHtml.value, 'Sent on Friday.');
		await flushPromises();
		expect(bodyBlocks.value.map((block) => block.type)).toEqual(['text', 'divider']);
		expect(htmlOf(bodyBlocks.value[0])).toBe('<p>Sent on Friday.</p>');

		bodyHtml.value = `${writtenBefore}${QUOTE}`;
		await flushPromises();
		expect(htmlOf(bodyBlocks.value[0])).toBe(WRITTEN);
		expect(bodyBlocks.value[1]!.id).toBe('d1');
	});

	describe('a picture pasted into the text', () => {
		const PICTURE = '<p>See</p><img data-inline-cid="a1@owlat.inline" alt="Plan">';
		const URL = 'https://files.example.com/a1?x=1&y=2';

		it('shows from its own URL and is stored by its part', async () => {
			const { wrapper, bodyBlocks, bodyHtml, imageUrls } = await mountBody([], 'full', PICTURE);
			expect(htmlOf(bodyBlocks.value[0])).toContain('src="cid:a1@owlat.inline"');
			// The send drops a part the text no longer names, by this marker.
			expect(written(bodyHtml.value)).toContain('data-inline-cid="a1@owlat.inline"');

			imageUrls.value = new Map([['a1@owlat.inline', URL]]);
			await flushPromises();
			const id = bodyBlocks.value[0]!.id;
			const shown = wrapper
				.get(`[data-block-id="${id}"]`)
				.findAll('[data-rendered-block]')
				.flatMap((host) => [...host.element.shadowRoot!.querySelectorAll('img')]);
			expect(shown.map((img) => img.getAttribute('src'))).toEqual([URL]);

			const block = wrapper.get(`[data-block-id="${id}"]`);
			await block.trigger('click');
			await block.trigger('dblclick');
			await flushPromises();
			const editor = wrapper.get<HTMLElement>('[data-inline-text]');
			expect(editor.element.querySelector('img')!.getAttribute('src')).toBe(URL);
			editor.element.querySelector('p')!.textContent = 'Look';
			await editor.trigger('input');
			await flushPromises();
			expect(htmlOf(bodyBlocks.value[0])).toContain('<p>Look</p>');
			expect(htmlOf(bodyBlocks.value[0])).toContain('src="cid:a1@owlat.inline"');
			expect(htmlOf(bodyBlocks.value[0])).not.toContain('files.example.com');
		});

		it('is not dropped as an empty block when it is all that was written', async () => {
			const { wrapper, bodyBlocks } = await mountBody(
				[],
				'full',
				'<img data-inline-cid="a1@owlat.inline" alt="Plan">'
			);
			const block = wrapper.get(`[data-block-id="${bodyBlocks.value[0]!.id}"]`);
			await block.trigger('click');
			await block.trigger('dblclick');
			await flushPromises();
			await wrapper.get('[data-inline-text]').trigger('keydown', { key: 'Escape' });
			await flushPromises();
			expect(wrapper.find('[data-inline-text]').exists()).toBe(false);
			expect(bodyBlocks.value).toHaveLength(1);
		});
	});
});
