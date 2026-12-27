/**
 * Someone invited without an account creates one on the way in, and the
 * invitation waits for them to confirm their email instead of failing.
 *
 * The server refuses to accept an invitation for an unverified address (an
 * existing member can see pending invitation IDs, so holding the link proves
 * nothing). A brand-new account is unverified, so the page has to say what is
 * missing and offer the email again, not end on "Invitation error".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { installNuxtStubs } from '~/__tests__/a11y';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import UiButton from '@owlat/ui/components/ui/Button.vue';
import InviteJoined from '~/components/invite/Joined.vue';
import ShellSessionHold from '~/components/shell/SessionHold.vue';

type SessionUser = { email: string; emailVerified: boolean };

let sessionUser: SessionUser | null = null;
let activeOrganizationId: string | null = null;
const getSession = vi.fn(
	async (
		_options?: unknown
	): Promise<{ data: unknown; error?: { status: number; code?: string } }> => ({
		data: sessionUser ? { user: sessionUser, session: { activeOrganizationId } } : null,
	})
);
const acceptInvitation = vi.fn(
	async (_args: unknown): Promise<{ data: unknown; error: unknown }> => ({
		data: { member: { organizationId: 'org-1' } },
		error: null,
	})
);
const sendVerificationEmail = vi.fn(
	async (_args: unknown): Promise<{ data: unknown; error: { status: number } | null }> => ({
		data: { status: true },
		error: null,
	})
);

type PageMiddleware = (to: { meta: { awaitingSession?: boolean } }) => Promise<void>;
const definePageMeta = vi.fn((_meta: { middleware: PageMiddleware }) => {});

const authStatus = ref('unauthenticated');
/** Like the real store: a signed-in session reads as pending while it is asked for again. */
const signalSession = vi.fn(async () => {
	const answered = authStatus.value;
	authStatus.value = 'pending';
	await Promise.resolve();
	authStatus.value = answered;
});

vi.mock('~/lib/auth-client', () => ({
	authClient: { $store: { notify: () => signalSession() } },
	getSession: (options?: unknown) => getSession(options),
	acceptInvitation: (args: unknown) => acceptInvitation(args),
	sendVerificationEmail: (args: unknown) => sendVerificationEmail(args),
}));

const { default: AcceptPage } = await import('../accept.vue');

const routerPush = vi.fn();
const signOut = vi.fn(async (_options?: unknown) => {});
const calls: string[] = [];
const refetch = vi.fn(async (_options?: unknown) => {
	calls.push('refetch');
});
const claim = vi.fn(async (_args?: unknown) => {
	calls.push('claim');
	return { ok: false };
});

function mountPage() {
	authStatus.value = sessionUser ? 'authenticated' : 'unauthenticated';
	installNuxtStubs({
		...i18nStubs,
		useRoute: () => ({
			path: '/invite/accept',
			fullPath: '/invite/accept?id=inv-1',
			query: { id: 'inv-1' },
			hash: '',
			params: {},
			meta: {},
		}),
		useRouter: () => ({ push: routerPush, replace: vi.fn() }),
		useRecipientSender: () => ({ logo: { value: null } }),
		useAuth: () => ({
			signOut,
			refetch,
			status: authStatus,
			recheckSession: vi.fn(),
			waitUntilReady: async () => authStatus.value,
		}),
		useNuxtApp: () => ({ callHook: vi.fn() }),
		definePageMeta,
		useBackendOperation: () => ({ run: claim }),
	});
	return mount(AcceptPage, {
		global: {
			plugins: [createTestI18n()],
			components: { UiButton, ShellSessionHold, InviteJoined },
			stubs: { WorkspaceLogo: true, UiIconBox: true, LazyDesktopTitlebar: true },
		},
	});
}

beforeEach(() => {
	sessionUser = null;
	activeOrganizationId = null;
	getSession.mockClear();
	acceptInvitation.mockClear();
	sendVerificationEmail.mockClear();
	routerPush.mockClear();
	signOut.mockClear();
	refetch.mockClear();
	claim.mockClear();
	calls.length = 0;
});

