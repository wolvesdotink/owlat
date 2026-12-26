/**
 * The Gmail promotion on a campaign: the closed row says what is set and what is
 * wrong with it, and the dialog refuses what the backend would, before saving.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { ref, toValue, watchEffect } from 'vue';
import type { Id } from '@owlat/api/dataModel';
import GmailPromotionCard from '../GmailPromotionCard.vue';
import GmailPromotionDialog from '../GmailPromotionDialog.vue';
import { createTestI18n, expectFullyLocalized, i18nStubs } from '~/__tests__/i18n';

const campaignId = 'campaign_1' as Id<'campaigns'>;
const mediaAssetId = 'asset_1' as Id<'mediaAssets'>;
const NOW = new Date('2027-03-01T12:00:00Z');
const HOUR = 3_600_000;

const state = ref<unknown>(undefined);
const picture = ref<unknown>(undefined);
const saved: Record<string, unknown>[] = [];

const inputStub = {
	props: ['modelValue', 'label', 'error', 'helpText', 'type'],
	emits: ['update:modelValue'],
	template:
		'<label>{{ label }}<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" /><em v-if="error">{{ error }}</em><small v-else>{{ helpText }}</small></label>',
};
const global = {
	plugins: [createTestI18n()],
	stubs: {
		UiInput: inputStub,
		UiModal: {
			props: ['open', 'title'],
			template: '<div v-if="open" role="dialog"><slot /><slot name="footer" /></div>',
		},
		UiModalFooter: { template: '<div><slot /></div>' },
		UiButton: { template: '<button><slot /></button>' },
		MediaPickerModal: {
			name: 'MediaPickerModal',
			props: ['open', 'accept'],
			emits: ['select', 'update:open'],
			template: '<i />',
		},
	},
};

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'], now: NOW });
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('useConvexQuery', (query: FunctionReference<'query'>, args: () => unknown) => {
		const source = getFunctionName(query).endsWith(':get') ? state : picture;
		const data = ref<unknown>();
		// The real query keeps its last value when its args become 'skip'.
		watchEffect(
			() => {
				if (toValue(args) !== 'skip') data.value = source.value;
			},
			{ flush: 'sync' }
		);
		return { data, isLoading: ref(false) };
	});
	vi.stubGlobal('useBackendOperation', () => ({
		isLoading: ref(false),
		run: async (args: Record<string, unknown>) => {
			saved.push(args);
			return { ok: true, result: campaignId };
		},
	}));
	state.value = { promotion: null, image: null, logoUrl: null };
	picture.value = undefined;
	saved.length = 0;
});

const mountCard = (startAt: number | null = null) =>
	mount(GmailPromotionCard, { props: { campaignId, startAt }, global });

describe('GmailPromotionCard', () => {
	it('is off without a promotion and sums up one that is set', async () => {
		const wrapper = mountCard();
		expect(wrapper.text()).toContain('Off.');
		expect(wrapper.find('button').attributes('aria-label')).toBe('Add a Gmail promotion');

		const promotion = { description: '20% off', discountCode: 'SAVE20', timeZone: 'UTC' };
		state.value = { promotion, image: null, logoUrl: null };
		await wrapper.vm.$nextTick();
		expect(wrapper.text()).toContain('20% off · Code SAVE20');
		expectFullyLocalized(wrapper);
	});

	it('warns when the offer ends before the campaign goes out', async () => {
		state.value = {
			promotion: { description: '20% off', endsAt: NOW.getTime() + HOUR, timeZone: 'UTC' },
			image: null,
			logoUrl: null,
		};
		const warning = 'The offer ends before the campaign goes out';
		expect(mountCard().text()).not.toContain(warning);
		expect(mountCard(NOW.getTime() + 2 * HOUR).text()).toContain(warning);
	});

	it('warns when the picture is gone or no longer fits', () => {
		const promotion = { image: { mediaAssetId, link: 'https://example.com' }, timeZone: 'UTC' };
		for (const [image, isWarned] of [
			[null, true],
			[{ url: 'https://example.com/a.png', problem: 'ratio' }, true],
			[{ url: 'https://example.com/a.png', problem: null }, false],
		] as const) {
			state.value = { promotion, image, logoUrl: null };
			expect(mountCard().text().includes('Choose another one')).toBe(isWarned);
		}
	});
});

describe('GmailPromotionDialog', () => {
	const mountDialog = (promotion: Record<string, unknown> | null = null) =>
		mount(GmailPromotionDialog, {
			props: {
				campaignId,
				startAt: null,
				open: true,
				logoUrl: null,
				promotion: promotion as never,
			},
			global,
		});
	const fill = async (wrapper: ReturnType<typeof mountDialog>, label: string, value: string) => {
		const field = wrapper.findAll('label').find((l) => l.text().startsWith(label));
		await field!.find('input').setValue(value);
	};
	const submit = async (wrapper: ReturnType<typeof mountDialog>) => {
		await wrapper.find('form').trigger('submit');
		await flushPromises();
	};
	const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

	it('saves the trimmed offer with the zone its dates were entered in', async () => {
		const wrapper = mountDialog();
		await fill(wrapper, 'Discount', ' 20% off ');
		await fill(wrapper, 'Discount code', 'save20');
		await fill(wrapper, 'Offer ends', '2027-04-01T18:00');
		await submit(wrapper);
		expect(saved).toEqual([
			{
				campaignId,
				promotion: {
					description: '20% off',
					discountCode: 'SAVE20',
					startsAt: undefined,
					endsAt: new Date('2027-04-01T18:00').getTime(),
					timeZone,
				},
			},
		]);
		expect(wrapper.emitted('update:open')).toEqual([[false]]);
	});

	it.each([
		['Discount', 'Sale for {{firstName}}', 'cannot contain variables'],
		['Discount code', 'A-1', 'Use 4 to 20 letters'],
	])('names what is wrong with %s and saves nothing', async (label, value, message) => {
		const wrapper = mountDialog();
		await fill(wrapper, label, value);
		expect(wrapper.text()).not.toContain(message);
		await submit(wrapper);
		expect(wrapper.text()).toContain(message);
		expect(saved).toEqual([]);
	});

	it('asks for an offer when every field is empty', async () => {
		const wrapper = mountDialog();
		await submit(wrapper);
		expect(wrapper.find('[role=alert]').text()).toBe('Add a discount, a code or an image.');
		expect(saved).toEqual([]);
	});

	it('takes a picture with its link, and not one that Gmail would cut off', async () => {
		picture.value = { url: 'https://example.com/a.png', problem: 'ratio' };
		const wrapper = mountDialog();
		wrapper.findComponent({ name: 'MediaPickerModal' }).vm.$emit('select', { mediaAssetId });
		await wrapper.vm.$nextTick();
		await fill(wrapper, 'Page the image opens', 'https://example.com/sale');
		await submit(wrapper);
		expect(wrapper.text()).toContain('Gmail would cut this image off');
		expect(saved).toEqual([]);

		picture.value = { url: 'https://example.com/a.png', problem: null };
		await submit(wrapper);
		expect(saved[0]).toMatchObject({
			promotion: { image: { mediaAssetId, link: 'https://example.com/sale' } },
		});
	});

	it('shows a sample discount in the example only while the offer is empty', async () => {
		const wrapper = mountDialog();
		const example = wrapper.find('figure');
		expect(example.text()).toContain('20% off');
		await fill(wrapper, 'Discount code', 'save20');
		expect(example.text()).toContain('Code SAVE20');
		expect(example.text()).not.toContain('20% off');
	});

	it('drops a removed picture from the example', async () => {
		picture.value = { url: 'https://example.com/a.png', problem: null };
		const wrapper = mountDialog({
			timeZone,
			image: { mediaAssetId, link: 'https://example.com/sale' },
		});
		expect(wrapper.find('figure img').exists()).toBe(true);
		await wrapper
			.findAll('button')
			.find((b) => b.text() === 'Remove image')!
			.trigger('click');
		expect(wrapper.find('figure img').exists()).toBe(false);
	});

	it('removes a stored promotion', async () => {
		const wrapper = mountDialog({ description: '20% off', timeZone });
		expect(wrapper.find('input').element.value).toBe('20% off');
		await wrapper
			.findAll('button')
			.find((b) => b.text() === 'Remove promotion')!
			.trigger('click');
		await flushPromises();
		expect(saved).toEqual([{ campaignId, promotion: null }]);
	});
});
