// @vitest-environment happy-dom

/**
 * The property panel of a table: choosing the columns to hide on mobile, and
 * that choice staying on its column while the headers are edited.
 */
import { mount } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref } from 'vue';
import { VueDraggable } from 'vue-draggable-plus';
import { describe, expect, it } from 'vitest';
import PropertyGroup from '../PropertyGroup.vue';
import { defaultTheme } from '../../../defaults';
import { tableSchema } from '../../../schema/definitions/table';
import type { EditorBlock, TableBlockContent } from '../../../types';

function mountPanel(extra: Partial<TableBlockContent> = {}) {
	const content = ref({
		headers: ['Item', '', 'Price'],
		rows: [['Lamp', '1', '€49']],
		responsiveMode: 'hide-columns',
		hideOnMobileColumns: [1],
		...extra,
	} as TableBlockContent);
	const groups = tableSchema.groups.filter((g) => ['Data', 'Responsive'].includes(g.label));
	const Host = defineComponent(
		() => () =>
			groups.map((group) =>
				h(PropertyGroup, {
					group: { ...group, collapsed: false },
					block: { id: 't', type: 'table', content: content.value } as EditorBlock,
					theme: defaultTheme,
					onUpdate: (key: string, value: unknown) => {
						content.value = { ...content.value, [key]: value };
					},
				})
			)
	);
	const wrapper = mount(Host, { attachTo: document.body });
	const boxes = () =>
		wrapper.findAll('fieldset label').map((label) => {
			const input = label.get('input').element as HTMLInputElement;
			return { name: label.text(), checked: input.checked, disabled: input.disabled };
		});
	return { wrapper, content, boxes };
}

describe('the hidden columns of a table', () => {
	it('lists the columns by header, or by number without one, in a named group', () => {
		const { wrapper, boxes } = mountPanel();
		expect(wrapper.get('fieldset legend').text()).toBe('Hidden Columns');
		expect(boxes()).toEqual([
			{ name: 'Item', checked: false, disabled: false },
			{ name: 'Column 2', checked: true, disabled: false },
			{ name: 'Price', checked: false, disabled: false },
		]);
	});

	it('hides and shows a column, but never the last visible one', async () => {
		const { wrapper, content, boxes } = mountPanel();
		const input = (index: number) => wrapper.findAll('fieldset input')[index]!;
		await input(2).setValue(true);
		expect(content.value.hideOnMobileColumns).toEqual([1, 2]);
		expect(boxes().map((box) => box.disabled)).toEqual([true, false, false]);
		await input(1).setValue(false);
		expect(content.value.hideOnMobileColumns).toEqual([2]);
	});

	it('is offered only in the hide-columns mode', () => {
		expect(mountPanel({ responsiveMode: 'stack' }).wrapper.find('fieldset').exists()).toBe(false);
	});

	it('follows its column when headers are moved, removed and added', async () => {
		const { wrapper, content } = mountPanel();
		await wrapper.get('[data-move="up"][data-index="1"]').trigger('click');
		await nextTick();
		expect(content.value).toMatchObject({
			headers: ['', 'Item', 'Price'],
			rows: [['1', 'Lamp', '€49']],
			hideOnMobileColumns: [0],
		});

		wrapper.getComponent(VueDraggable).vm.$emit('update:modelValue', [1, 2, 0]);
		await nextTick();
		expect(content.value).toMatchObject({
			headers: ['Item', 'Price', ''],
			rows: [['Lamp', '€49', '1']],
			hideOnMobileColumns: [2],
		});

		await wrapper.get('[aria-label="Remove item 1"]').trigger('click');
		await wrapper
			.findAll('button')
			.find((button) => button.text() === 'Add item')!
			.trigger('click');
		expect(content.value).toMatchObject({
			headers: ['Price', '', ''],
			rows: [['€49', '1', '']],
			hideOnMobileColumns: [1],
		});
	});

	it('leaves the cells alone while a header is typed', async () => {
		const { wrapper, content } = mountPanel();
		const { rows } = content.value;
		await wrapper.get('input[aria-label="Item 2"]').setValue('Qty');
		expect(content.value.headers).toEqual(['Item', 'Qty', 'Price']);
		expect(content.value.rows).toBe(rows);
	});
});
