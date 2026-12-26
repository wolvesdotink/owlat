/**
 * The filter editor offers, per mailbox, only actions that can take effect.
 * A connected mailbox's filters run only through "Run on existing mail", which
 * never forwards, deletes or discards.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, ref, watch } from 'vue';
import { mount } from '@vue/test-utils';
import { installNuxtStubs } from '~/__tests__/a11y';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import PostboxFilterPreviewResult from '../PostboxFilterPreviewResult.vue';
import PostboxFilterRuleBuilder from '../PostboxFilterRuleBuilder.vue';
import type { FilterAction } from '~/composables/postbox/usePostboxFilters';

const HOSTED = { scope: 'personal' };
const CONNECTED = { scope: 'personal', kind: 'external' };

/** Every set of arguments the preview query was asked with. */
const previewReads: unknown[] = [];

beforeEach(() => {
	previewReads.length = 0;
	installNuxtStubs({
		...i18nStubs,
		useConvexQuery: (_reference: unknown, args: () => unknown) => {
			watch(args, (value) => previewReads.push(value), { immediate: true, flush: 'sync' });
			return {
				data: computed(() => undefined),
				isLoading: ref(false),
				error: ref(null),
				refetch: vi.fn(),
			};
		},
		usePostboxFolders: () => ({ folders: ref([]) }),
		usePostboxLabels: () => ({ labels: ref([]) }),
	});
});

function mountBuilder(mailbox: Record<string, unknown>, actions: FilterAction[]) {
	return mount(PostboxFilterRuleBuilder, {
		props: {
			mailboxId: 'mb_1' as never,
			mailbox,
			modelValue: {
				name: 'Receipts',
				conditions: [{ field: 'from', op: 'contains', value: 'shop' }],
				actions,
				matchType: 'all',
				stopProcessing: false,
			},
		},
		global: {
			plugins: [createTestI18n()],
			components: { PostboxFilterPreviewResult },
			stubs: { UiCheckbox: true, UiQueryBoundary: true },
		},
	});
}

const actionChoices = (wrapper: ReturnType<typeof mountBuilder>, row: number) =>
	wrapper
		.findAll(`select[aria-label="Action ${row + 1}"] option`)
		.map((o) => (o.element as HTMLOptionElement).value);

describe('the filter editor, per mailbox kind', () => {
	it('offers forward, delete and discard on a hosted mailbox and says nothing', () => {
		const wrapper = mountBuilder(HOSTED, [{ type: 'addLabel' }]);
		expect(actionChoices(wrapper, 0)).toEqual(
			expect.arrayContaining(['forward', 'delete', 'discard'])
		);
		expect(wrapper.find('[data-testid="connected-mailbox-notice"]').exists()).toBe(false);
		expect(wrapper.findComponent({ name: 'UiCheckbox' }).exists()).toBe(true);
	});

	it('leaves forward, delete and discard out on a connected mailbox and says why', () => {
		const wrapper = mountBuilder(CONNECTED, [{ type: 'addLabel' }]);
		const choices = actionChoices(wrapper, 0);
		expect(choices).not.toContain('forward');
		expect(choices).not.toContain('delete');
		expect(choices).not.toContain('discard');
		expect(choices).toContain('moveToFolder');
		expect(wrapper.get('[data-testid="connected-mailbox-notice"]').text()).toContain(
			'does not run on new mail'
		);
		// A run applies one filter at a time, so there is nothing later to stop.
		expect(wrapper.findComponent({ name: 'UiCheckbox' }).exists()).toBe(false);
	});

	it('keeps a saved forward editable on a connected mailbox and says it does nothing', () => {
		const wrapper = mountBuilder(CONNECTED, [
			{ type: 'forward', forwardTo: 'desk@elsewhere.test' },
			{ type: 'addLabel' },
		]);
		expect(actionChoices(wrapper, 0)).toContain('forward');
		// The other row is not offered the action it cannot run.
		expect(actionChoices(wrapper, 1)).not.toContain('forward');
		const notes = wrapper.findAll('[data-testid="filter-action-unavailable"]');
		expect(notes).toHaveLength(1);
		expect(notes[0]!.text()).toContain('never runs');
	});
});

