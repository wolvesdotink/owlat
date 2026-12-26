// @vitest-environment happy-dom
//
// "Show Only If": what can be picked, what the panel says about someone the
// email has no value for, and the way back.
import { mount } from '@vue/test-utils';
import { computed, nextTick } from 'vue';
import { describe, expect, it } from 'vitest';
import { defaultTheme } from '../../../defaults';
import { createBlock } from '../../../utils/blocks';
import { CONDITION_CONTEXT_KEY, type ConditionContext } from '../../../utils/blockCondition';
import type { BlockCondition, EditorBlock } from '../../../types';
import ConditionField from '../fields/ConditionField.vue';
import SelectField from '../fields/SelectField.vue';
import TextField from '../fields/TextField.vue';

function panel(condition?: BlockCondition, context: Partial<ConditionContext> = {}) {
	const block = createBlock('text', defaultTheme) as EditorBlock;
	block.content.condition = condition;
	const field = mount(ConditionField, {
		props: {
			block,
			onUpdate: async (value: BlockCondition | undefined) => {
				await field.setProps({
					block: { ...block, content: { ...block.content, condition: value } } as EditorBlock,
				});
			},
		},
		global: {
			provide: {
				[CONDITION_CONTEXT_KEY]: computed(() => ({
					variables: [{ key: 'firstName', label: 'First name' }],
					allowsOther: false,
					isHonoured: () => true,
					...context,
				})),
			},
		},
	});
	const select = (index: number) => field.findAllComponents(SelectField)[index]!;
	const last = () => field.emitted('update')?.at(-1)?.[0];
	return { field, select, last };
}

describe('the condition of a Block', () => {
	it('starts closed and is complete once a value is picked', async () => {
		const { field, select, last } = panel();
		expect(select(0).get('button').text()).toBe('Always shown');
		expect(field.findAllComponents(SelectField)).toHaveLength(1);

		select(0).vm.$emit('update', 'firstName');
		await field.vm.$nextTick();
		expect(last()).toEqual({ variable: 'firstName', operator: 'exists' });
		expect(field.text()).toContain('If First name is missing or empty, this block is left out.');

		select(1).vm.$emit('update', 'notExists');
		await field.vm.$nextTick();
		expect(field.text()).toContain('If First name is missing or empty, this block is shown.');
	});

	it('asks what to compare with before it says who sees the block', async () => {
		const { field, select } = panel({ variable: 'firstName', operator: 'exists' });
		select(1).vm.$emit('update', 'equals');
		await nextTick();
		expect(field.text()).toContain('Fill in what to compare with');
		expect(field.text()).not.toContain('missing or empty');
		field.getComponent(TextField).vm.$emit('update', 'Ada');
		await nextTick();
		expect(field.text()).toContain('If First name is missing or empty, this block is left out.');
	});

	it('is removed as a whole', async () => {
		const { field, last } = panel({ variable: 'firstName', operator: 'equals', value: 'Ada' });
		const remove = field.findAll('button').find((b) => b.text() === 'Always show this block')!;
		await remove.trigger('click');
		expect(last()).toBeUndefined();
		expect(field.findAllComponents(SelectField)).toHaveLength(1);
	});

	it('keeps a value the email does not know, and says so', () => {
		const { field, select } = panel({ variable: 'company', operator: 'exists' });
		expect(select(0).get('button').text()).toBe('company');
		expect(field.text()).toContain('This email does not know "company"');
	});

	it('takes any name in a saved block', async () => {
		const { field, select, last } = panel(undefined, { allowsOther: true });
		const options = select(0).props('options') as { label: string; value: string }[];
		expect(options.map(({ label }) => label)).toEqual(['First name', 'Another value...']);
		select(0).vm.$emit('update', options[1]!.value);
		await field.vm.$nextTick();
		// No condition before there is a name: it would hide the block from everyone.
		expect(field.emitted('update')).toBeUndefined();
		field.getComponent(TextField).vm.$emit('update', 'orderNumber');
		await field.vm.$nextTick();
		expect(last()).toEqual({ variable: 'orderNumber', operator: 'exists' });
		expect(field.text()).not.toContain('does not know');

		field.getComponent(TextField).vm.$emit('update', ' ');
		await field.vm.$nextTick();
		expect(last()).toBeUndefined();
		expect(field.findComponent(TextField).exists()).toBe(true);
	});

	it('keeps the text field open while a stored name is edited', async () => {
		const { field } = panel({ variable: 'firstNam', operator: 'exists' }, { allowsOther: true });
		for (const name of ['firstName', 'firstName2', '', 'orderNumber']) {
			field.getComponent(TextField).vm.$emit('update', name);
			await nextTick();
			expect(field.getComponent(TextField).props('value')).toBe(name);
		}
	});

	it('goes back to the list when a typed name is removed', async () => {
		const { field, select } = panel(undefined, { allowsOther: true });
		const options = select(0).props('options') as { value: string }[];
		select(0).vm.$emit('update', options.at(-1)!.value);
		await nextTick();
		field.getComponent(TextField).vm.$emit('update', 'orderNumber');
		await nextTick();
		await field.get('button.text-brand').trigger('click');
		expect(field.findComponent(TextField).exists()).toBe(false);
		expect(select(0).get('button').text()).toBe('Always shown');
	});

	it('asks for a variable first in an email without any', () => {
		const { field } = panel(undefined, { variables: [] });
		expect(field.text()).toContain('Create a variable first');
		expect(field.findComponent(SelectField).exists()).toBe(false);
	});

	it('can only be removed where no send reads it', () => {
		const { field } = panel(
			{ variable: 'firstName', operator: 'exists' },
			{ isHonoured: () => false }
		);
		expect(field.text()).toContain('A condition does not work here');
		expect(field.findAll('button').map((b) => b.text())).toEqual(['Always show this block']);
	});
});
