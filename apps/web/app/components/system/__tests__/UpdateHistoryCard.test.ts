/** Update history shows the latest runs; the older ones are one click away. */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createTestI18n, expectFullyLocalized, i18nStubs } from '~/__tests__/i18n';

import UpdateHistoryCard from '../UpdateHistoryCard.vue';

beforeAll(() => {
	Object.assign(globalThis, { useI18n: i18nStubs.useI18n });
});

const T0 = Date.UTC(2026, 9, 1, 12);
const run = (n: number) => ({
	_id: `run-${n}`,
	versionFrom: `0.6.${n - 1}`,
	versionTo: `0.6.${n}`,
	startedAt: T0,
	finishedAt: T0 + 90_000,
	status: 'success',
});

function mountCard(count: number) {
	vi.stubGlobal('useConvexQuery', () => ({
		data: computed(() => Array.from({ length: count }, (_, i) => run(count - i))),
		error: computed(() => null),
		refetch: vi.fn(),
	}));
	return mount(UpdateHistoryCard, {
		global: {
			plugins: [createTestI18n()],
			stubs: { UiQueryBoundary: true, UiButton: { template: '<button><slot /></button>' } },
		},
	});
}

describe('UpdateHistoryCard', () => {
	it('shows the three latest runs until the list is expanded, and folds again', async () => {
		const wrapper = mountCard(7);
		expect(wrapper.findAll('tbody tr')).toHaveLength(3);
		expect(wrapper.find('tbody tr').text()).toContain('0.6.7');

		const toggle = wrapper.find('[data-test="history-toggle"]');
		expect(toggle.text()).toBe('Show all 7');
		await toggle.trigger('click');
		expect(wrapper.findAll('tbody tr')).toHaveLength(7);
		await toggle.trigger('click');
		expect(wrapper.findAll('tbody tr')).toHaveLength(3);
		expectFullyLocalized(wrapper);
	});

	it('offers no toggle when every run is already on screen', () => {
		expect(mountCard(3).find('[data-test="history-toggle"]').exists()).toBe(false);
	});
});