describe('the preview of matching mail', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const openPreview = async () => {
		const wrapper = mountBuilder(HOSTED, [{ type: 'addLabel' }]);
		await wrapper.get('button[aria-expanded]').trigger('click');
		return wrapper;
	};
	const operandsRead = () =>
		previewReads
			.filter((args) => args !== 'skip')
			.map((args) => (args as { conditions: Array<{ value: string }> }).conditions[0]!.value);

	it('reads at once when opened, and once for a word typed without a pause', async () => {
		const wrapper = await openPreview();
		expect(operandsRead()).toEqual(['shop']);

		const operand = wrapper
			.findAll('input')
			.find((input) => (input.element as HTMLInputElement).value === 'shop')!;
		for (const value of ['shopp', 'shoppi', 'shoppin', 'shopping']) {
			await operand.setValue(value);
			await vi.advanceTimersByTimeAsync(100);
		}
		expect(operandsRead()).toEqual(['shop']);

		await vi.advanceTimersByTimeAsync(300);
		expect(operandsRead()).toEqual(['shop', 'shopping']);
	});

	it('counts mail in Spam only once the filter keeps its sender out of it', async () => {
		const wrapper = await openPreview();
		expect(previewReads.at(-1)).not.toHaveProperty('isSpamIncluded');
		const action = wrapper.get('select[aria-label="Action 1"]');
		await action.setValue('markRead');
		await vi.advanceTimersByTimeAsync(300);
		expect(operandsRead()).toEqual(['shop']);
		await action.setValue('neverSpam');
		await vi.advanceTimersByTimeAsync(300);
		expect(previewReads.at(-1)).toMatchObject({ isSpamIncluded: true });
	});

	it('stops at once when closed, also with a read waiting', async () => {
		const wrapper = await openPreview();
		const operand = wrapper
			.findAll('input')
			.find((input) => (input.element as HTMLInputElement).value === 'shop')!;
		await operand.setValue('shopping');
		await wrapper.get('button[aria-expanded]').trigger('click');
		await vi.advanceTimersByTimeAsync(1_000);
		expect(previewReads.at(-1)).toBe('skip');
		expect(operandsRead()).toEqual(['shop']);
	});
});

describe('the never-spam action', () => {
	it('is left out on a connected mailbox', () => {
		expect(actionChoices(mountBuilder(HOSTED, [{ type: 'addLabel' }]), 0)).toContain('neverSpam');
		expect(actionChoices(mountBuilder(CONNECTED, [{ type: 'addLabel' }]), 0)).not.toContain(
			'neverSpam'
		);
	});

	it('asks for one exact sender until the filter names one', async () => {
		const wrapper = mountBuilder(HOSTED, [{ type: 'neverSpam' }]);
		const hint = () => wrapper.get('[data-testid="never-spam-hint"]').text();
		expect(hint()).toContain('Add a From condition');
		await wrapper.get('select[aria-label="Condition 1: comparison"]').setValue('domainIs');
		await wrapper.get('input[aria-label="Condition 1: value"]').setValue('gmail.com');
		expect(hint()).toContain('Add a From condition');
		await wrapper.get('input[aria-label="Condition 1: value"]').setValue('shop.example');
		expect(hint()).toContain('proven to come from the sender');
	});

	it('compares only the sender by domain', async () => {
		const wrapper = mountBuilder(HOSTED, [{ type: 'neverSpam' }]);
		const comparison = wrapper.get('select[aria-label="Condition 1: comparison"]');
		await comparison.setValue('domainIs');
		await wrapper.get('select[aria-label="Condition 1: field"]').setValue('to');
		expect(comparison.findAll('option').map((o) => o.element.value)).not.toContain('domainIs');
		expect((comparison.element as HTMLSelectElement).value).toBe('contains');
	});
});
