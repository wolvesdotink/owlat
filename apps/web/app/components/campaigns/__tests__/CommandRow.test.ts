/**
 * A campaign list row's meta line for a scheduled campaign the start gate is
 * holding past its start time: it says the start is waiting, why, and when the
 * wait gives up, in a status region so the change is announced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import { ClockIcon } from '@coolicons/vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { formatCompactRelativeTime, formatDate, formatDateTime } from '~/utils/formatters';
import type { DecoratedRow } from '~/utils/campaignCommandRow';
import CommandRow from '../CommandRow.vue';

import en from '~~/i18n/locales/en.json';

const SCHEDULED_AT = Date.UTC(2026, 10, 2, 9, 0);
const isAdmin = ref(true);
const canSendCampaigns = ref(true);
const NOW = SCHEDULED_AT + 60 * 60 * 1000;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
	Object.assign(globalThis, {
		...i18nStubs,
		formatDate,
		formatDateTime,
		formatCompactRelativeTime,
		usePermissions: () => ({ isAdmin, canSendCampaigns }),
	});
	isAdmin.value = true;
	canSendCampaigns.value = true;
});

afterEach(() => {
	vi.useRealTimers();
});

function row(campaign: Partial<DecoratedRow['campaign']>): DecoratedRow {
	return {
		campaign: {
			_id: 'cmp_1',
			name: 'Weekly digest',
			subject: 'This week',
			status: 'scheduled',
			scheduledAt: SCHEDULED_AT,
			updatedAt: SCHEDULED_AT,
			...campaign,
		} as DecoratedRow['campaign'],
		needsAttention: false,
		reason: null,
		reasonChip: null,
		statusBadge: { color: '', icon: ClockIcon, label: 'Scheduled' },
		actionLabel: null,
		openRate: null,
		clickRate: null,
		variantA: null,
		variantB: null,
		spark: [],
		sendPlan: null,
	};
}

function mountRow(value: DecoratedRow) {
	return mount(CommandRow, {
		props: { row: value },
		global: {
			plugins: [createTestI18n()],
			stubs: {
				UiContextMenu: {
					name: 'UiContextMenu',
					props: ['items'],
					template: '<div><slot :onContextmenu="() => {}" :onKeydown="() => {}" /></div>',
				},
				UiTooltip: { template: '<div><slot /></div>' },
				UiButton: {
					props: ['to'],
					emits: ['click'],
					template: '<button :data-to="to" @click="$emit(\'click\')"><slot /></button>',
				},
				UiDropdownMenu: { template: '<div><slot /></div>' },
				UiDropdownMenuItem: {
					emits: ['click'],
					template: '<button @click="$emit(\'click\')"><slot /></button>',
				},
				UiDropdownDivider: true,
				UiSparkline: true,
			},
		},
	});
}

describe('campaign row meta line', () => {
	it('says a held start is waiting, why, and when it gives up, as a status', () => {
		const wrapper = mountRow(
			row({
				startHold: {
					reason: 'mail_server_not_ready',
					scheduledAt: SCHEDULED_AT,
					givesUpAt: SCHEDULED_AT + 6 * 60 * 60 * 1000,
				},
			})
		);
		const meta = wrapper.find('[data-testid="campaign-row-meta"]');
		expect(meta.attributes('role')).toBe('status');
		expect(meta.text()).toBe(
			"Waiting to start: the mail server can't deliver · gives up in 5 hours"
		);
	});

	it('keeps the scheduled time for a start that is not held', () => {
		const meta = mountRow(row({})).find('[data-testid="campaign-row-meta"]');
		expect(meta.text()).toBe(`Scheduled for ${formatDateTime(SCHEDULED_AT)}`);
	});
});

describe('a campaign that paused itself', () => {
	it('says so with the numbers instead of a spinning Sending badge', () => {
		const wrapper = mountRow({
			...row({
				status: 'sending',
				sendPause: { reason: 'complaints', pausedAt: SCHEDULED_AT, sent: 1600, count: 8 },
			}),
			needsAttention: true,
			reason: 'send_paused',
			reasonChip: { label: 'shared.campaignAttention.send_paused.chip', dot: 'bg-warning' },
			actionLabel: 'shared.campaignAttention.send_paused.action',
		});
		expect(wrapper.text()).toContain('Paused');
		expect(wrapper.find('[data-testid="campaign-row-meta"]').text()).toBe(
			'8 spam complaints on 1,600 messages'
		);
		expect(wrapper.find('.animate-spin').exists()).toBe(false);
	});
});

describe('pausing and resuming from the list', () => {
	const pausedFor = (reason: 'manual' | 'complaints') => ({
		reason,
		pausedAt: SCHEDULED_AT,
		sent: 1600,
		count: reason === 'manual' ? 0 : 8,
	});
	const mountSending = (sendPause?: ReturnType<typeof pausedFor>) =>
		mountRow({
			...row({ status: 'sending', scheduledAt: undefined, sendPause }),
			reason: sendPause ? 'send_paused' : null,
		});
	const menuIds = (wrapper: ReturnType<typeof mountRow>) =>
		(
			wrapper.getComponent({ name: 'UiContextMenu' }).props('items') as {
				id: string;
				run: () => void;
			}[]
		).map((item) => item.id);

	it('offers Pause in both menus of a sending campaign', async () => {
		const wrapper = mountSending();
		expect(menuIds(wrapper)).toEqual(['open', 'pause', 'duplicate']);
		await wrapper.get('[data-testid="campaign-row-pause"]').trigger('click');
		expect(wrapper.emitted('pause')).toHaveLength(1);
	});

	it('offers Resume once a person paused it, and says since when', async () => {
		const wrapper = mountSending(pausedFor('manual'));
		expect(menuIds(wrapper)).toEqual(['open', 'resume', 'duplicate']);
		expect(wrapper.get('[data-testid="campaign-row-meta"]').text()).toBe(
			`Since ${formatDateTime(SCHEDULED_AT)}`
		);
		await wrapper.get('[data-testid="campaign-row-resume"]').trigger('click');
		expect(wrapper.emitted('resume')).toEqual([[SCHEDULED_AT]]);
	});

	it('says that the rest was cancelled, and offers no control over the send', () => {
		const sendCancel = { cancelledAt: SCHEDULED_AT, cancelledBy: 'user_1' };
		const wrapper = mountRow(
			row({ status: 'sending', scheduledAt: undefined, sendPause: pausedFor('manual'), sendCancel })
		);
		expect(menuIds(wrapper)).toEqual(['open', 'duplicate']);
		expect(wrapper.find('.animate-spin').exists()).toBe(false);
		expect(wrapper.get('[data-testid="campaign-row-meta"]').text()).toBe(
			`On ${formatDateTime(SCHEDULED_AT)}`
		);
	});

	it('leaves the resume of a campaign that paused itself to its report', () => {
		expect(menuIds(mountSending(pausedFor('complaints')))).toEqual(['open', 'duplicate']);
	});

	it('offers neither to someone who may not send, nor for a campaign that is not sending', () => {
		expect(menuIds(mountRow(row({})))).not.toContain('pause');
		canSendCampaigns.value = false;
		expect(menuIds(mountSending())).toEqual(['open', 'duplicate']);
		expect(menuIds(mountSending(pausedFor('manual')))).toEqual(['open', 'duplicate']);
	});
});

/**
 * A draft the start gate returned because its scheduled start was refused: the
 * row says why, with the stored reason, and an admin gets the same fix link the
 * editor's in-place note offers. A member, who cannot open that admin page,
 * gets the Review action instead.
 */
