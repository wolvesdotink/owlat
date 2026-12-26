/**
 * The campaign report BEFORE there is anything to report.
 *
 * Pressing send now lands here immediately (UX plan T3): the send is held one
 * undo window out, so for its first minute the campaign is `scheduled`, then
 * `sending`, and every stat is zero. The page used to hard-code "Sent {date}"
 * and a green "Sent" badge, which greeted a send that had not happened yet with
 * "Sent never" and a success tick — the two claims a live report must not make.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { getFunctionName } from 'convex/server';
import type { FunctionReference } from 'convex/server';
import type { Id } from '@owlat/api/dataModel';

import CampaignReport from '../[id]/report.vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { installNuxtStubs, queryResult } from '~/__tests__/a11y';
import QueryBoundary from '~/components/ui/QueryBoundary.vue';
import { formatDateTime, formatCompactRelativeTime } from '~/utils/formatters';
import { useCopyToClipboard } from '~/composables/useCopyToClipboard';

const CAMPAIGN_ID = 'campaign_1' as Id<'campaigns'>;
const SENT_AT = new Date('2026-03-10T09:00:00').getTime();
const SCHEDULED_AT = new Date('2026-03-10T09:01:00').getTime();

/** Nothing has been dispatched yet: every counter is a zero. */
const ZERO_STATS = {
	total: 0,
	queued: 0,
	failed: 0,
	delivered: 0,
	uniqueOpens: 0,
	uniqueClicks: 0,
	bounced: 0,
};

const calls: [string, unknown][] = [];
const toasts: string[] = [];
let results: Record<string, unknown> = {};
const confirm = vi.fn();

function mountReport(
	campaign: Record<string, unknown>,
	data: {
		stats?: typeof ZERO_STATS;
		comparables?: unknown[];
		hold?: unknown;
		unsentMail?: unknown;
	} = {}
) {
	installNuxtStubs({
		...i18nStubs,
		formatDateTime,
		formatCompactRelativeTime,
		useCopyToClipboard,
		useRouteId: () => ref(CAMPAIGN_ID),
		// Keyed by function NAME: the generated `api` object is a proxy that hands
		// back a fresh reference on every property access, so identity comparison
		// against `api.x.y` silently matches nothing.
		useBackendOperation: (operation: FunctionReference<'mutation'>) => {
			const name = getFunctionName(operation);
			return {
				run: async (args: unknown) => {
					calls.push([name, args]);
					return { ok: true, result: results[name] ?? null };
				},
				isLoading: ref(false),
				error: ref(null),
			};
		},
		useConfirm: () => confirm,
		useToast: () => ({ showToast: (message: string) => toasts.push(message) }),
		useConvexQuery: (reference: FunctionReference<'query'>, args: () => unknown) => {
			const name = getFunctionName(reference);
			if (name === 'campaigns/campaigns:getWithRelations') return queryResult(campaign);
			if (name === 'delivery/sends:getStatsByCampaign')
				return queryResult(data.stats ?? ZERO_STATS);
			if (name === 'campaigns/sendHold:getCampaignSendHold') return queryResult(data.hold);
			if (name === 'campaigns/sendPause:getUnsentMail') {
				return queryResult(args() === 'skip' ? undefined : data.unsentMail);
			}
			if (name === 'campaigns/analytics:getComparableSentCampaigns') {
				return queryResult(data.comparables);
			}
			return queryResult(undefined);
		},
	});

	return mount(CampaignReport, {
		global: {
			plugins: [createTestI18n()],
			components: { UiQueryBoundary: QueryBoundary },
			stubs: {
				UiIconBox: true,
				UiStatTile: true,
				UiTrendChart: true,
				UiErrorAlert: true,
				UiSpinner: true,
				UiEmptyState: true,
				CampaignsUndoSendToast: true,
				LazyCampaignsSendSplitBar: true,
			},
		},
	});
}

beforeEach(() => {
	vi.useRealTimers();
	calls.length = 0;
	toasts.length = 0;
	results = {};
	confirm.mockReset().mockResolvedValue(true);
});

