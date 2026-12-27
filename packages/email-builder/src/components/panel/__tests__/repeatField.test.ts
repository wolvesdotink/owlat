// @vitest-environment happy-dom
//
// "Repeat For Each": the lists that can be picked, what an entry is called
// inside the Block, and the way back.
import { mount } from '@vue/test-utils';
import { computed, nextTick } from 'vue';
import { describe, expect, it } from 'vitest';
import { defaultTheme } from '../../../defaults';
import { createBlock } from '../../../utils/blocks';
import { CONDITION_CONTEXT_KEY, type ConditionContext } from '../../../utils/blockCondition';
import type { BlockRepeat, EditorBlock } from '../../../types';
import RepeatField from '../fields/RepeatField.vue';
import SelectField from '../fields/SelectField.vue';
import TextField from '../fields/TextField.vue';

const LINES = {
	key: 'lines',
	label: 'Order lines',
	type: 'array',
	previewValue: '[{"name":"Tent","qty":1}]',
};

function panel(repeat?: BlockRepeat, context: Partial<ConditionContext> = {}) {
	const block = createBlock('text', defaultTheme) as EditorBlock;
	block.content.repeat = repeat;
	const field = mount(RepeatField, {
		props: {
			block,
			onUpdate: async (value: BlockRepeat | undefined) => {
				await field.setProps({
					block: { ...block, content: { ...block.content, repeat: value } } as EditorBlock,
				});
			},
		},
		global: {
			provide: {
				[CONDITION_CONTEXT_KEY]: computed(() => ({
					variables: [],
					lists: [LINES],
					allowsOther: false,
					sendsLists: true,
					isHonoured: () => true,
					...context,
				})),
			},
		},
	});
	const last = () => field.emitted('update')?.at(-1)?.[0];
	return { field, last };
}

describe('the repeat of a Block', () => {
	it('picks a list and names the fields its example has', async () => {
		const { field, last } = panel();
		expect(field.findAll('code')).toHaveLength(0);
		field.getComponent(SelectField).vm.$emit('update', 'lines');
		await nextTick();
		expect(last()).toEqual({ variable: 'lines', itemAlias: 'item' });
		expect(field.text()).toContain('once for each entry of Order lines');
		expect(field.text()).toContain('If the list is empty, the block is left out.');

		field.getComponent(TextField).vm.$emit('update', 'line');
		await nextTick();
		expect(field.findAll('code').map((code) => code.text())).toEqual([
			'{{line.name}}',
			'{{line.qty}}',
		]);
	});

	it('lets the name of an entry be cleared and typed anew', async () => {
		const { field, last } = panel({ variable: 'lines', itemAlias: 'line' });
		const input = field.get<HTMLInputElement>('input[type="text"]');
		await input.setValue('');
		await nextTick();
		expect(input.element.value).toBe('');
		await input.setValue('row');
		expect(last()).toEqual({ variable: 'lines', itemAlias: 'row' });
		await input.setValue('');
		await input.trigger('focusout');
		expect(input.element.value).toBe('item');
	});

	it('limits the entries and takes the limit back', async () => {
		const { field, last } = panel({ variable: 'lines', itemAlias: 'item' });
		await field.get('input[type="number"]').setValue('3');
		expect(last()).toEqual({ variable: 'lines', itemAlias: 'item', maxItems: 3 });
		await field.get('input[type="number"]').setValue('');
		expect(last()).toEqual({ variable: 'lines', itemAlias: 'item' });
	});

	it('is removed as a whole', async () => {
		const { field, last } = panel({ variable: 'lines', itemAlias: 'item', maxItems: 3 });
		await field.get('button.text-brand').trigger('click');
		expect(last()).toBeUndefined();
		expect(field.findAll('code')).toHaveLength(0);
	});

	it('takes any name in a saved block and says where it does not work', async () => {
		const { field, last } = panel(undefined, { lists: [], allowsOther: true });
		const select = field.getComponent(SelectField);
		select.vm.$emit('update', (select.props('options') as { value: string }[])[0]!.value);
		await nextTick();
		field.getComponent(TextField).vm.$emit('update', 'products');
		await nextTick();
		expect(last()).toEqual({ variable: 'products', itemAlias: 'item' });
		expect(field.text()).toContain('they always leave the block out');
		await field.get('button.text-brand').trigger('click');
		expect(field.findComponent(TextField).exists()).toBe(false);
	});

	it('says what is missing: a list, the picked list, or a send that has one', () => {
		expect(panel(undefined, { lists: [] }).field.text()).toContain('type List first');
		const products = { variable: 'products', itemAlias: 'item' };
		expect(panel(products).field.text()).toContain('no list "products"');
		for (const context of [{ sendsLists: false }, { isHonoured: () => false }]) {
			const { field } = panel(products, context);
			expect(field.findComponent(SelectField).exists()).toBe(false);
			expect(field.text()).toContain('Show this block once');
		}
	});
});