describe('accepting an invitation with a new account', () => {
	it('asks an unverified account to confirm its email instead of trying to accept', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: false };
		const wrapper = mountPage();
		await flushPromises();

		expect(acceptInvitation).not.toHaveBeenCalled();
		expect(wrapper.text()).toContain('Confirm your email');
		expect(wrapper.text()).toContain('new@owlat.example');
		expect(wrapper.text()).not.toContain('Invitation error');
	});

	it('reads the session past the cookie cache, so a just-confirmed email counts', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: true };
		mountPage();
		await flushPromises();

		expect(getSession).toHaveBeenCalledWith(
			expect.objectContaining({ query: { disableCookieCache: true } })
		);
		expect(acceptInvitation).toHaveBeenCalledWith(
			expect.objectContaining({ invitationId: 'inv-1' })
		);
	});

	it('sends the confirmation again with a link back to this invitation', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: false };
		const wrapper = mountPage();
		await flushPromises();

		const resend = wrapper.findAll('button').find((b) => b.text().includes('Send the email again'));
		expect(resend).toBeDefined();
		await resend!.trigger('click');
		await flushPromises();

		expect(sendVerificationEmail).toHaveBeenCalledWith({
			email: 'new@owlat.example',
			callbackURL: '/invite/accept?id=inv-1',
		});
		expect(wrapper.text()).toContain('Another link is on its way');
	});

	it('says to wait when the confirmation was asked for too often', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: false };
		sendVerificationEmail.mockResolvedValueOnce({ data: null, error: { status: 429 } });
		const wrapper = mountPage();
		await flushPromises();

		const resend = wrapper.findAll('button').find((b) => b.text().includes('Send the email again'));
		await resend!.trigger('click');
		await flushPromises();

		expect(wrapper.text()).toContain('Too many attempts. Wait a few minutes');
	});

	it('accepts once the email is confirmed and the person checks again', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: false };
		const wrapper = mountPage();
		await flushPromises();

		sessionUser = { email: 'new@owlat.example', emailVerified: true };
		const check = wrapper.findAll('button').find((b) => b.text().includes("I've confirmed it"));
		await check!.trigger('click');
		await flushPromises();

		expect(acceptInvitation).toHaveBeenCalledWith(
			expect.objectContaining({ invitationId: 'inv-1' })
		);
		expect(wrapper.text()).toContain('Welcome to the team!');
	});

	it('refreshes the session into the joined workspace before claiming its mailbox', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: true };
		acceptInvitation.mockResolvedValueOnce({
			data: { member: { organizationId: 'org-1' }, invitation: { organizationId: 'org-1' } },
			error: null,
		});
		mountPage();
		await flushPromises();

		// The token from before joining names no workspace, so a claim sent with
		// it is refused with "No active organization".
		expect(refetch).toHaveBeenCalledWith({
			force: true,
			expected: 'authenticated',
			activeOrganizationId: 'org-1',
		});
		expect(calls[0]).toBe('refetch');
		expect(calls).toContain('claim');
	});

	it('carries on when the invitation was already accepted from the confirmation tab', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: false };
		const wrapper = mountPage();
		await flushPromises();

		// The confirmation link opened this invitation in another tab, which
		// accepted it and made the workspace active on the shared session.
		sessionUser = { email: 'new@owlat.example', emailVerified: true };
		activeOrganizationId = 'org-1';
		acceptInvitation.mockResolvedValueOnce({
			data: null,
			error: { code: 'INVITATION_NOT_FOUND', message: 'Invitation not found', status: 400 },
		});
		Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
		document.dispatchEvent(new Event('visibilitychange'));
		await flushPromises();

		expect(wrapper.text()).not.toContain('Invitation error');
		expect(routerPush).toHaveBeenCalledWith('/welcome');
	});

	it('treats the server refusing an unverified address as the confirm step, not a dead end', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: true };
		acceptInvitation.mockResolvedValueOnce({
			data: null,
			error: {
				code: 'EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION',
				message: 'Email verification required before accepting or rejecting invitation',
				status: 403,
			},
		});
		const wrapper = mountPage();
		await flushPromises();

		expect(wrapper.text()).toContain('Confirm your email');
		expect(wrapper.text()).not.toContain('Invitation error');
	});

	it('lets someone signed in to the wrong account switch to another one', async () => {
		sessionUser = { email: 'other@owlat.example', emailVerified: false };
		const wrapper = mountPage();
		await flushPromises();

		const other = wrapper
			.findAll('button')
			.find((b) => b.text().includes('Use a different account'));
		await other!.trigger('click');
		await flushPromises();

		expect(signOut).toHaveBeenCalledWith({
			redirectTo: `/auth/login?redirect=${encodeURIComponent('/invite/accept?id=inv-1')}`,
		});
	});

	it('explains an expired invitation in its own words and offers another account', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: true };
		acceptInvitation.mockResolvedValueOnce({
			data: null,
			error: { code: 'INVITATION_NOT_FOUND', message: 'Invitation not found', status: 400 },
		});
		const wrapper = mountPage();
		await flushPromises();

		expect(wrapper.text()).toContain('This invitation has expired or was already used.');
		expect(wrapper.text()).not.toContain('Invitation not found');
		expect(wrapper.text()).not.toContain('Go to dashboard');
		expect(
			wrapper.findAll('button').some((b) => b.text().includes('Use a different account'))
		).toBe(true);
	});
});

