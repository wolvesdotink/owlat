/**
 * The sending limits of the delivery providers in use: what is in force and
 * where it comes from, and what an admin enters for an account Owlat can't read.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { useFormat } from '~/composables/useFormat';
import RelayLimitsCard from '../RelayLimitsCard.vue';

const relay = {
	providerType: 'ses',
	label: 'Amazon SES',
	isReadFromAccount: true,
	readAt: null as number | null,
	hasReadFailed: false,
	maxPerSecond: null as number | null,
	maxPer24Hours: null as number | null,
	sentLast24Hours: 0,
	entered: { maxPerSecond: null as number | null, maxPer24Hours: null as number | null },
};
const bounds = {
	maxPerSecond: { min: 1, max: 1_000 },
	maxPer24Hours: { min: 1, max: 100_000_000 },
};
const run = vi.fn();
let relays: (typeof relay)[];

beforeEach(() => {
	run.mockReset();
	run.mockResolvedValue({ ok: true, result: null });
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('useFormat', useFormat);
	vi.stubGlobal('useOrganizationQuery', () => ({
		data: ref({ relays, bounds, campaignShare: 0.9 }),
		error: ref(null),
		refetch: vi.fn(),
	}));
	vi.stubGlobal('useBackendOperation', () => ({ run, isLoading: ref(false) }));
});

const mountCard = () =>
	mount(RelayLimitsCard, {
		global: {
			plugins: [createTestI18n()],
			stubs: {
				UiCard: { template: '<section><slot name="header" /><slot /></section>' },
				UiIconBox: true,
				UiButton: { template: '<button><slot /></button>' },
				UiQueryBoundary: true,
			},
		},
	});
type Card = ReturnType<typeof mountCard>;
const text = (card: Card, id: string) => card.get(`[data-testid="relay-limits-${id}"]`).text();

describe('RelayLimitsCard', () => {
	it('shows the limits in force and what is used of them', () => {
		relays = [
			{
				...relay,
				readAt: Date.now(),
				maxPerSecond: 14,
				maxPer24Hours: 50_000,
				sentLast24Hours: 1_200,
			},
		];
		const card = mountCard();
		expect(card.text()).toContain('Campaigns use at most 90% of each limit');
		expect(text(card, 'rate')).toBe('Up to 14');
		expect(text(card, 'quota')).toBe('1,200 of 50,000 used');
		expect(text(card, 'source')).toContain('Read from your Amazon SES account');
		expect(text(card, 'source')).not.toContain('entered here');
	});

	it('says so when an entered limit is below what the account reports', () => {
		const lowered = { maxPerSecond: 5, entered: { maxPerSecond: 5, maxPer24Hours: null } };
		relays = [{ ...relay, readAt: Date.now(), ...lowered }];
		expect(text(mountCard(), 'source')).toContain('A lower limit entered here applies.');
	});

	it.each([
		{ name: 'not read yet', row: {}, note: 'when it next sends mail' },
		{ name: 'refused', row: { hasReadFailed: true }, note: 'ses:GetSendQuota' },
		{
			name: 'a provider without such an API',
			row: { isReadFromAccount: false },
			note: 'Enter what your plan allows',
		},
	])('says where the limits come from: $name', ({ row, note }) => {
		relays = [{ ...relay, ...row }];
		const card = mountCard();
		expect(text(card, 'rate')).toBe('No limit');
		expect(text(card, 'source')).toContain(note);
	});

	it('saves what an admin enters, and an emptied field as no limit', async () => {
		relays = [{ ...relay, entered: { maxPerSecond: 10, maxPer24Hours: 500 } }];
		const card = mountCard();
		await card.get('[data-testid="relay-limits-edit"]').trigger('click');
		await card.get('[data-testid="relay-limits-maxPerSecond"]').setValue('5');
		await card.get('[data-testid="relay-limits-maxPer24Hours"]').setValue('');
		await card.get('form').trigger('submit');
		await flushPromises();
		expect(run).toHaveBeenCalledWith({
			providerType: 'ses',
			maxPerSecond: 5,
			maxPer24Hours: null,
		});
		expect(card.find('form').exists()).toBe(false);
	});

	it('refuses a value outside the bounds', async () => {
		relays = [relay];
		const card = mountCard();
		await card.get('[data-testid="relay-limits-edit"]').trigger('click');
		await card.get('[data-testid="relay-limits-maxPerSecond"]').setValue('0');
		await card.get('form').trigger('submit');
		expect(card.get('[role="alert"]').text()).toContain('between 1 and 1,000');
		expect(run).not.toHaveBeenCalled();
	});

	it('is not shown without a relay', () => {
		relays = [];
		expect(mountCard().find('[data-testid="relay-limits-card"]').exists()).toBe(false);
	});
});
