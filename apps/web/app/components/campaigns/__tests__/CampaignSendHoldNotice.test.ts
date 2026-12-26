/**
 * The notice a campaign shows while a suspension holds its mail, and after the
 * hold ended the send. It renders nothing for a campaign sending normally, says
 * the mail waits rather than fails, and sends an admin to the delivery hub where
 * the account status lives while a member is told to ask one. A campaign that
 * paused itself shows its numbers, one a person paused shows who and when, and
 * both say how many got the mail and how many wait, and are resumed from here.
 * Cancelling the rest starts here too, and then the notice keeps the result.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, RouterLinkStub } from '@vue/test-utils';
import { ref } from 'vue';

import CampaignSendHoldNotice from '../CampaignSendHoldNotice.vue';
import de from '~~/i18n/locales/de.json';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { formatDateTime } from '~/utils/formatters';

let isAdmin = true;
let canSendCampaigns = true;

beforeEach(() => {
	isAdmin = true;
	canSendCampaigns = true;
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('usePermissions', () => ({
		isAdmin: ref(isAdmin),
		canSendCampaigns: ref(canSendCampaigns),
	}));
	vi.stubGlobal('formatDateTime', formatDateTime);
});

type Hold =
	| { kind: 'held'; status: 'suspended' | 'banned'; since?: number; holdDays: number }
	| {
			kind: 'paused';
			reason: 'complaints' | 'address_refusals' | 'manual';
			pausedAt: number;
			sent: number;
			count: number;
			holdDays: number;
			pausedByName?: string | null;
			unreached?: { count: number; isComplete: boolean };
	  }
	| { kind: 'stopped'; cause: 'suspended' | 'paused' | 'audience'; at: number; holdDays: number }
	| {
			kind: 'waiting';
			provider: string;
			reason: 'quota' | 'rate' | 'unavailable';
			since: number;
			expiresAt: number;
	  }
	| { kind: 'warming'; reason: 'pace' | 'day_used' }
	| {
			kind: 'cancelled';
			cancelledAt: number;
			cancelledByName?: string | null;
			sent?: number;
			audienceSize?: number;
			atMailServer?: number;
			isAtMailServerFloor?: boolean;
			notSent: { count: number; isComplete: boolean };
	  };

const MAIL = {
	sent: 1600,
	atMailServer: 0,
	isAtMailServerFloor: false,
	queued: 40,
	isQueuedFloor: false,
};

function render(
	hold: Hold | null | undefined,
	unsentMail?: typeof MAIL,
	locale: 'en' | 'de' = 'en'
) {
	const i18n = createTestI18n();
	if (locale === 'de') {
		i18n.global.setLocaleMessage('de', de);
		i18n.global.locale.value = 'de';
	}
	return mount(CampaignSendHoldNotice, {
		props: { hold, unsentMail },
		global: {
			plugins: [i18n],
			stubs: {
				NuxtLink: RouterLinkStub,
				UiButton: { template: '<button><slot /></button>' },
			},
		},
	});
}

const SINCE = Date.UTC(2026, 10, 12, 9, 0);

describe('CampaignSendHoldNotice', () => {
	it('renders nothing for a campaign that is not held', () => {
		expect(render(null).text()).toBe('');
		expect(render(undefined).text()).toBe('');
	});

	it.each([
		['pace' as const, 'en' as const, 'spreads it over the day'],
		['pace' as const, 'de' as const, 'verteilt sie über den Tag'],
		['day_used' as const, 'en' as const, 'from midnight UTC'],
		['day_used' as const, 'de' as const, 'ab Mitternacht UTC'],
	])('says why mail waits at a server that is warming up (%s, %s)', (reason, locale, text) => {
		const notice = render({ kind: 'warming', reason }, undefined, locale);
		expect(notice.text()).toContain(text);
		expect(notice.find('button').exists()).toBe(false);
	});

	it.each([
		['quota', 'en', 'the sending quota at Amazon SES is used up', 'Waiting since'],
		['rate', 'en', 'Amazon SES takes it more slowly', 'Waiting since'],
		['unavailable', 'en', 'Amazon SES is not taking mail right now', 'Waiting since'],
		['quota', 'de', 'Das Sendekontingent bei Amazon SES ist aufgebraucht', 'Warten seit'],
	] as const)('says what mail waits for at the relay (%s, %s)', (reason, locale, title, since) => {
		const hold = { kind: 'waiting', provider: 'Amazon SES', reason, since: SINCE } as const;
		const wrapper = render({ ...hold, expiresAt: Date.now() + 60_000 }, undefined, locale);
		expect(wrapper.text()).toContain(title);
		expect(wrapper.text()).toContain(since);
		// Nobody has to act: the mail goes out by itself.
		expect(wrapper.find('button').exists()).toBe(false);
		expect(wrapper.find('a').exists()).toBe(false);

		expect(render({ ...hold, expiresAt: Date.now() - 1 }, undefined, locale).text()).toBe('');
	});

	it('says a suspended campaign is on hold and resumes once sending is restored', () => {
		const wrapper = render({ kind: 'held', status: 'suspended', since: SINCE, holdDays: 4 });
		const text = wrapper.text();
		expect(text).toContain('Sending on hold');
		expect(text).toContain('go out once sending is restored');
		expect(text).toContain('after 4 days is not sent');
		expect(text).toContain(`On hold since ${formatDateTime(SINCE)}`);
		expect(wrapper.attributes('role')).toBe('status');
	});

	it('names a disabled workspace differently from a suspended one', () => {
		expect(render({ kind: 'held', status: 'banned', holdDays: 4 }).text()).toContain(
			'Sending is disabled for this workspace'
		);
	});

	it('leaves out the since line when only already-enqueued mail is waiting', () => {
		expect(render({ kind: 'held', status: 'suspended', holdDays: 4 }).text()).not.toContain(
			'On hold since'
		);
	});

	it('says the rest was not mailed once the hold ended the send', () => {
		const text = render({ kind: 'stopped', cause: 'suspended', at: SINCE, holdDays: 4 }).text();
		expect(text).toContain('Sending stopped');
		expect(text).toContain('were not mailed');
	});

	it('links an admin to the delivery hub and tells a member to ask an admin', () => {
		const admin = render({ kind: 'held', status: 'suspended', holdDays: 4 });
		expect(admin.findComponent(RouterLinkStub).props('to')).toBe('/dashboard/admin/delivery');

		isAdmin = false;
		const member = render({ kind: 'held', status: 'suspended', holdDays: 4 });
		expect(member.findComponent(RouterLinkStub).exists()).toBe(false);
		expect(member.text()).toContain('Ask an admin of this workspace');
	});

	const paused: Hold = {
		kind: 'paused',
		reason: 'complaints',
		pausedAt: SINCE,
		sent: 1600,
		count: 8,
		holdDays: 4,
	};

	it('says why a campaign paused itself, with the numbers, and resumes it', async () => {
		const wrapper = render(paused);
		const text = wrapper.text();
		expect(text).toContain('after 8 spam complaints on 1,600 messages (0.50%)');
		expect(text).toContain('Messages the mail server has already taken still go out');
		expect(text).toContain(`Paused since ${formatDateTime(SINCE)}`);
		expect(wrapper.findComponent(RouterLinkStub).exists()).toBe(false);

		await wrapper.get('[data-testid="campaign-resume"]').trigger('click');
		expect(wrapper.emitted('resume')).toEqual([[SINCE]]);

		expect(render({ ...paused, reason: 'address_refusals', count: 160 }).text()).toContain(
			'160 of 1,600 messages (10.00%) were refused'
		);
	});

	it('says who paused a campaign and when, and nothing about its numbers', () => {
		const manual: Hold = { ...paused, reason: 'manual', count: 0, pausedByName: 'Ada Lovelace' };
		const text = render(manual).text();
		expect(text).toContain('Sending paused');
		expect(text).toContain(`Paused by Ada Lovelace on ${formatDateTime(SINCE)}`);
		expect(text).not.toContain('paused itself');
		expect(text).not.toContain('complaints');
		expect(render({ ...manual, pausedByName: null }).text()).toContain(
			`Paused since ${formatDateTime(SINCE)}`
		);
	});

	it('counts who got the mail, who waits, and what is already at the mail server', () => {
		const counts = (
			unreached: { count: number; isComplete: boolean } | undefined,
			mail: Partial<typeof MAIL> = {},
			locale: 'en' | 'de' = 'en'
		) =>
			render({ ...paused, unreached }, { ...MAIL, ...mail }, locale)
				.get('[data-testid="campaign-pause-counts"]')
				.text();
		const all = { count: 2960, isComplete: true };

		expect(counts(all)).toBe('1,600 sent, 3,000 waiting.');
		expect(counts(all, { atMailServer: 1 })).toBe(
			'1,600 sent, 3,000 waiting. 1 more is already at the mail server.'
		);
		expect(counts(all, { atMailServer: 2 }, 'de')).toContain(
			'2 weitere liegen schon beim Mailserver.'
		);
		// A count that is still running, or was cut off, is a lower bound.
		expect(counts({ count: 60, isComplete: false })).toBe('1,600 sent, at least 100 waiting.');
		expect(counts(all, { isQueuedFloor: true })).toContain('at least 3,000 waiting');
		expect(counts(undefined, { queued: 0 })).toBe('1,600 sent. Counting how many are waiting.');
		expect(render(paused).find('[data-testid="campaign-pause-counts"]').exists()).toBe(false);
	});

	it('hands the number of waiting people to the cancel, once there is one', async () => {
		const cancelButton = (unreached: { count: number; isComplete: boolean }, queued: number) => {
			const wrapper = render({ ...paused, unreached }, { ...MAIL, queued });
			return { wrapper, button: wrapper.get('[data-testid="campaign-cancel-rest"]') };
		};
		// Nobody counted yet, or nobody left.
		for (const isComplete of [false, true]) {
			const { button } = cancelButton({ count: 0, isComplete }, 0);
			expect(button.attributes()).toHaveProperty('disabled');
		}

		const counted = cancelButton({ count: 2960, isComplete: true }, 40);
		await counted.button.trigger('click');
		expect(counted.wrapper.emitted('cancelRest')).toEqual([[{ count: 3000, isFloor: false }]]);

		const counting = cancelButton({ count: 60, isComplete: false }, 40);
		await counting.button.trigger('click');
		expect(counting.wrapper.emitted('cancelRest')).toEqual([[{ count: 100, isFloor: true }]]);
	});

	it('says for good how many of a cancelled campaign got the mail, and who cancelled it', () => {
		const cancelled: Hold = {
			kind: 'cancelled',
			cancelledAt: SINCE,
			cancelledByName: 'Ada Lovelace',
			sent: 1600,
			audienceSize: 4600,
			notSent: { count: 3000, isComplete: true },
		};
		const wrapper = render(cancelled);
		expect(wrapper.text()).toContain('Sent to 1,600 of 4,600 people. 3,000 people did not get it.');
		expect(wrapper.text()).toContain(`Cancelled by Ada Lovelace on ${formatDateTime(SINCE)}`);
		expect(wrapper.find('button').exists()).toBe(false);

		// No total while the people are still being counted: it would be too small.
		const counting = render({ ...cancelled, notSent: { count: 40, isComplete: false } });
		expect(counting.text()).toContain('Sent to 1,600 people. At least 40 did not get it.');
		expect(counting.text()).not.toContain('4,600');
		expect(render({ ...cancelled, notSent: { count: 0, isComplete: false } }).text()).toContain(
			'Sent to 1,600 people. Counting how many did not get it.'
		);
		// The mail server has more than is read, so there is no total either.
		const inTransit = render({
			...cancelled,
			audienceSize: undefined,
			atMailServer: 2000,
			isAtMailServerFloor: true,
		});
		expect(inTransit.text()).toContain(
			'Sent to 1,600 people. 3,000 people did not get it. At least 2,000 more are already at the mail server and still go out.'
		);
	});

	it('offers no resume and no cancel to someone who may not send campaigns', () => {
		canSendCampaigns = false;
		const wrapper = render(paused);
		expect(wrapper.find('[data-testid="campaign-resume"]').exists()).toBe(false);
		expect(wrapper.find('[data-testid="campaign-cancel-rest"]').exists()).toBe(false);
		expect(wrapper.text()).toContain('Someone who can send campaigns can resume it');
	});

	it('names the pause, not a suspension, once nobody resumed it in time', () => {
		const wrapper = render({ kind: 'stopped', cause: 'paused', at: SINCE, holdDays: 4 });
		expect(wrapper.text()).toContain('the campaign stayed paused for 4 days');
		expect(wrapper.findComponent(RouterLinkStub).exists()).toBe(false);
	});

	it('names the lost topic or segment, not a suspension, when nobody could say who was left', () => {
		const wrapper = render({ kind: 'stopped', cause: 'audience', at: SINCE, holdDays: 4 });
		expect(wrapper.text()).toContain('the topic or segment this campaign is sent to was deleted');
		expect(wrapper.findComponent(RouterLinkStub).exists()).toBe(false);
	});
});
