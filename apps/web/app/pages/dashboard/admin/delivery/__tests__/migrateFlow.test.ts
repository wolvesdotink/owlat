/**
 * The migration flow page: the runbook's order, and the gating that makes that
 * order mean something.
 *
 * The steps are read off the same queries the rest of Delivery reads, so what
 * this pins is that a deployment which has not connected the key, or whose
 * Mandrill domain has not verified, cannot reach the preset — and that when it
 * can, the flow says so rather than simply going quiet.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { api } from '@owlat/api';
import UiDisclosure from '@owlat/ui/components/ui/Disclosure.vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';

// The page loads it lazily; here it is there at once.
vi.mock('~/lib/envSetupStepsAsync', () => import('~/components/delivery/EnvSetupSteps.vue'));

const WEEK = 7 * 24 * 60 * 60 * 1000;

const stubs = {
	NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
	UiCard: { template: '<div><slot /></div>' },
	UiInput: true,
	UiSelect: true,
	UiErrorAlert: true,
	DeliveryMigrationImportStep: { template: '<div data-testid="import-step-stub" />' },
	DeliveryMigrationPresetStep: {
		props: ['catalog', 'routes', 'isApplied', 'isBlocked', 'blockedReason'],
		template: '<div data-testid="preset-step-stub" :data-blocked="String(isBlocked)" />',
	},
	DeliveryRelayDomainStatus: { template: '<div data-testid="domain-status-stub" />' },
	UiButton: { template: '<button type="button"><slot /></button>' },
	UiQueryBoundary: {
		props: ['loading', 'error'],
		template: '<div data-testid="migration-reads" :data-error="String(!!error)" />',
	},
};

interface Identity {
	domain: string;
	status: 'unverified' | 'pending_dns' | 'verified' | 'failed';
	spf: { isValid: boolean } | null;
	dkim: { isValid: boolean } | null;
	verifiedAt: number | null;
	lastError: string | null;
	lastCheckedAt: number;
	nextCheckDueAt: number | null;
	proofMaxAgeMs: number;
}

function identity(over: Partial<Identity> = {}): Identity {
	return {
		domain: 'example.com',
		status: 'verified',
		spf: { isValid: true },
		dkim: { isValid: true },
		verifiedAt: Date.now() - 1000,
		lastError: null,
		lastCheckedAt: Date.now() - 1000,
		nextCheckDueAt: Date.now() + 60_000,
		proofMaxAgeMs: WEEK,
		...over,
	};
}

interface PageState {
	catalog: { kind: string; label: string; isAvailable: boolean }[];
	routes: {
		messageType: string;
		strategy: string;
		providers: { providerType: string; isEnabled: boolean }[];
	}[];
	identities: Identity[];
}

function migrationRoutes(): PageState['routes'] {
	return ['transactional', 'campaign', 'automation'].map((messageType) => ({
		messageType,
		strategy: 'adaptive_mix',
		providers: [
			{ providerType: 'mta', isEnabled: true },
			{ providerType: 'mandrill', isEnabled: true },
		],
	}));
}

async function mountPage(
	over: Partial<PageState> = {},
	failing: FunctionReference<'query'>[] = []
) {
	const state: PageState = {
		catalog: [
			{ kind: 'mta', label: 'Own MTA', isAvailable: true },
			{ kind: 'mandrill', label: 'Mailchimp Transactional', isAvailable: true },
		],
		routes: [],
		identities: [identity()],
		...over,
	};
	// The page's copy flows through vue-i18n now; `useI18n` is a Nuxt
	// auto-import, so it has to exist as a bare global for the page's setup.
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('useHead', vi.fn());
	vi.stubGlobal('definePageMeta', vi.fn());
	const answers = new Map<string, unknown>([
		[getFunctionName(api.delivery.providerRoutes.listTransportCatalog), state.catalog],
		[getFunctionName(api.delivery.providerRoutes.listRoutes), state.routes],
		[getFunctionName(api.domains.mandrillRelayQueries.listIdentities), state.identities],
	]);
	const failingNames = new Set(failing.map((query) => getFunctionName(query)));
	vi.stubGlobal('useOrganizationQuery', (query: FunctionReference<'query'>) => {
		const fails = failingNames.has(getFunctionName(query));
		return {
			data: ref(fails ? undefined : answers.get(getFunctionName(query))),
			isLoading: ref(false),
			error: ref(fails ? new Error('read failed') : null),
			refetch: vi.fn(),
		};
	});
	vi.stubGlobal('useCopyToClipboard', () => ({ copy: vi.fn(), isCopied: () => false }));
	const component = (await import('../migrate.vue')).default;
	return mount(component, {
		global: {
			stubs,
			components: { UiDisclosure },
			plugins: [createTestI18n()],
		},
	});
}

function stepState(wrapper: Awaited<ReturnType<typeof mountPage>>, id: string): string | undefined {
	return wrapper.find(`[data-testid="migration-step-${id}"]`).attributes('data-state');
}

beforeEach(() => {
	vi.resetModules();
});

afterEach(() => {
	vi.resetModules();
});

describe('the flow renders the runbook in order', () => {
	it('shows all five steps', async () => {
		const wrapper = await mountPage();
		for (const id of ['connect', 'history', 'domain', 'preset', 'watch']) {
			expect(wrapper.find(`[data-testid="migration-step-${id}"]`).exists()).toBe(true);
		}
	});

	it('confirms the key by presence, never by value', async () => {
		const wrapper = await mountPage();
		expect(stepState(wrapper, 'connect')).toBe('complete');
		const present = wrapper.find('[data-testid="migration-key-present"]');
		expect(present.find('[data-testid="env-setup-connected"]').text()).toContain('Connected');
		// Connected means no remedy: the setup blocks are gone.
		expect(present.find('[data-testid="env-setup-env"]').exists()).toBe(false);
	});

	it('asks for the key when it is missing', async () => {
		const wrapper = await mountPage({
			catalog: [
				{ kind: 'mta', label: 'Own MTA', isAvailable: true },
				{ kind: 'mandrill', label: 'Mailchimp Transactional', isAvailable: false },
			],
		});
		expect(stepState(wrapper, 'connect')).toBe('current');
		expect(wrapper.find('[data-testid="migration-key-missing"]').exists()).toBe(true);
		// The provider's form loads when it is first needed.
		await vi.dynamicImportSettled();
		expect(wrapper.find('[data-testid="env-setup-form"]').exists()).toBe(true);
		// The .env way stays one click away: the exact lines, names only.
		await wrapper.find('[data-testid="env-setup-env-toggle"] button').trigger('click');
		expect(wrapper.find('[data-testid="env-setup-env"]').text()).toBe('MANDRILL_API_KEY=');
		expect(wrapper.find('[data-testid="env-setup-cli"]').text()).toBe(
			'owlat env MANDRILL_API_KEY <value>\nowlat apply'
		);
		// Everything downstream of the key is locked, and says why.
		expect(stepState(wrapper, 'history')).toBe('blocked');
		expect(stepState(wrapper, 'preset')).toBe('blocked');
	});
});

describe('the checklist waits for its reads', () => {
	it('shows the failed read, not a missing key, when the catalog read fails', async () => {
		const wrapper = await mountPage({}, [api.delivery.providerRoutes.listTransportCatalog]);
		expect(wrapper.get('[data-testid="migration-reads"]').attributes('data-error')).toBe('true');
		expect(wrapper.find('[data-testid="migration-key-missing"]').exists()).toBe(false);
		expect(wrapper.find('[data-testid="migration-steps"]').exists()).toBe(false);
	});
});

describe('the domain prerequisite gates the preset', () => {
	it('blocks the preset while Mandrill has not verified the domain', async () => {
		const wrapper = await mountPage({
			identities: [identity({ status: 'pending_dns', dkim: { isValid: false }, verifiedAt: null })],
		});
		// Not `blocked` — nothing stops the operator publishing DNS now; it simply
		// is not the step the flow is pointing at while the carry-over is open.
		expect(stepState(wrapper, 'domain')).toBe('upcoming');
		expect(stepState(wrapper, 'preset')).toBe('blocked');
		expect(wrapper.find('[data-testid="preset-step-stub"]').attributes('data-blocked')).toBe(
			'true'
		);
	});

	it('lists the outstanding DNS and ownership items per domain', async () => {
		const wrapper = await mountPage({
			identities: [
				identity({ status: 'pending_dns', spf: { isValid: false }, dkim: null, verifiedAt: null }),
			],
		});
		const row = wrapper.find('[data-testid="migration-domain-example.com"]').text();
		expect(row).toContain('SPF');
		expect(row).toContain('DKIM');
		expect(row).toContain('domain ownership');
	});

	it('explains the empty case rather than showing an empty checklist', async () => {
		const wrapper = await mountPage({ identities: [] });
		expect(wrapper.find('[data-testid="migration-domain-none"]').exists()).toBe(true);
		expect(stepState(wrapper, 'preset')).toBe('blocked');
	});

	it('opens the preset once the domain is verified and fresh', async () => {
		const wrapper = await mountPage();
		expect(stepState(wrapper, 'domain')).toBe('complete');
		expect(wrapper.find('[data-testid="preset-step-stub"]').attributes('data-blocked')).toBe(
			'false'
		);
	});

	it('treats an aged-out proof as unverified, exactly as routing does', async () => {
		const wrapper = await mountPage({
			identities: [identity({ lastCheckedAt: Date.now() - WEEK - 1000 })],
		});
		expect(stepState(wrapper, 'domain')).not.toBe('complete');
		expect(stepState(wrapper, 'preset')).toBe('blocked');
	});
});

describe('the ramp pointer', () => {
	it('is locked until the preset is applied', async () => {
		const wrapper = await mountPage();
		expect(stepState(wrapper, 'watch')).toBe('blocked');
		expect(wrapper.find('[data-testid="migration-cells-link"]').exists()).toBe(false);
	});

	it('points at the cells screen once the routes carry the migration shape', async () => {
		const wrapper = await mountPage({ routes: migrationRoutes() });
		expect(stepState(wrapper, 'preset')).toBe('complete');
		expect(stepState(wrapper, 'watch')).toBe('complete');
		expect(wrapper.find('[data-testid="migration-cells-link"]').attributes('href')).toBe(
			'/dashboard/admin/delivery/advanced/cells'
		);
	});
});

describe('permissions', () => {
	/**
	 * THE ROUTE IS THE GATE. Every write in the runbook is an `adminMutation`, and
	 * the page declares `middleware: ['auth', 'admin']` — that middleware waits for
	 * the role and redirects a non-admin to /dashboard before this page renders (the
	 * app is `ssr: false`, so it always runs). A non-admin reader therefore does not
	 * exist here, which is why the page carries no in-template "owners and admins
	 * only" card: one used to, and it was unreachable. That the declaration is still
	 * there is pinned repo-wide by app/__tests__/adminGatingParity.test.ts, which
	 * fails if any Administration page loses it; what is left to pin here is that
	 * the reader who does arrive is offered the whole runbook.
	 */
	it('offers every step of the runbook to the admin who reached it', async () => {
		const wrapper = await mountPage();
		expect(wrapper.find('[data-testid="import-step-stub"]').exists()).toBe(true);
		expect(wrapper.find('[data-testid="preset-step-stub"]').exists()).toBe(true);
		expect(wrapper.find('[data-testid="migration-domain-checklist"]').exists()).toBe(true);
	});
});
