// @vitest-environment happy-dom
//
// Where the editor offers a condition and a repeat: on the Blocks whose
// settings a send reads, which are those directly in an email or a saved block,
// and a repeat only where a send can hold a list. The canvas says which Blocks
// not everyone gets, or gets more than once.
import { afterEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import EmailBuilder from '../EmailBuilder.vue';
import { EmailBuilderHandlersKey } from '../../composables/useEmailBuilderHandlers';
import { createBlock } from '../../utils/blocks';
import { getRegisteredTypes } from '../../registry';
import { defaultTheme } from '../../defaults';
import type { BlockType, EditorBlock, EmailBuilderConfig } from '../../types';

const block = (type: BlockType, id: string, patch: Record<string, unknown> = {}): EditorBlock => {
	const created = createBlock(type, defaultTheme);
	return { ...created, id, content: { ...created.content, ...patch } } as EditorBlock;
};

const onlyNamed = { condition: { variable: 'firstName', operator: 'exists' } };

let wrapper: VueWrapper | undefined;
afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

async function builder(blocks: EditorBlock[], config: Partial<EmailBuilderConfig> = {}) {
	wrapper = mount(EmailBuilder, {
		attachTo: document.body,
		props: {
			blocks,
			subject: 'Subject',
			name: 'Name',
			variables: [
				{ key: 'firstName', label: 'First name' },
				{ key: 'lines', label: 'Lines', type: 'array' },
			],
			config: { assetBaseUrl: undefined, ...config },
		},
		global: {
			provide: {
				[EmailBuilderHandlersKey as symbol]: {
					uploadImage: async () => ({ url: '', storageId: '' }),
				},
			},
			stubs: { EditorHeader: true, PreviewPanel: true, FloatingBlockSidebar: true },
		},
	});
	await flushPromises();
	return wrapper;
}

/** The sections under the toolbar's "More" for the Block `id`. */
async function moreSections(w: VueWrapper, id: string): Promise<string[]> {
	await w.get(`[data-block-id="${id}"]`).trigger('click');
	await flushPromises();
	const more = document.querySelector<HTMLElement>('[role="toolbar"] [aria-label="More"]');
	if (!more) return [];
	more.click();
	await flushPromises();
	const popover = [...document.querySelectorAll('[role="group"]')].at(-1);
	return [
		...(popover?.querySelector('[data-testid="condition-field"]') ? ['Show Only If'] : []),
		...(popover?.querySelector('[data-testid="repeat-field"]') ? ['Repeat For Each'] : []),
	];
}

const perLine = { repeat: { variable: 'lines', itemAlias: 'line' } };

describe('conditions and repeats in the editor', () => {
	it.each(getRegisteredTypes())('offers one for a root %s', async (type) => {
		const w = await builder([block(type as BlockType, 'root')]);
		expect(await moreSections(w, 'root')).toEqual(['Show Only If']);
	});

	it.each(getRegisteredTypes())('offers a repeat too where data holds lists, %s', async (type) => {
		const w = await builder([block(type as BlockType, 'root')], { variableType: 'data' });
		expect(await moreSections(w, 'root')).toEqual(['Show Only If', 'Repeat For Each']);
	});

	it('offers both in a saved block, which goes into either kind of email', async () => {
		const w = await builder([block('text', 'root')], { mode: 'block' });
		expect(await moreSections(w, 'root')).toEqual(['Show Only If', 'Repeat For Each']);
	});

	it('lists a repeat a campaign cannot hold, to remove it, and says it is left out', async () => {
		const w = await builder([block('text', 'root', perLine)]);
		expect(w.get('[data-testid="block-repeat"]').text()).toContain('Left out');
		expect(await moreSections(w, 'root')).toEqual(['Show Only If', 'Repeat For Each']);
		expect(document.querySelector('[data-testid="repeat-field"]')?.textContent).toContain(
			'always left out'
		);
	});

	it('names the repeat on the canvas', async () => {
		const w = await builder([block('text', 'a', { ...onlyNamed, ...perLine })], {
			variableType: 'data',
		});
		expect(w.get('[data-testid="block-repeat"]').text()).toBe('Once per entry of Lines');
		expect(w.get('[data-testid="block-condition"]').text()).toBe('Only if First name is filled in');
		expect(w.get('[data-block-id="a"]').attributes('aria-label')).toContain(
			'Once per entry of Lines'
		);
	});

	it('offers none for a block inside another, whose condition no send reads', async () => {
		const w = await builder([block('container', 'outer', { items: [block('text', 'inner')] })], {
			variableType: 'data',
		});
		expect(await moreSections(w, 'inner')).toEqual([]);
	});

	it('offers none in a composed message', async () => {
		const w = await builder([block('text', 'root')], { mode: 'compose' });
		expect(await moreSections(w, 'root')).toEqual([]);
	});

	it('names the condition on the canvas, for the eye and for a screen reader', async () => {
		const w = await builder([block('text', 'a', onlyNamed), block('text', 'b')]);
		const badges = w.findAll('[data-testid="block-condition"]');
		expect(badges.map((badge) => badge.text())).toEqual(['Only if First name is filled in']);
		expect(w.get('[data-block-id="a"]').attributes('aria-label')).toContain(
			'Only if First name is filled in'
		);
		expect(w.get('[data-block-id="b"]').attributes('aria-label')).not.toContain('Only if');
	});
});
