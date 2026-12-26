/**
 * The delivery hub's transport card in the desktop app. Its "Set up sending" /
 * "Change transport" button leads to the transport editor, whose test and
 * apply steps post to server routes the desktop build does not have. On
 * desktop the card says the transport is set up on the instance and offers its
 * transport page in the system browser; the read-only state stays.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import TransportCard from '../TransportCard.vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { DESKTOP_SITE_URL, onDesktop } from '~/__tests__/desktopRuntimeFixture';
import en from '~~/i18n/locales/en.json';
import { formatDateTime } from '~/utils/formatters';

const openExternal = vi.hoisted(() => vi.fn(async (_url: string) => undefined));
vi.mock('@owlat/desktop/src/shell', () => ({ openExternal }));

const SUMMARY = {
	provider: null,
	isKnownProvider: false,
	canSend: false,
	advancedRoutingActive: false,
	health: null,
	infrastructure: null,
};

let summary: Record<string, unknown>;

beforeEach(() => {
	summary = SUMMARY;
	openExternal.mockClear();
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('formatCompactRelativeTime', () => '');
	vi.stubGlobal('useOrganizationQuery', () => ({
		data: ref(summary),
		isLoading: ref(false),
		error: ref(null),
		refetch: vi.fn(),
	}));
});

function mountCard() {
	return mount(TransportCard, {
		global: {
			plugins: [createTestI18n()],
			stubs: {
				UiCard: { template: '<section><slot /></section>' },
				UiIconBox: true,
				NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
			},
		},
	});
}

describe('the hub transport card', () => {
	it('stays away until a transport is set up: the readiness panel asks for one', () => {
		expect(mountCard().text()).toBe('');
		// Advanced routing can send without the main transport, so it is worth showing.
		summary = { ...SUMMARY, advancedRoutingActive: true };
		expect(mountCard().text()).toContain(en.components.delivery.transportCard.setUpSending);
	});

	it('links the transport editor in the browser build', () => {
		summary = { ...SUMMARY, provider: 'ses', isKnownProvider: true, canSend: true };
		const wrapper = mountCard();
		expect(wrapper.text()).toContain(en.components.delivery.transportCard.changeTransport);
		expect(wrapper.find('[data-testid="instance-transport-notice"]').exists()).toBe(false);
	});

	it('says what a full mail server queue does and what helps, with the page for it', () => {
		summary = { ...SUMMARY, provider: 'mta', canSend: true };
		expect(mountCard().find('[data-testid="full-queue"]').exists()).toBe(false);

		const fullQueue = { refuses: 'bulk', waiting: 8_412, bulkWaiting: 8_300, limit: 8_000 };
		summary = { ...summary, fullQueue };
		const notice = mountCard().find('[data-testid="full-queue"]');
		expect(notice.text()).toContain('8,412');
		expect(notice.text()).toContain('8,000');
		expect(notice.find('a').attributes('href')).toBe('/dashboard/admin/delivery/deliverability');
		const { allRefused } = en.components.delivery.transportCard.fullQueue;
		expect(notice.text()).not.toContain(allRefused);

		summary = { ...summary, fullQueue: { ...fullQueue, refuses: 'all' } };
		expect(mountCard().find('[data-testid="full-queue"]').text()).toContain(allRefused);
	});

	it('names the relay mail waits for, why and since when, while the wait lasts', () => {
		const since = Date.now() - 3_600_000;
		const wait = { provider: 'Amazon SES', reason: 'quota', expiresAt: Date.now() + 60_000 };
		summary = {
			...SUMMARY,
			provider: 'ses',
			canSend: true,
			relayWaits: {
				campaign: [{ ...wait, since }],
				transactional: [
					{ ...wait, since: since + 60_000 },
					{ ...wait, provider: 'Resend', reason: 'rate', since, expiresAt: Date.now() - 1 },
				],
			},
		};
		const notices = mountCard().findAll('[data-testid="relay-wait"]');
		expect(notices).toHaveLength(1);
		const text = notices[0]!.text();
		expect(text).toContain('the sending quota at Amazon SES is used up');
		expect(text).toContain('not an outage');
		expect(text).toContain(`Campaigns: waiting since ${formatDateTime(since)}`);
		expect(text).toContain(`automation mail: waiting since ${formatDateTime(since + 60_000)}`);
	});

	it('does not say "Sending normally" above mail that waits', () => {
		const health = { status: 'healthy', lastCheckedAt: Date.now() };
		const wait = { provider: 'Amazon SES', reason: 'quota', since: Date.now() - 60_000 };
		const withWait = (expiresAt: number) => ({
			...SUMMARY,
			provider: 'ses',
			canSend: true,
			health,
			relayWaits: { campaign: [{ ...wait, expiresAt }], transactional: [] },
		});
		const { healthy } = en.shared.transportState.health;

		summary = withWait(Date.now() - 1);
		expect(mountCard().text()).toContain(healthy);
		summary = withWait(Date.now() + 60_000);
		expect(mountCard().text()).not.toContain(healthy);
	});

	it('on desktop, says where sending is set up and opens it in the browser', async () => {
		onDesktop();
		const wrapper = mountCard();

		expect(wrapper.text()).not.toContain(en.components.delivery.transportCard.setUpSending);
		const notice = wrapper.find('[data-testid="instance-transport-notice"]');
		expect(notice.text()).toContain(en.components.delivery.instanceTransport.body);
		// The read-only verdict is still there.
		expect(wrapper.text()).toContain(en.components.delivery.transportCard.eyebrow);

		await notice.find('button').trigger('click');
		await flushPromises();
		expect(openExternal).toHaveBeenCalledWith(
			`${DESKTOP_SITE_URL}/dashboard/admin/delivery/transport`
		);
	});
});