describe('an invitation while the server does not answer', () => {
	const NOT_ANSWERING = "The server isn't answering";
	const notFound = {
		data: null,
		error: { code: 'INVITATION_NOT_FOUND', message: 'Invitation not found', status: 400 },
	};
	const joined = {
		data: { member: { organizationId: 'org-1' }, invitation: { organizationId: 'org-1' } },
		error: null,
	};
	const networkError = () => Promise.reject(new TypeError('Failed to fetch'));
	const badGateway = async () => ({ data: null, error: { status: 502 } });
	const maintenancePage = async () => ({ data: '<h1>Back soon</h1>', error: undefined });

	beforeEach(() => {
		vi.useFakeTimers();
		// No jitter: the first repeat runs after exactly 2 s.
		vi.spyOn(Math, 'random').mockReturnValue(0);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	async function passes(ms: number) {
		await vi.advanceTimersByTimeAsync(ms);
		await flushPromises();
	}

	it.each([
		['error', true],
		['unauthenticated', undefined],
		['authenticated', undefined],
	])('holds the route only while the session is unknown: %s', async (session, held) => {
		mountPage();
		authStatus.value = session;
		const to: Parameters<PageMiddleware>[0] = { meta: {} };
		await definePageMeta.mock.lastCall![0].middleware(to);
		expect(to.meta.awaitingSession).toBe(held);
	});

	it.each([
		['fails', networkError],
		['answers 502', badGateway],
		['is rate limited', async () => ({ data: null, error: { status: 429 } })],
		['finds no backend yet', async () => ({ data: null, error: { status: 404 } })],
		['is a maintenance page', maintenancePage],
	])('does not ask for sign-in when the session request %s', async (_case, answer) => {
		getSession.mockImplementationOnce(answer);
		const wrapper = mountPage();
		await passes(0);
		expect(wrapper.text()).toContain(NOT_ANSWERING);
		expect(wrapper.text()).not.toContain('Sign in to accept');

		// The server is back and there is no session: now sign-in is the answer.
		await passes(2_000);
		expect(wrapper.text()).toContain('Sign in to accept');
		expect(wrapper.text()).not.toContain(NOT_ANSWERING);
	});

	it.each([
		['fails', networkError],
		['answers 502', badGateway],
		['is a maintenance page', maintenancePage],
	])('keeps trying, more and more slowly, when the accept request %s', async (_case, answer) => {
		sessionUser = { email: 'new@owlat.example', emailVerified: true };
		acceptInvitation.mockImplementationOnce(answer).mockImplementationOnce(answer);
		const wrapper = mountPage();
		await passes(0);
		expect(wrapper.text()).toContain(NOT_ANSWERING);
		expect(wrapper.text()).not.toContain('Invitation error');

		await passes(2_000);
		expect(acceptInvitation).toHaveBeenCalledTimes(2);
		await passes(3_999);
		expect(acceptInvitation).toHaveBeenCalledTimes(2);

		acceptInvitation.mockResolvedValueOnce(joined);
		await passes(1);
		expect(wrapper.text()).toContain('Welcome to the team!');
	});

	it('finishes joining when the server accepted and only its answer was lost', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: true };
		acceptInvitation.mockImplementationOnce(networkError);
		const wrapper = mountPage();
		await passes(0);

		// The invitation is used up, and the session names the workspace.
		activeOrganizationId = 'org-1';
		acceptInvitation.mockResolvedValueOnce(notFound);
		await passes(2_000);

		expect(wrapper.text()).toContain('Welcome to the team!');
		expect(refetch).toHaveBeenCalledWith(
			expect.objectContaining({ activeOrganizationId: 'org-1' })
		);
		expect(claim).toHaveBeenCalledWith({ invitationId: 'inv-1' });
	});

	it('still reports an invitation that is really gone after an unanswered request', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: true };
		acceptInvitation.mockImplementationOnce(networkError).mockResolvedValueOnce(notFound);
		const wrapper = mountPage();
		await passes(0);
		await passes(2_000);

		expect(wrapper.text()).toContain('This invitation has expired or was already used.');
	});

	it('does not welcome a member whose own invitation was already used', async () => {
		sessionUser = { email: 'member@owlat.example', emailVerified: true };
		activeOrganizationId = 'org-1';
		acceptInvitation.mockImplementationOnce(networkError).mockResolvedValueOnce(notFound);
		const wrapper = mountPage();
		await passes(0);
		await passes(2_000);

		expect(wrapper.text()).toContain('This invitation has expired or was already used.');
	});

	it('asks for sign-in when the server turns the session away', async () => {
		getSession.mockResolvedValueOnce({ data: null, error: { status: 401 } });
		const wrapper = mountPage();
		await passes(0);
		expect(wrapper.text()).toContain('Sign in to accept');
	});

	it('still follows the confirmation tab after an unanswered check', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: false };
		const wrapper = mountPage();
		await passes(0);

		getSession.mockImplementationOnce(badGateway);
		document.dispatchEvent(new Event('visibilitychange'));
		await passes(0);
		expect(wrapper.text()).toContain(NOT_ANSWERING);

		// Meanwhile the other tab confirmed the address and joined.
		sessionUser = { email: 'new@owlat.example', emailVerified: true };
		activeOrganizationId = 'org-1';
		acceptInvitation.mockResolvedValueOnce(notFound);
		await passes(2_000);
		expect(routerPush).toHaveBeenCalledWith('/welcome');
		expect(claim).not.toHaveBeenCalled();
	});

	it('"Try again" waits for the attempt that is already running', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: true };
		acceptInvitation.mockImplementationOnce(networkError);
		const wrapper = mountPage();
		await passes(0);

		let answer!: (result: typeof joined) => void;
		acceptInvitation.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
		await passes(2_000);
		await wrapper.get('button').trigger('click');
		await passes(0);
		expect(wrapper.get('button').attributes('aria-busy')).toBe('true');
		expect(acceptInvitation).toHaveBeenCalledTimes(2);

		answer(joined);
		await passes(0);
		expect(wrapper.text()).toContain('Welcome to the team!');
		expect(acceptInvitation).toHaveBeenCalledTimes(2);
	});

	it('does not accept or move on once the page was left', async () => {
		sessionUser = { email: 'new@owlat.example', emailVerified: true };
		let answer!: (result: Awaited<ReturnType<typeof getSession>>) => void;
		getSession.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
		const waiting = mountPage();
		waiting.unmount();
		answer({ data: { user: sessionUser, session: { activeOrganizationId: null } } });
		await passes(0);
		expect(acceptInvitation).not.toHaveBeenCalled();

		const welcomed = mountPage();
		await passes(0);
		expect(welcomed.text()).toContain('Welcome to the team!');
		welcomed.unmount();
		await passes(2_000);
		expect(routerPush).not.toHaveBeenCalled();
	});
});