describe('campaign report while the send is still pending', () => {
	it('says the campaign is scheduled, and when, instead of claiming it was sent', () => {
		const wrapper = mountReport({
			_id: CAMPAIGN_ID,
			name: 'Weekly digest #34',
			status: 'scheduled',
			scheduledAt: SCHEDULED_AT,
			isABTest: false,
		});

		const text = wrapper.text();
		expect(text).toContain('Scheduled');
		expect(text).toContain(`Sends ${formatDateTime(SCHEDULED_AT)}`);
		expect(text).not.toContain('Sent ');
		// A recipient count of zero before the first message goes out is not
		// information, and "Never" is not a send date.
		expect(text).not.toContain('0 recipients');
		expect(text).not.toContain('Never');
	});

	it('explains the zeros rather than comparing them to a previous send', () => {
		const wrapper = mountReport({
			_id: CAMPAIGN_ID,
			name: 'Weekly digest #34',
			status: 'scheduled',
			scheduledAt: SCHEDULED_AT,
			isABTest: false,
		});

		expect(wrapper.text()).toContain('These fill in as the send goes out.');
		expect(wrapper.text()).not.toContain('No earlier campaign to compare with');
	});

	it('says a start held past its time is waiting, why, and until when', () => {
		vi.useFakeTimers();
		vi.setSystemTime(SCHEDULED_AT + 60 * 60 * 1000);
		const wrapper = mountReport({
			_id: CAMPAIGN_ID,
			name: 'Weekly digest #34',
			status: 'scheduled',
			scheduledAt: SCHEDULED_AT,
			startHold: {
				reason: 'delivery_on_hold',
				scheduledAt: SCHEDULED_AT,
				givesUpAt: SCHEDULED_AT + 6 * 60 * 60 * 1000,
			},
			isABTest: false,
		});

		const status = wrapper.find('[data-testid="start-waiting"]');
		expect(status.attributes('role')).toBe('status');
		expect(status.text()).toContain('sending safety circuit is open');
		expect(status.text()).toContain('in 5 hours');
		expect(wrapper.text()).toContain('Waiting to start');
	});

	it('reads as in-flight while sending', () => {
		const wrapper = mountReport({
			_id: CAMPAIGN_ID,
			name: 'Weekly digest #34',
			status: 'sending',
			sentAt: SENT_AT,
			isABTest: false,
		});

		const text = wrapper.text();
		expect(text).toContain('Sending');
		expect(text).toContain(`Sending since ${formatDateTime(SENT_AT)}`);
		// The send HAS started, so the dispatched count is real information again.
		expect(text).toContain('0 recipients');
	});

	it('reads as paused, not as sending, once the campaign paused itself', () => {
		const wrapper = mountReport(
			{
				_id: CAMPAIGN_ID,
				name: 'Weekly digest #34',
				status: 'sending',
				sentAt: SENT_AT,
				isABTest: false,
			},
			{
				hold: {
					kind: 'paused',
					reason: 'complaints',
					pausedAt: SENT_AT,
					sent: 1600,
					count: 8,
					holdDays: 4,
				},
			}
		);

		const text = wrapper.text();
		expect(text).toContain('Paused');
		expect(text).toContain(`Started ${formatDateTime(SENT_AT)}`);
		expect(text).not.toContain('Sending since');
		expect(text).toContain('8 spam complaints on 1,600 messages');
	});

	const SENDING = {
		_id: CAMPAIGN_ID,
		name: 'Weekly digest #34',
		status: 'sending',
		sentAt: SENT_AT,
		isABTest: false,
	};

	it('pauses a sending campaign from its header', async () => {
		results = { 'campaigns/sendPause:pause': { isPaused: true } };
		const wrapper = mountReport(SENDING);
		await wrapper.get('[data-testid="campaign-pause"]').trigger('click');
		await flushPromises();
		expect(calls).toEqual([['campaigns/sendPause:pause', { campaignId: CAMPAIGN_ID }]]);
		expect(toasts).toEqual(['Campaign paused']);
	});

	it('says so when the last mail left before the pause', async () => {
		results = { 'campaigns/sendPause:pause': { isPaused: false } };
		const wrapper = mountReport(SENDING);
		await wrapper.get('[data-testid="campaign-pause"]').trigger('click');
		await flushPromises();
		expect(toasts).toEqual(['Nothing is waiting to be sent, so there is nothing to pause']);
	});

	it('offers no pause once a hold has ended the send', () => {
		const stopped = { kind: 'stopped', at: SENT_AT, holdDays: 4 };
		const wrapper = mountReport(SENDING, { hold: { ...stopped, cause: 'suspended' } });
		expect(wrapper.find('[data-testid="campaign-pause"]').exists()).toBe(false);
	});

	it('shows a paused campaign with its counts and resumes it', async () => {
		const sendPause = { reason: 'manual', pausedAt: SENT_AT, sent: 6, count: 0 };
		results = { 'campaigns/sendPause:resume': { isResumed: true } };
		const wrapper = mountReport(
			{ ...SENDING, sendPause },
			{
				hold: {
					kind: 'paused',
					...sendPause,
					holdDays: 4,
					pausedByName: 'Ada Lovelace',
					unreached: { count: 10, isComplete: true },
				},
				unsentMail: {
					sent: 6,
					atMailServer: 0,
					isAtMailServerFloor: false,
					queued: 2,
					isQueuedFloor: false,
				},
			}
		);
		expect(wrapper.find('[data-testid="campaign-pause"]').exists()).toBe(false);
		expect(wrapper.text()).toContain('6 sent, 12 waiting.');
		await wrapper.get('[data-testid="campaign-resume"]').trigger('click');
		await flushPromises();
		expect(calls).toEqual([
			['campaigns/sendPause:resume', { campaignId: CAMPAIGN_ID, pausedAt: SENT_AT }],
		]);
		expect(toasts).toEqual(['Campaign resumed']);

		// It paused itself between the page and the click.
		results = { 'campaigns/sendPause:resume': { isResumed: false } };
		await wrapper.get('[data-testid="campaign-resume"]').trigger('click');
		await flushPromises();
		expect(toasts[1]).toContain('Not resumed');
	});

	it('names how many people miss the mail before it cancels the rest', async () => {
		const sendPause = { reason: 'manual', pausedAt: SENT_AT, sent: 6, count: 0 };
		const wrapper = mountReport(
			{ ...SENDING, sendPause },
			{
				hold: {
					kind: 'paused',
					...sendPause,
					holdDays: 4,
					unreached: { count: 10, isComplete: true },
				},
				unsentMail: {
					sent: 6,
					atMailServer: 0,
					isAtMailServerFloor: false,
					queued: 2,
					isQueuedFloor: false,
				},
			}
		);
		const cancelRest = async () => {
			await wrapper.get('[data-testid="campaign-cancel-rest"]').trigger('click');
			await flushPromises();
		};

		confirm.mockResolvedValueOnce(false);
		await cancelRest();
		expect(confirm.mock.calls[0]?.[0].body).toContain('12 people who are waiting');
		expect(calls).toEqual([]);

		results = { 'campaigns/sendCancel:cancelRest': { isCancelled: true } };
		await cancelRest();
		expect(calls).toEqual([['campaigns/sendCancel:cancelRest', { campaignId: CAMPAIGN_ID }]]);

		// Someone resumed it between the page and the click.
		results = { 'campaigns/sendCancel:cancelRest': { isCancelled: false } };
		await cancelRest();
		expect(toasts).toEqual([
			'The rest of the campaign is cancelled',
			'Not cancelled: the campaign was resumed, or nobody is waiting any more',
		]);
	});

	it.each(['sending', 'sent'])('does not call a cancelled rest %s', (status) => {
		const sendCancel = { cancelledAt: SENT_AT, cancelledBy: 'user_1' };
		const wrapper = mountReport({ ...SENDING, status, sendCancel });
		expect(wrapper.text()).toContain('Rest cancelled');
		expect(wrapper.text()).not.toContain('Sending since');
		expect(wrapper.find('[data-testid="campaign-pause"]').exists()).toBe(false);
	});

	it('keeps the finished report exactly as it was', () => {
		const wrapper = mountReport({
			_id: CAMPAIGN_ID,
			name: 'Weekly digest #34',
			status: 'sent',
			sentAt: SENT_AT,
			isABTest: false,
		});

		const text = wrapper.text();
		expect(text).toContain('Sent');
		expect(text).toContain(`Sent ${formatDateTime(SENT_AT)}`);
		expect(text).toContain('0 recipients');
		expect(text).not.toContain('These fill in as the send goes out.');
	});

	it('does not call a cancelled campaign sent', () => {
		const wrapper = mountReport({
			_id: CAMPAIGN_ID,
			name: 'Weekly digest #34',
			status: 'cancelled',
			isABTest: false,
		});

		const text = wrapper.text();
		expect(text).toContain('Cancelled');
		expect(text).toContain('Cancelled before it went out');
	});
});

