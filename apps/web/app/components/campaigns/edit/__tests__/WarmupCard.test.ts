/** What the warm-up card says about mailbox providers that take less mail. */
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';

import SendSplitBar from '../../SendSplitBar.vue';
import WarmupCard from '../WarmupCard.vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { useFormat } from '~/composables/useFormat';

Object.assign(globalThis, i18nStubs, {
	useFormat,
	usePermissions: () => ({ isAdmin: ref(true) }),
});

type Props = InstanceType<typeof WarmupCard>['$props'];

function mountCard(
	phase: string,
	slowProviders: NonNullable<Props['sendEstimate']>['slowProviders'],
	readiness: Props['readiness'] = { capped: true, today: 1_500, growsTo: null, growsAt: null }
) {
	return mount(WarmupCard, {
		props: {
			warming: { phase, ips: [{ currentDay: 8 }] },
			readiness,
			capacityPlan: null,
			capacityRefused: false,
			isAbTest: false,
			sendEstimate: { days: 1, isTruncated: false, slowProviders },
			audienceSize: 900,
		},
		global: {
			plugins: [createTestI18n()],
			components: {
				LazyCampaignsSendSplitBar: SendSplitBar,
				CampaignsCapacitySchedulePanel: { template: '<i />' },
				UiIconBox: { template: '<i />' },
				NuxtLink: { template: '<a><slot /></a>' },
			},
		},
	});
}

const slowNote = (...args: Parameters<typeof mountCard>) =>
	mountCard(...args).find('[data-testid="warmup-slow-providers"]');

describe('WarmupCard: slow mailbox providers', () => {
	it('names each one with the part of a day it takes, also when the audience fits in today', () => {
		const note = slowNote('ramp', [
			{ provider: 'gmail', percentOfDay: 50 },
			{ provider: 'microsoft', percentOfDay: 5 },
		]);
		expect(note.findAll('li').map((item) => item.text())).toEqual([
			'Gmail: about 50% of the usual daily amount',
			'Microsoft: about 5% of the usual daily amount',
		]);
		expect(note.text()).toContain('sending takes longer than estimated');
	});

	it('says nothing without one, or while the warm-up is halted', () => {
		expect(slowNote('ramp', []).exists()).toBe(false);
		expect(slowNote('plateau', [{ provider: 'gmail', percentOfDay: 5 }]).exists()).toBe(false);
	});
});

describe('WarmupCard: a fallback provider', () => {
	const split = { ownToday: 500, relayToday: 1_000 };
	const readiness = { capped: true as const, today: 1_500, growsTo: null, growsAt: null };

	it('shows how today divides between our server and the provider', () => {
		const wrapper = mountCard('ramp', [], {
			...readiness,
			split,
			fallback: { state: 'ready', label: 'Resend' },
		});
		const parts = wrapper.findAll('[data-testid="send-split-bar"] dl > div');
		expect(parts.map((part) => part.text().replace(/\s+/g, ' '))).toEqual([
			'Your mail server500',
			'Resend1,000',
		]);
	});

	it('shows no division without one', () => {
		expect(mountCard('ramp', [], readiness).find('[data-testid="send-split-bar"]').exists()).toBe(
			false
		);
	});
});
