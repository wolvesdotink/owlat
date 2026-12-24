/** The brand kit takes a colour in any common notation and stores it as solid hex. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import ColorField from '../ColorField.vue';
import Swatches from '../Swatches.vue';

beforeEach(() => {
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
});

const global = { plugins: [createTestI18n()], stubs: { UiButton: true } };
const ERROR = 'Enter a solid color';

const notations = [
	['teal', '#008080'],
	['rgb(196, 120, 90)', '#c4785a'],
	['c4785a', '#c4785a'],
	['#ABC', '#aabbcc'],
] as const;

describe('brand kit colour field', () => {
	const mountField = (modelValue: string) => {
		const field = mount(ColorField, {
			props: {
				id: 'c',
				label: 'Primary',
				help: 'Help',
				modelValue,
				'onUpdate:modelValue': (value: string) => field.setProps({ modelValue: value }),
			},
			global,
		});
		return field;
	};

	it.each(notations)('turns "%s" into %s on blur', async (typed, hex) => {
		const field = mountField('#123456');
		await field.get('#c').setValue(typed);
		expect(field.props('modelValue')).toBe(hex);
		expect(field.text()).not.toContain(ERROR);
	});

	it.each(['blurple', 'rgba(0,0,0,0.5)', 'transparent'])('refuses "%s"', async (typed) => {
		const field = mountField('#123456');
		await field.get('#c').setValue(typed);
		expect(field.get<HTMLInputElement>('#c').element.value).toBe(typed);
		expect(field.text()).toContain(ERROR);
	});
});

describe('brand kit swatches', () => {
	const mountSwatches = () => {
		const list = mount(Swatches, {
			props: {
				modelValue: ['#123456', '#888888'],
				'onUpdate:modelValue': (value: string[]) => list.setProps({ modelValue: value }),
			},
			global,
		});
		return list;
	};

	it.each(notations)('turns "%s" into %s on blur', async (typed, hex) => {
		const list = mountSwatches();
		await list.get('input[type="text"]').setValue(typed);
		expect(list.props('modelValue')).toEqual([hex, '#888888']);
		expect(list.text()).not.toContain(ERROR);
	});

	it('says what is wrong with a swatch that is no colour', async () => {
		const list = mountSwatches();
		const input = list.get('input[type="text"]');
		await input.setValue('blurple');
		expect(input.attributes('aria-invalid')).toBe('true');
		expect(list.text()).toContain(ERROR);
	});
});
