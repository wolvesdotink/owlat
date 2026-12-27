/**
 * THE TRANSPORT PAGE'S THREE PENDING STATES (UX plan item 55 / admin-delivery-06).
 *
 * The page has two honest states to keep and one dead end to avoid. A bare
 * centred spinner on first load blanks the whole page and reflows it
 * when the query lands, while its sibling delivery lists stand in for their
 * rows with a content-shaped skeleton. And a content branch that is a
 * `v-else-if="status"` with NO `v-else` lets a `getStatus` that resolved to
 * nothing paint the header and then a blank page: not "no provider
 * configured", not an error, just nothing.
 *
 * All three run through the shared `UiQueryBoundary`, which is what makes
 * them exhaustive by construction. What is worth pinning is that each branch
 * says the true thing:
 *   - in flight → a placeholder shaped like the cards that are coming;
 *   - resolved with nothing → a named terminal state with a way forward;
 *   - resolved with a status → the real cards, and no skeleton left behind.
 */
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi, onTestFinished } from 'vitest';
import { nextTick, ref } from 'vue';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { api } from '@owlat/api';
import TransportPage from '../transport.vue';
import UiDisclosure from '@owlat/ui/components/ui/Disclosure.vue';
import UiInput from '@owlat/ui/components/ui/Input.vue';
import QueryBoundary from '~/components/ui/QueryBoundary.vue';
// The can-send verdict (and the paste-ready remedy under it) is a real child
// component; stubbing it would hide the very sentence these branches are about.
import DeliveryTransportCanSendCard from '~/components/delivery/TransportCanSendCard.vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { DESKTOP_SITE_URL, onDesktop } from '~/__tests__/desktopRuntimeFixture';
import en from '~~/i18n/locales/en.json';

// The page loads it lazily; here it is there at once.
vi.mock('~/lib/envSetupStepsAsync', () => import('~/components/delivery/EnvSetupSteps.vue'));

const openExternal = vi.hoisted(() => vi.fn(async (_url: string) => undefined));
vi.mock('@owlat/desktop/src/shell', () => ({ openExternal }));

/** The shape `getStatus` answers with on a configured deployment. */
function transportStatus() {
	return {
		provider: 'ses',
		isKnownProvider: true,
		canSend: true,
		outboundTlsMode: 'opportunistic',
		requiredEnv: [{ name: 'AWS_ACCESS_KEY_ID', isPresent: true }],
		lastTestSucceededAt: null,
	};
}

interface QueryState {
	status: unknown;
	isLoading: boolean;
	error: Error | null;
}

function stubPage({ status, isLoading, error }: QueryState): void {
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('useHead', vi.fn());
	vi.stubGlobal('definePageMeta', vi.fn());
	vi.stubGlobal('useCopyToClipboard', () => ({ copy: vi.fn(), isCopied: () => false }));
	vi.stubGlobal('useRuntimeConfig', () => ({
		public: { convexSiteUrl: 'https://example.convex.site', convexUrl: '' },
	}));
	const statusQuery = getFunctionName(api.delivery.status.getStatus);
	vi.stubGlobal('useOrganizationQuery', (query: FunctionReference<'query'>) => {
		if (getFunctionName(query) === statusQuery) {
			return {
				data: ref(status),
				isLoading: ref(isLoading),
				error: ref(error),
				refetch: vi.fn(),
			};
		}
		return { data: ref(undefined), isLoading: ref(false), error: ref(null), refetch: vi.fn() };
	});
}

const passthrough = { template: '<div><slot /></div>' };

