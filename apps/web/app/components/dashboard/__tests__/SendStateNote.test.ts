/** Where one email is: every state a Send can carry has words, and they name the provider. */
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { createTestI18n, expectFullyLocalized, i18nStubs } from '~/__tests__/i18n';
import type { SendState } from '~/composables/useSendStateCopy';
import SendStateNote from '../SendStateNote.vue';
import SendStatusBadge from '../SendStatusBadge.vue';

Object.assign(globalThis, i18nStubs);

type WaitingReason = NonNullable<SendState['waiting']>['reason'];
type FallbackReason = NonNullable<SendState['fallbackReason']>;

/** A record, so that a reason the backend adds fails the typecheck until it has words. */
const WAITING: Record<WaitingReason, true> = {
	routing_policy: true,
	mta_unreachable: true,
	mta_busy: true,
	no_sending_ip: true,
	sending_suspended: true,
	campaign_paused: true,
	relay_throttled: true,
	relay_quota_used: true,
	relay_account_paused: true,
	relay_unavailable: true,
	relay_refused: true,
	routing: true,
	confirmation: true,
};
const FALLBACK: Record<FallbackReason, true> = {
	breaker_open: true,
	warmup_overflow: true,
	sending_limit: true,
	no_owned_ip: true,
	mta_unreachable: true,
	ip_quarantined: true,
	dnsbl_listed: true,
	persistent_defers: true,
};

const SINCE = Date.UTC(2026, 0, 5, 12);

function mountNote(overrides: Partial<SendState>) {
	const state: SendState = {
		stage: 'sent',
		providerType: null,
		fallbackReason: null,
		waiting: null,
		deadlineAt: null,
		...overrides,
	};
	return mount(SendStateNote, { props: { state }, global: { plugins: [createTestI18n()] } });
}

describe('SendStateNote', () => {
	it.each(Object.keys(WAITING) as WaitingReason[])('has words for waiting on %s', (reason) => {
		const wrapper = mountNote({
			stage: 'waiting',
			providerType: 'resend',
			waiting: { reason, since: SINCE, nextAttemptAt: SINCE + 60_000, providerType: null },
			deadlineAt: SINCE + 4 * 86_400_000,
		});
		expect(wrapper.text()).toContain('Next try');
		expect(wrapper.text()).toContain('Owlat tries until');
		expectFullyLocalized(wrapper);
	});

	it.each(Object.keys(FALLBACK) as FallbackReason[])(
		'says why the fallback sent it: %s',
		(fallbackReason) => {
			const wrapper = mountNote({ providerType: 'resend', fallbackReason });
			expect(wrapper.find('[data-testid="send-route"]').text()).toMatch(
				/^Provider: Resend, as the fallback, because \w/
			);
			expectFullyLocalized(wrapper);
		}
	);

	it.each(['preparing', 'at_own_server', 'awaiting_feedback'] as const)(
		'says what happens to a queued email: %s',
		(stage) => {
			const wrapper = mountNote({ stage });
			expect(wrapper.text()).not.toBe('');
			expectFullyLocalized(wrapper);
		}
	);

	it('says nothing for an email that has ended with no provider on record', () => {
		expect(mountNote({ stage: 'delivered' }).find('[data-testid="send-state"]').exists()).toBe(
			false
		);
	});
});

describe('SendStatusBadge', () => {
	const label = (props: InstanceType<typeof SendStatusBadge>['$props']) =>
		mount(SendStatusBadge, {
			props,
			global: {
				plugins: [createTestI18n()],
				stubs: { UiBadge: { template: '<span><slot /></span>' } },
			},
		}).text();

	it('tells an email that waits from one that is on its way', () => {
		expect(label({ status: 'queued', stage: 'waiting' })).toBe('Waiting');
		expect(label({ status: 'queued', stage: 'at_own_server' })).toBe('Being delivered');
		expect(label({ status: 'queued', stage: 'preparing' })).toBe('Queued');
		expect(label({ status: 'delivered', stage: 'delivered' })).toBe('Delivered');
	});

	it('shows a failed email as failed', () => {
		expect(label({ status: 'failed', stage: 'failed' })).toBe('Failed');
	});
});
