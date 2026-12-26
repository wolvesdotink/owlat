// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { PropertyField as Field } from '../../../../schema/types';
import type { ColumnsBlockContent, EditorBlock } from '../../../../types';
import { defaultTheme } from '../../../../defaults';
import { getSchema } from '../../../../schema';
import { createBlock } from '../../../../utils/blocks';
import PropertyField from '../../PropertyField.vue';

const columnFields = getSchema('columns')!
	.groups.flatMap((group) => group.fields)
	.filter((field) => field.type === 'columnColor');

function mountField(field: Field, content: Partial<ColumnsBlockContent>) {
	const block = createBlock('columns');
	return mount(PropertyField, {
		props: {
			field,
			value: undefined,
			block: { ...block, content: { ...block.content, ...content } } as EditorBlock,
			theme: defaultTheme,
		},
	});
}

describe('the colours of single columns', () => {
	it('offers what the renderer reads: a background, and both dark colours', () => {
		expect(columnFields.map((field) => field.key)).toEqual([
			'columnStyles.backgroundColor',
			'columnStyles.darkBackgroundColor',
			'columnStyles.darkTextColor',
		]);
	});

	it('changes one column and keeps the styles of all of them', async () => {
		const styles = [{ backgroundColor: '#111111', paddingTop: 8 }];
		const field = mountField(columnFields[1]!, { columnCount: 3, columnStyles: styles });
		const inputs = field.findAll('input[type="text"]');
		expect(inputs).toHaveLength(3);

		await inputs[1]!.setValue('#222222');
		expect(field.emitted('update-keyed')!.at(-1)).toEqual([
			'columnStyles',
			[styles[0], { darkBackgroundColor: '#222222' }, {}],
		]);
	});

	it('shows the colour a column has, and names the column', () => {
		const field = mountField(columnFields[0]!, {
			columnCount: 2,
			columnStyles: [{}, { backgroundColor: '#fef3c7' }],
		});
		const inputs = field.findAll<HTMLInputElement>('input[type="text"]');
		expect(inputs.map((input) => input.element.value)).toEqual(['', '#fef3c7']);
		expect(inputs[1]!.attributes('aria-label')).toContain('Column 2');
	});
});
