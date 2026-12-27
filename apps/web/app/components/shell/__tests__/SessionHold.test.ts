/**
 * The held route end to end below Nuxt: app.vue over a real vue-router, the
 * real `auth` guard, `useAuth` and better-auth client, with `fetch` as the only
 * fake. A server that does not answer must neither show the page nor lead to
 * sign-in; its answer must.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { computed, defineComponent, h, ref } from 'vue';
import {
	createMemoryHistory,
	createRouter,
	RouterView,
	type RouteLocationNormalized,
} from 'vue-router';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { waitForLoaded } from '~/utils/waitForLoaded';

type Answer = () => Promise<Response>;
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	});
const signedIn: Answer = async () =>
	json({ user: { id: 'user-1' }, session: { id: 's-1', activeOrganizationId: 'org-1' } });
const signedOut: Answer = async () => json(null);
const badGateway: Answer = async () => json({}, 502);
const networkError: Answer = () => Promise.reject(new TypeError('Failed to fetch'));
const maintenancePage: Answer = async () =>
	new Response('<h1>Back soon</h1>', { headers: { 'content-type': 'text/html' } });
const noAnswer: Answer = () => new Promise(() => undefined);

let answer: Answer;
const fetchMock = vi.fn(() => answer());
const pageSetup = vi.fn();
const identityTracking = vi.fn();
let wrapper: VueWrapper | undefined;

const page = (name: string, onSetup = () => {}) =>
	defineComponent({
		setup() {
			onSetup();
			return () => h('p', name);
		},
	});

/** Boot on `path`, as Nuxt does: navigate first, then mount app.vue. */
async function boot(path: string) {
	vi.resetModules();
	const { useAuth } = await import('~/composables/useAuth');
	vi.stubGlobal('useAuth', useAuth);
	const guard = (await import('~/middleware/auth')).default as unknown as (
		to: RouteLocationNormalized
	) => Promise<unknown>;
	const router = createRouter({
		history: createMemoryHistory(),
		routes: [
			{ path: '/dashboard/campaigns', component: page('campaigns', pageSetup) },
			{ path: '/auth/login', component: page('sign in') },
		],
	});
	router.beforeEach(async (to) => {
		if (to.path.startsWith('/dashboard')) return (await guard(to)) as undefined;
		return undefined;
	});
	vi.stubGlobal('useRouter', () => router);
	const App = (await import('~/app.vue')).default;
	const SessionHold = (await import('../SessionHold.vue')).default;

	const navigation = router.push(path);
	await vi.advanceTimersByTimeAsync(5_000);
	await navigation;
	wrapper = mount(App, {
		global: {
			plugins: [router, createTestI18n()],
			components: { ShellSessionHold: SessionHold },
			stubs: {
				NuxtLoadingIndicator: true,
				ClientOnly: true,
				UiToast: true,
				ShellConfirmDialogHost: true,
				LazyShellBackendStatusHost: true,
				LazyPostboxArrivalUndoHost: true,
				LazySystemAppUpdatedBanner: true,
				LazyDesktopTitlebar: true,
				NuxtLayout: { template: '<div data-testid="layout"><slot /></div>' },
				AppPageOutlet: { render: () => h(RouterView) },
			},
		},
	});
	await flushPromises();
	return router;
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(Math, 'random').mockReturnValue(0);
	fetchMock.mockClear();
	pageSetup.mockClear();
	identityTracking.mockClear();
	for (const [name, value] of Object.entries({
		...i18nStubs,
		fetch: fetchMock,
		defineNuxtRouteMiddleware: (fn: unknown) => fn,
		navigateTo: (to: unknown) => to,
		waitForLoaded,
		useActiveMemberRole: vi.fn(),
		useNuxtApp: () => ({ callHook: vi.fn() }),
		useHead: vi.fn(),
		useLocaleHead: () => ref({ htmlAttrs: {} }),
		useLeftPublicPages: () => computed(() => true),
		usePostHogIdentity: identityTracking,
	})) {
		vi.stubGlobal(name, value);
	}
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('a route held for the session', () => {
	it.each([
		['refuses the connection', networkError],
		['answers 502', badGateway],
		['is behind a maintenance page', maintenancePage],
		['does not answer', noAnswer],
	])('shows neither the page nor sign-in while the server %s', async (_case, failure) => {
		answer = failure;
		const router = await boot('/dashboard/campaigns?tab=sent');

		expect(router.currentRoute.value.fullPath).toBe('/dashboard/campaigns?tab=sent');
		expect(wrapper!.get('[role="alert"]').text()).toContain("The server isn't answering");
		expect(wrapper!.find('[data-testid="layout"]').exists()).toBe(false);
		expect(pageSetup).not.toHaveBeenCalled();
		// It builds the organization requests.
		expect(identityTracking).not.toHaveBeenCalled();
	});

	it('gives the button back when the retry got no usable answer', async () => {
		answer = maintenancePage;
		await boot('/dashboard/campaigns');

		const button = wrapper!.get('button');
		await button.trigger('click');
		expect(button.text()).toBe('Trying again…');
		await vi.advanceTimersByTimeAsync(0);
		await flushPromises();
		expect(button.text()).toBe('Try again');
	});

	it('asks again with a growing delay and opens the page once the session is known', async () => {
		answer = badGateway;
		const router = await boot('/dashboard/campaigns?tab=sent');
		expect(fetchMock).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(2_000);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(3_999);
		expect(fetchMock).toHaveBeenCalledTimes(2);

		answer = signedIn;
		await vi.advanceTimersByTimeAsync(1);
		await flushPromises();
		expect(wrapper!.text()).toBe('campaigns');
		expect(router.currentRoute.value.fullPath).toBe('/dashboard/campaigns?tab=sent');

		// Nothing keeps asking behind the open page.
		await vi.advanceTimersByTimeAsync(0);
		fetchMock.mockClear();
		await vi.advanceTimersByTimeAsync(120_000);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('goes on to sign-in, with the way back, when there is no session after all', async () => {
		answer = networkError;
		const router = await boot('/dashboard/campaigns');

		answer = signedOut;
		await wrapper!.get('button').trigger('click');
		await vi.advanceTimersByTimeAsync(0);
		await flushPromises();

		expect(router.currentRoute.value.path).toBe('/auth/login');
		expect(router.currentRoute.value.query).toEqual({ redirect: '/dashboard/campaigns' });
		expect(pageSetup).not.toHaveBeenCalled();
	});

	it('replaces a request that never answers, but gives it time first', async () => {
		answer = noAnswer;
		await boot('/dashboard/campaigns');
		expect(fetchMock).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(14_999);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		answer = signedIn;
		await vi.advanceTimersByTimeAsync(1);
		await flushPromises();
		expect(wrapper!.text()).toBe('campaigns');
	});

	it.each([
		['the browser is back online', () => window.dispatchEvent(new Event('online'))],
		['the tab is shown again', () => document.dispatchEvent(new Event('visibilitychange'))],
	])('asks at once when %s', async (_case, happens) => {
		answer = networkError;
		await boot('/dashboard/campaigns');

		answer = signedIn;
		happens();
		await vi.advanceTimersByTimeAsync(0);
		await flushPromises();
		expect(wrapper!.text()).toBe('campaigns');
	});
});
