// @vitest-environment happy-dom
//
// `selectBlock` is how a host points at a Block from outside the builder: the
// pre-send checks' "Show me" opens the editor on the Block a problem was found
// in. It has to select the right Block, scroll it into view and leave a
// preview for the canvas, and say so when the Block no longer exists.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import EmailBuilder from '../EmailBuilder.vue';
import UnifiedToolbar from '../canvas/UnifiedToolbar.vue';
import { EmailBuilderHandlersKey } from '../../composables/useEmailBuilderHandlers';
import { createBlock } from '../../utils/blocks';
import { defaultTheme } from '../../defaults';
import { shownText } from '../../__tests__/flatTree';
import type { EditorBlock, TextBlockContent } from '../../types';

function text(id: string, html: string): EditorBlock {
	const block = createBlock('text', defaultTheme);
	block.id = id;
	(block.content as TextBlockContent).html = html;
	return block;
}

const originalScrollIntoView = Element.prototype.scrollIntoView;

type Exposed = { selectBlock: (id: string) => boolean };

async function mountBuilder(blocks: EditorBlock[]) {
	const wrapper = mount(EmailBuilder, {
		props: { blocks, subject: 'Subject', name: 'Name', variables: [] },
		global: {
			provide: {
				[EmailBuilderHandlersKey as symbol]: {
					uploadImage: async () => ({ url: '', storageId: '' }),
				},
			},
			stubs: { EditorHeader: true, PreviewPanel: true, FloatingBlockSidebar: true },
		},
		attachTo: document.body,
	});
	await flushPromises();
	return wrapper;
}

afterEach(() => {
	Element.prototype.scrollIntoView = originalScrollIntoView;
});

describe('EmailBuilder selectBlock', () => {
	it('selects the Block and scrolls it into view', async () => {
		const scrollIntoView = vi.fn();
		Element.prototype.scrollIntoView = scrollIntoView;
		const w = await mountBuilder([text('b-1', '<p>First</p>'), text('b-2', '<p>Second</p>')]);

		expect((w.vm as unknown as Exposed).selectBlock('b-2')).toBe(true);
		await flushPromises();

		const current = w.find('[aria-current="true"]');
		expect(current.exists()).toBe(true);
		expect(shownText(current.element)).toContain('Second');
		expect(scrollIntoView).toHaveBeenCalled();
	});

	it('answers false for a Block that is not on the canvas', async () => {
		const w = await mountBuilder([text('b-1', '<p>First</p>')]);

		expect((w.vm as unknown as Exposed).selectBlock('gone')).toBe(false);
		await flushPromises();

		expect(w.find('[aria-current="true"]').exists()).toBe(false);
	});

	it('puts the block toolbar and the block keys away while the preview is shown', async () => {
		const w = await mountBuilder([text('b-1', '<p>First</p>'), text('b-2', '<p>Second</p>')]);
		(w.vm as unknown as Exposed).selectBlock('b-2');
		await flushPromises();
		expect(w.findComponent(UnifiedToolbar).exists()).toBe(true);

		const header = w.findComponent({ name: 'EditorHeader' });
		header.vm.$emit('toggle-preview');
		await flushPromises();
		expect(w.findComponent(UnifiedToolbar).exists()).toBe(false);
		window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', cancelable: true }));

		header.vm.$emit('toggle-preview');
		await flushPromises();
		expect(shownText(w.find('[aria-current="true"]').element)).toContain('Second');
		const toolbar = w.findComponent(UnifiedToolbar);
		expect(toolbar.props('block').id).toBe('b-2');
		expect(toolbar.props('anchorElement').isConnected).toBe(true);
	});
});
