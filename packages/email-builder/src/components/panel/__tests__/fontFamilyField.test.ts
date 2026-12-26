// @vitest-environment happy-dom
//
// Blocks offer the fonts of the brand kit. A font an email already holds stays
// selected and shown, also when it is not on that list.
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import { describe, expect, it } from 'vitest';
import { BRAND_FONTS } from '@owlat/shared/brandKit';
import { defaultTheme } from '../../../defaults';
import { createBlock } from '../../../utils/blocks';
import { BLOCK_FONTS_KEY } from '../../../utils/fontOptions';
import PropertyField from '../PropertyField.vue';
import SelectField from '../fields/SelectField.vue';

function fontField(value: string, provide = {}) {
	const field = mount(PropertyField, {
		props: {
			field: { key: 'fontFamily', label: 'Font Family', type: 'fontFamily' },
			value,
			block: createBlock('text'),
			theme: defaultTheme,
		},
		global: { provide },
	});
	const select = field.findComponent(SelectField);
	return {
		shown: select.get('button').text(),
		options: select.props('options') as { label: string; value: string }[],
	};
}

describe('the font of a Block', () => {
	it('is picked from the brand kit list, web fonts included', () => {
		const { shown, options } = fontField('');
		expect(shown).toBe('Default');
		expect(options.slice(1).map((option) => option.value)).toEqual(
			BRAND_FONTS.map((font) => font.stack)
		);
		expect(options.map((option) => option.label)).toEqual(
			expect.arrayContaining(['Helvetica', 'System default', 'Playfair Display'])
		);
	});

	it.each([
		['Verdana, Geneva, sans-serif', 'Verdana'],
		['Helvetica, Arial, sans-serif', 'Helvetica'],
		["'Times New Roman', Times, serif", 'Times New Roman'],
		["'Courier New', Courier, monospace", 'Courier New'],
	])('stays %s in an email that holds it, under one name', (stack, name) => {
		const { shown, options } = fontField(stack);
		expect(shown).toBe(name);
		expect(options.filter((option) => option.label === name)).toEqual([
			{ label: name, value: stack },
		]);
	});

	it('stays when it is not on the list at all', () => {
		const { shown, options } = fontField("'Comic Neue', cursive");
		expect(shown).toBe('Comic Neue');
		expect(options).toHaveLength(BRAND_FONTS.length + 2);
	});

	it('stays a web font where the host offers none', () => {
		const inter = "'Inter', Arial, sans-serif";
		const { shown, options } = fontField(inter, {
			[BLOCK_FONTS_KEY]: ref(BRAND_FONTS.filter((font) => !font.webFontUrl)),
		});
		expect(shown).toBe('Inter');
		expect(options.map((option) => option.label)).not.toContain('Lora');
	});
});
