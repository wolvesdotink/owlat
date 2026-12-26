/** LightOnlySelect: one email's choice between light only and dark styles, or the brand kit's. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import LightOnlySelect from '../LightOnlySelect.vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';

const emailTheme = ref<{ isLightOnly?: boolean }>({});

const selectStub = {
	props: ['modelValue', 'label', 'options'],
	emits: ['update:modelValue'],
	template: `<ul :data-value="modelValue"><li v-for="option in options" :key="option.value"
		@click="$emit('update:modelValue', option.value)">{{ option.label }}</li></ul>`,
};

const mountSelect = (modelValue: boolean | null) =>
	mount(LightOnlySelect, {
		props: { modelValue },
		global: { plugins: [createTestI18n()], stubs: { UiSelect: selectStub } },
	});

beforeEach(() => {
	emailTheme.value = {};
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('useEmailTheme', () => ({ emailTheme }));
});

describe('LightOnlySelect', () => {
	it.each([
		[null, 'brandKit'],
		[true, 'light'],
		[false, 'dark'],
	])('shows the stored choice %s', (stored, option) => {
		expect(mountSelect(stored).get('ul').attributes('data-value')).toBe(option);
	});

	it('stores what is picked, and null for the brand kit', async () => {
		const picked = async (from: boolean | null, index: number) => {
			const wrapper = mountSelect(from);
			await wrapper.findAll('li')[index]!.trigger('click');
			return wrapper.emitted('update:modelValue');
		};
		expect(await picked(true, 0)).toEqual([[null]]);
		expect(await picked(null, 1)).toEqual([[true]]);
		expect(await picked(null, 2)).toEqual([[false]]);
	});

	it('says what the brand kit does right now', async () => {
		const wrapper = mountSelect(null);
		expect(wrapper.get('li').text()).toBe('Same as the brand kit (with dark styles)');
		emailTheme.value = { isLightOnly: true };
		await wrapper.vm.$nextTick();
		expect(wrapper.get('li').text()).toBe('Same as the brand kit (light only)');
	});
});