const globalOptions = {
	stubs: {
		UiIconBox: true,
		UiBadge: true,
		UiSkeleton: true,
		UiSkeletonText: true,
		// Renders its action slot: the way forward out of the terminal state is
		// the empty state's OWN action now that the page-level "Back to delivery
		// setup" link is gone (the admin rail and the breadcrumb carry that).
		UiEmptyState: {
			props: ['title'],
			template: '<div data-testid="empty-state" :title="title"><slot name="action" /></div>',
		},
		UiSpinner: true,
		UiErrorAlert: true,
		DeliveryReferenceRelayNotice: true,
		DeliveryTransportEditor: true,
		DeliveryTransportConnectionWizard: true,
		DeliveryMtaStsModeCard: true,
		DeliveryInboundTlsRequirementCard: true,
		DeliveryTrustedForwardersCard: true,
		DeliveryTestSendCard: true,
		DeliveryEhloOverridesCard: true,
		DeliveryBlocklistLookupsCard: true,
		DeliveryRelayLimitsCard: true,
		DeliveryProviderFeedbackCard: true,
		DeliveryTlsReportCard: true,
		UiCard: passthrough,
	},
	components: {
		UiQueryBoundary: QueryBoundary,
		UiDisclosure,
		UiInput,
		DeliveryTransportCanSendCard,
	},
	plugins: [createTestI18n()],
};

describe('the delivery transport page never renders a bare header', () => {
	it('stands in for the cards that are coming while the status is in flight', async () => {
		vi.useFakeTimers();
		onTestFinished(() => vi.useRealTimers());
		stubPage({ status: undefined, isLoading: true, error: null });
		const wrapper = mount(TransportPage, { global: globalOptions });
		// The boundary holds its loader back for 150 ms (useDelayedLoading).
		vi.advanceTimersByTime(150);
		await nextTick();

		// Content-shaped, not a single centred spinner: the status card's icon
		// disc and heading plus two configuration cards' worth of rows.
		expect(wrapper.findAll('ui-skeleton-stub').length).toBeGreaterThan(4);
		expect(wrapper.find('ui-skeleton-text-stub').exists()).toBe(true);
		expect(wrapper.html()).not.toContain('animate-spin');
		// The header stays put, so nothing above the fold moves when data lands.
		expect(wrapper.text()).toContain(en.dashboard.admin.delivery.transport.title);
	});

	it('names the terminal state when the query resolves with no status at all', () => {
		stubPage({ status: null, isLoading: false, error: null });
		const wrapper = mount(TransportPage, { global: globalOptions });

		const empty = wrapper.find('[data-testid="empty-state"]');
		expect(empty.exists()).toBe(true);
		expect(empty.attributes('title')).toBe(en.dashboard.admin.delivery.transport.empty.title);
		// A way forward, not a dead end.
		expect(wrapper.html()).toContain('/dashboard/admin/delivery');
		expect(wrapper.find('ui-skeleton-stub').exists()).toBe(false);
	});

	it('renders the real cards — and no placeholder — once the status arrives', () => {
		stubPage({ status: transportStatus(), isLoading: false, error: null });
		const wrapper = mount(TransportPage, { global: globalOptions });

		expect(wrapper.find('delivery-transport-editor-stub').exists()).toBe(true);
		expect(wrapper.text()).toContain(en.dashboard.admin.delivery.transport.canSend.yes);
		expect(wrapper.find('ui-skeleton-stub').exists()).toBe(false);
		expect(wrapper.find('ui-empty-state-stub').exists()).toBe(false);
	});

	it('shows the error alert rather than an empty state when the query faults', () => {
		stubPage({ status: undefined, isLoading: false, error: new Error('forbidden') });
		const wrapper = mount(TransportPage, { global: globalOptions });

		expect(wrapper.find('ui-error-alert-stub').exists()).toBe(true);
		expect(wrapper.find('ui-empty-state-stub').exists()).toBe(false);
		expect(wrapper.find('ui-skeleton-stub').exists()).toBe(false);
	});
});