describe('finished campaign report (#784)', () => {
	const stats = {
		total: 12480,
		queued: 0,
		failed: 0,
		delivered: 12381,
		uniqueOpens: 4755,
		uniqueClicks: 770,
		bounced: 99,
	};
	const comparables = [
		{
			id: 'previous',
			name: 'Partner spotlight',
			sentAt: SENT_AT - 7 * 24 * 60 * 60 * 1000,
			isABTest: false,
			sent: 10000,
			delivered: 10000,
			opened: 3350,
			clicked: 340,
			bounced: 0,
		},
	];

	function mountSent() {
		return mountReport(
			{
				_id: CAMPAIGN_ID,
				name: 'September newsletter',
				status: 'sent',
				sentAt: SENT_AT,
				isABTest: false,
				statsUnsubscribed: 26,
			},
			{ stats, comparables }
		);
	}

	it('labels funnel rates by their base, never "of previous"', () => {
		const text = mountSent().text();
		expect(text).toContain('38.4% of delivered');
		expect(text).toContain('16.2% of opened');
		expect(text).not.toContain('of previous');
	});

	it('compares with the previous campaign in one row, rates only', () => {
		const wrapper = mountSent();
		const row = wrapper.find('[data-testid="campaign-report-comparison"]');
		expect(row.text()).toContain('Compared with Partner spotlight:');
		expect(row.text()).toContain('+4.9 pts');
		expect(row.text()).toContain('+2.8 pts');
		// The four count tiles and the two rate cards are gone.
		expect(wrapper.findAll('ui-stat-tile-stub')).toHaveLength(0);
		expect(wrapper.text()).not.toContain('delivered opened');
		expect(wrapper.text().match(/pts/g)).toHaveLength(2);
	});
});