describe('a send that runs over several days', () => {
	const sending = (plan: Partial<NonNullable<DecoratedRow['sendPlan']>> | null): string =>
		mountRow({
			...row({ status: 'sending', scheduledAt: undefined }),
			sendPlan: plan && {
				day: 2,
				totalDays: 6,
				isTotalLowerBound: false,
				isTruncated: false,
				...plan,
			},
		}).text();

	it('says which day it is on and how long it will take', () => {
		expect(sending({})).toContain('Day 2 of about 6');
	});

	it('quotes a partly counted or cut-off plan as the bound it is', () => {
		expect(sending({ isTotalLowerBound: true })).toContain('Day 2 of at least 6');
		expect(sending({ isTruncated: true })).toContain('Day 2 of more than 6');
	});

	it('adds nothing to a send that finishes the same day', () => {
		expect(sending(null)).not.toContain('Day');
	});
});

describe('a refused scheduled start', () => {
	const refused = (): DecoratedRow => ({
		...row({
			status: 'draft',
			scheduledAt: undefined,
			startRefusal: {
				reason: 'mail_server_not_ready',
				messageKey: 'shared.campaignRefusal.mailServerUnreachable',
				message: 'The mail server is down.',
				scheduledAt: SCHEDULED_AT,
				refusedAt: SCHEDULED_AT,
			},
		}),
		needsAttention: true,
		reason: 'start_refused',
		reasonChip: { label: 'shared.campaignAttention.start_refused.chip', dot: 'bg-warning' },
		actionLabel: 'shared.campaignAttention.start_refused.action',
	});

	it('shows the stored reason and the fix link to an admin', () => {
		const wrapper = mountRow(refused());
		expect(wrapper.text()).toContain("Didn't start");
		expect(wrapper.find('[data-testid="campaign-row-meta"]').text()).toBe(
			en.shared.campaignRefusal.mailServerUnreachable
		);
		const fix = wrapper.find('[data-testid="campaign-row-refusal-fix"]');
		expect(fix.attributes('data-to')).toBe('/dashboard/admin/delivery');
		expect(fix.text()).toBe(en.shared.campaignRefusal.fix.deliveryHub);
	});

	it('gives a member the Review action instead of an admin link', async () => {
		isAdmin.value = false;
		const wrapper = mountRow(refused());
		expect(wrapper.find('[data-testid="campaign-row-refusal-fix"]').exists()).toBe(false);
		const review = wrapper.findAll('button').find((b) => b.text() === 'Review');
		expect(review).toBeDefined();
		await review!.trigger('click');
		expect(wrapper.emitted('runAction')).toHaveLength(1);
	});
});
