/** What the warm-up card says about mailbox providers that take less mail. */
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';

import WarmupCard from '../WarmupCard.vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';

Object.assign(globalThis, i18nStubs, { usePermissions: () => ({ isAdmin: ref(true) }) });

type Props = InstanceType<typeof WarmupCard>['$props'];

function slowNote(
	phase: string,
	slowProviders: NonNullable<Props['sendEstimate']>['slowProviders']
) {
	return mount(WarmupCard, {
		props: {
			warming: { phase, ips: [{ currentDay: 8 }] },
			readiness: { capped: true, today: 1_500, growsTo: null, growsAt: null },
			capacityPlan: null,
			capacityRefused: false,
			isAbTest: false,
			sendEstimate: { days: 1, isTruncated: false, slowProviders },
			audienceSize: 900,
		},
		global: {
			plugins: [createTestI18n()],
			components: {
				CampaignsCapacitySchedulePanel: { template: '<i />' },
				UiIconBox: { template: '<i />' },
				NuxtLink: { template: '<a><slot /></a>' },
			},
		},
	}).find('[data-testid="warmup-slow-providers"]');
}

describe('WarmupCard: slow mailbox providers', () => {
	it('names each one with what it takes a day, also when the audience fits in today', () => {
		const note = slowNote('ramp', [
			{ provider: 'gmail', perDay: 1_250 },
			{ provider: 'microsoft', perDay: 1 },
		]);
		expect(note.findAll('li').map((item) => item.text())).toEqual([
			'Gmail: about 1,250 emails a day',
			'Microsoft: about 1 email a day',
		]);
		expect(note.text()).toContain('sending takes longer than estimated');
	});

	it('says nothing without one, or while the warm-up is halted', () => {
		expect(slowNote('ramp', []).exists()).toBe(false);
		expect(slowNote('plateau', [{ provider: 'gmail', perDay: 5 }]).exists()).toBe(false);
	});
});