describe('one door to change the provider, and receiving rules in one place', () => {
	it('offers the connection checks only when a relay is the active provider', () => {
		stubPage({ status: transportStatus(), isLoading: false, error: null });
		const onRelay = mount(TransportPage, { global: globalOptions });
		expect(onRelay.find('delivery-transport-connection-wizard-stub').exists()).toBe(true);
		// Per-IP EHLO names belong to our own MTA, not a relay.
		expect(onRelay.find('delivery-ehlo-overrides-card-stub').exists()).toBe(false);
		expect(
			onRelay.find('delivery-transport-connection-wizard-stub').attributes('checks-only')
		).toBeDefined();
		onRelay.unmount();

		stubPage({
			status: { ...transportStatus(), provider: 'mta', requiredEnv: [] },
			isLoading: false,
			error: null,
		});
		const onOwnServer = mount(TransportPage, { global: globalOptions });
		expect(onOwnServer.find('delivery-transport-connection-wizard-stub').exists()).toBe(false);
		expect(onOwnServer.find('delivery-ehlo-overrides-card-stub').exists()).toBe(true);
		// The editor is still there: it is the one "Change provider" entry.
		expect(onOwnServer.find('delivery-transport-editor-stub').exists()).toBe(true);
		onOwnServer.unmount();
	});

	it('groups the incoming-mail rules under one section, TLS requirement included', () => {
		stubPage({ status: transportStatus(), isLoading: false, error: null });
		const wrapper = mount(TransportPage, { global: globalOptions });
		const inbound = wrapper.find('#inbound');
		expect(inbound.exists()).toBe(true);
		expect(inbound.find('h2').text()).toBe(en.dashboard.admin.delivery.transport.inbound.title);
		expect(inbound.find('delivery-inbound-tls-requirement-card-stub').exists()).toBe(true);
		expect(inbound.find('delivery-mta-sts-mode-card-stub').exists()).toBe(true);
		wrapper.unmount();
	});

	it('names the variable that picks a provider when none is set', async () => {
		stubPage({
			status: { ...transportStatus(), provider: null, canSend: false, requiredEnv: [] },
			isLoading: false,
			error: null,
		});
		const wrapper = mount(TransportPage, { global: globalOptions });
		await wrapper.find('[data-testid="env-setup-env-toggle"] button').trigger('click');
		expect(wrapper.find('[data-testid="env-setup-env"]').text()).toBe('EMAIL_PROVIDER=');
		wrapper.unmount();
	});

	it('lists every missing variable of the active provider in catalog order', async () => {
		stubPage({
			status: {
				...transportStatus(),
				canSend: false,
				requiredEnv: [
					{ name: 'AWS_SES_SECRET_ACCESS_KEY', isPresent: false },
					{ name: 'AWS_SES_REGION', isPresent: false },
					{ name: 'AWS_SES_ACCESS_KEY_ID', isPresent: true },
				],
			},
			isLoading: false,
			error: null,
		});
		const wrapper = mount(TransportPage, { global: globalOptions });
		await wrapper.find('[data-testid="env-setup-env-toggle"] button').trigger('click');
		expect(wrapper.find('[data-testid="env-setup-cli"]').text()).toBe(
			'owlat env AWS_SES_REGION <value>\nowlat env AWS_SES_SECRET_ACCESS_KEY <value>\nowlat apply'
		);
		wrapper.unmount();
	});
});

describe('the transport page in the desktop app', () => {
	// The desktop app is a static build: the editor's validate and apply steps
	// post to server routes it does not have, and those routes handle secrets.
	it("leaves the editor out and offers the instance's own page in the browser", async () => {
		onDesktop();
		stubPage({ status: transportStatus(), isLoading: false, error: null });
		const wrapper = mount(TransportPage, { global: globalOptions });

		expect(wrapper.find('delivery-transport-editor-stub').exists()).toBe(false);
		const notice = wrapper.find('[data-testid="instance-transport-notice"]');
		expect(notice.text()).toContain(en.components.delivery.instanceTransport.title);
		// The read-only state still renders: it reads Convex only.
		expect(wrapper.text()).toContain(en.dashboard.admin.delivery.transport.canSend.yes);

		await notice.find('button').trigger('click');
		await flushPromises();
		expect(openExternal).toHaveBeenCalledWith(
			`${DESKTOP_SITE_URL}/dashboard/admin/delivery/transport`
		);
	});

	it('says where to change sending when no instance address is known', () => {
		onDesktop(null);
		stubPage({ status: transportStatus(), isLoading: false, error: null });
		const wrapper = mount(TransportPage, { global: globalOptions });

		const notice = wrapper.find('[data-testid="instance-transport-notice"]');
		expect(notice.find('button').exists()).toBe(false);
		expect(notice.text()).toContain(en.components.delivery.instanceTransport.noInstance);
	});
});
