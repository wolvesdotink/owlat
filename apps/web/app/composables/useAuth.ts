import type { BetterFetchError } from '@better-fetch/fetch';
import { effectScope, type ComputedRef, type EffectScope } from 'vue';
import { authClient, type AuthSessionData } from '~/lib/auth-client';
import { resetConvexAuthTokenCache } from '~/lib/convex-auth';
import { clearCachedFeatureFlags } from '~/lib/featureFlagCache';
import { requiresTwoFactor } from '~/utils/accountTwoFactor';
import { isSessionRefusal } from '~/utils/sessionHold';
import { authErrorCopy, signInErrorCopy } from '~/utils/authErrorCopy';

type SessionData = AuthSessionData | null;

/**
 * `unauthenticated` is an answer: the server said there is no session. `error`
 * is the lack of one (see `~/utils/sessionHold`) and must not be read as signed
 * out. A session that is already loaded stays `authenticated` when a later
 * check fails; the store drops it only on a 401 or an empty answer.
 */
export type AuthStatus = 'pending' | 'authenticated' | 'unauthenticated' | 'error';

type RefreshSessionOptions = {
	force?: boolean;
	expected?: 'authenticated' | 'unauthenticated';
	activeOrganizationId?: string | null;
	maxRetries?: number;
	intervalMs?: number;
};

const READY_TIMEOUT_MS = 5_000;
const SYNC_RETRY_INTERVAL_MS = 75;
const SYNC_MAX_RETRIES = 10;

const freshSessionOptions = {
	query: {
		disableCookieCache: true,
	},
} satisfies NonNullable<Parameters<typeof authClient.getSession>[0]>;

function delay(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The message catalog, resolved where one exists.
 *
 * `useAuth` is called from route middleware as well as from page setups, and
 * `useI18n()` throws outside a component instance. Middleware only reads
 * session state — it never reaches a branch that produces copy — so outside a
 * component the fallbacks degrade to their key rather than taking the app down.
 */
function authTranslator(): (key: string) => string {
	if (!getCurrentInstance()) return (key: string) => key;
	const { t } = useI18n();
	return (key: string) => t(key);
}

function toError(error: BetterFetchError | null, t: (key: string) => string): Error | null {
	if (!error) {
		return null;
	}

	return new Error(authErrorCopy(t, error, 'shared.useAuth.requestFailed'));
}

function matchesExpectedSession(session: SessionData, options: RefreshSessionOptions): boolean {
	if (options.expected === 'authenticated' && !session) {
		return false;
	}

	if (options.expected === 'unauthenticated' && session) {
		return false;
	}

	if (
		options.activeOrganizationId !== undefined &&
		(session?.session.activeOrganizationId ?? null) !== options.activeOrganizationId
	) {
		return false;
	}

	return true;
}

/**
 * The better-auth session store, subscribed ONCE for the app's lifetime.
 *
 * `authClient.useSession()` opens a nanostore subscription and only releases it
 * through `onScopeDispose` — i.e. only when an effect scope is active. `useAuth`
 * is called from route middleware, where after the first `await` there is none,
 * so every navigation to a guarded route added a listener that was never
 * released. The session is a single piece of global state, so one subscriber is
 * the right shape anyway; a DETACHED scope owns it so no caller's teardown can
 * cut everyone else off. Mirrors `useFeatureFlag`.
 */
// Wrapped rather than `ReturnType<typeof authClient.useSession>`: better-auth
// declares that hook with a server (Promise) and a client (Ref) result, and only
// a real call expression picks the right one.
function createSessionStore() {
	return authClient.useSession();
}

type SessionStore = ReturnType<typeof createSessionStore>;

let sessionScope: EffectScope | null = null;

let sharedSession: SessionStore | null = null;

function sessionStore(): SessionStore {
	if (!sharedSession) {
		sessionScope = effectScope(true);
		sessionScope.run(() => {
			sharedSession = createSessionStore();
		});
		// `run` is a no-op on a stopped scope, and a fresh detached one is never
		// stopped — but say so rather than asserting a null away.
		if (!sharedSession) {
			throw new Error('useAuth: could not build the better-auth session store');
		}
	}
	return sharedSession;
}

/**
 * Build the shared session store now, which starts its `/get-session` fetch,
 * instead of waiting for the first `useAuth()` in route middleware. Called by the
 * boot warm-up plugin (plugins/0.auth-warmup.client.ts) so the request overlaps
 * the i18n catalog load; every later `useAuth()` reuses the same store and its
 * in-flight request.
 */
export function warmAuthSession(): void {
	sessionStore();
}

/**
 * Whether this document already knows the visitor is signed in, for a page
 * that must not ask.
 *
 * Building the session store starts its `/get-session` fetch, and a public page
 * (utils/publicRoutes.ts) makes no auth request. So this reads the store only
 * when an app route built it earlier in the same document, and never builds
 * it. A visit that starts on a public page reads false, with or without a
 * session cookie: the sign-in page's guest guard sends a signed-in visitor on
 * to the app.
 */
export function useKnownSignedIn(): ComputedRef<boolean> {
	const session = sharedSession;
	return computed(() => Boolean(session?.value.data?.user));
}

export function useAuth() {
	const t = authTranslator();
	const sessionState = sessionStore();

	const sessionData = computed<SessionData>(() => sessionState.value.data ?? null);

	const status = computed<AuthStatus>(() => {
		const { data, error, isPending, isRefetching } = sessionState.value;
		if (data?.user) {
			return 'authenticated';
		}

		// A 200 that is no session (a proxy's maintenance page) confirms nothing.
		// The store keeps such a body as `data`, and `isPending` false with it.
		if (isPending || (data && isRefetching)) {
			return 'pending';
		}
		if (data) {
			return 'error';
		}

		if (error && !isSessionRefusal(error)) {
			return 'error';
		}

		return 'unauthenticated';
	});

	const isPending = computed(() => status.value === 'pending');
	const error = computed(() => toError(sessionState.value.error, t));

	const isAuthenticated = computed(() => {
		return status.value === 'authenticated';
	});

	const user = computed(() => {
		return sessionData.value?.user ?? null;
	});

	const currentSession = computed(() => {
		return sessionData.value?.session ?? null;
	});

	const activeOrganizationId = computed(() => {
		return currentSession.value?.activeOrganizationId ?? null;
	});

	const hasActiveOrganization = computed(() => {
		return !!activeOrganizationId.value;
	});

	const waitUntilReady = async (timeoutMs = READY_TIMEOUT_MS) => {
		await waitForLoaded(status, (s) => s !== 'pending', timeoutMs);

		return status.value;
	};

	/** Ask the server for the session again; a request still in flight is dropped. */
	const recheckSession = () => sessionState.value.refetch();

	const refetch = async (options: RefreshSessionOptions = {}) => {
		const maxRetries = options.force ? (options.maxRetries ?? SYNC_MAX_RETRIES) : 1;
		const intervalMs = options.intervalMs ?? SYNC_RETRY_INTERVAL_MS;

		if (options.force) {
			resetConvexAuthTokenCache();
		}

		for (let attempt = 0; attempt < maxRetries; attempt++) {
			const result = options.force
				? await authClient.getSession(freshSessionOptions)
				: await authClient.getSession();

			const resolvedSession = result.data ?? null;
			if (matchesExpectedSession(resolvedSession, options)) {
				authClient.$store.notify('$sessionSignal');
				return resolvedSession;
			}

			if (attempt < maxRetries - 1) {
				await delay(intervalMs);
			}
		}

		authClient.$store.notify('$sessionSignal');
		return sessionData.value;
	};

	const signInWithEmail = async (email: string, password: string) => {
		const result = await authClient.signIn.email({
			email,
			password,
		});

		if (result.error) {
			throw new Error(signInErrorCopy(t, result.error));
		}

		// An account with TOTP enabled answers with `{ twoFactorRedirect: true }`
		// and NO session. Syncing here would burn the full retry budget waiting
		// for a session the server is deliberately withholding, and then return
		// as if sign-in had succeeded — the caller must run the challenge and
		// come back through `completeTwoFactorSignIn`.
		if (requiresTwoFactor(result.data)) {
			return result.data;
		}

		await refetch({ force: true, expected: 'authenticated' });

		return result.data;
	};

	/**
	 * Second leg of a two-factor sign-in: redeem the challenge, then run the same
	 * forced session sync the password leg runs, so a caller cannot navigate
	 * before the Convex token cache has been reset against the new session.
	 *
	 * `method` picks the factor. A backup code is a one-shot fallback for a lost
	 * authenticator, so it is a different endpoint, not a different code format.
	 */
	const completeTwoFactorSignIn = async (input: {
		code: string;
		method?: 'totp' | 'backup-code';
	}) => {
		const result =
			input.method === 'backup-code'
				? await authClient.twoFactor.verifyBackupCode({ code: input.code })
				: await authClient.twoFactor.verifyTotp({ code: input.code });

		if (result.error) {
			// Too many wrong codes pause the account, and a right code is refused
			// too until the pause is over.
			if (result.error.status === 429) throw new Error(t('shared.authErrors.tooManyAttempts'));
			// Unlike the sibling calls above, this reads no code: every other
			// failure here is "that code was not accepted" (wrong code, spent
			// backup code, expired challenge), so one catalog message says it in
			// the user's language.
			throw new Error(t('shared.useAuth.twoFactorFailed'));
		}

		await refetch({ force: true, expected: 'authenticated' });

		return result.data;
	};

	/**
	 * `callbackURL` is where the email-confirmation link lands. A `null` token in
	 * the result means the instance withholds the session until the address is
	 * confirmed (REQUIRE_EMAIL_VERIFICATION), so there is no session to wait for.
	 */
	const signUpWithEmail = async (
		email: string,
		password: string,
		name: string,
		options: { callbackURL?: string } = {}
	) => {
		const result = await authClient.signUp.email({
			email,
			password,
			name,
			...(options.callbackURL ? { callbackURL: options.callbackURL } : {}),
		});

		if (result.error) {
			throw new Error(authErrorCopy(t, result.error, 'shared.useAuth.signUpFailed'));
		}

		if (result.data?.token) {
			await refetch({ force: true, expected: 'authenticated' });
		}

		return result.data;
	};

	/**
	 * Wait for the session STORE to show signed-out, not just the request.
	 *
	 * `refetch` resolves on its own direct `getSession` and then notifies the
	 * store, which refetches asynchronously — and BetterAuth's atom sets
	 * `isPending: current.data === null`, so while a signed-in session is being
	 * refetched the store still reports "not pending, signed in". Navigating on
	 * that stale answer starts a fight: `guest` sees a session on /auth/login and
	 * sends the user back to /dashboard, `auth` has meanwhile seen the truth and
	 * sends them forward again, and vue-router aborts the ping-pong — leaving the
	 * browser on the page it started from, signed out, with no error anywhere.
	 */
	const waitUntilSignedOut = async (timeoutMs = READY_TIMEOUT_MS) => {
		if (sessionData.value === null) return;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(finish, timeoutMs);
			const stop = watch(sessionData, (value) => {
				if (value === null) finish();
			});
			function finish() {
				clearTimeout(timer);
				stop();
				resolve();
			}
		});
	};

	const signOut = async (options: { redirectTo?: string } = {}) => {
		// Before the session ends (the server forgets the device only for its
		// owner): this browser stops showing the leaving person's notifications.
		// Bounded and best effort; a chunk that fails to load must not keep the
		// person signed in either.
		const convex = useConvex();
		try {
			const { releaseWebPushOnSignOut } = await import('~/composables/useWebPush');
			await releaseWebPushOnSignOut(convex);
		} catch {
			// Signing out matters more than releasing the device.
		}

		const result = await authClient.signOut();

		if (result.error) {
			throw new Error(authErrorCopy(t, result.error, 'shared.useAuth.signOutFailed'));
		}

		// The next boot in this browser may be someone else's: drop the
		// last-known feature flags so it starts from the shipped defaults, and
		// the Postbox rows and bodies cached on this device. Loaded on demand so
		// the IndexedDB store stays out of the boot bundle.
		clearCachedFeatureFlags();
		const { wipePostboxOfflineReadCache } =
			await import('~/composables/postbox/usePostboxOfflineCache');
		await wipePostboxOfflineReadCache();

		await refetch({ force: true, expected: 'unauthenticated' });
		await waitUntilSignedOut();

		await navigateTo(options.redirectTo ?? '/auth/login');

		return result.data;
	};

	const forgotPassword = async (email: string) => {
		const result = await authClient.requestPasswordReset({
			email,
			redirectTo: '/auth/reset-password',
		});

		if (result.error) {
			throw new Error(authErrorCopy(t, result.error, 'shared.useAuth.resetEmailFailed'), {
				cause: result.error,
			});
		}

		return result.data;
	};

	const resetPassword = async (newPassword: string, token: string) => {
		const result = await authClient.resetPassword({
			newPassword,
			token,
		});

		if (result.error) {
			throw new Error(authErrorCopy(t, result.error, 'shared.useAuth.resetPasswordFailed'));
		}

		return result.data;
	};

	return {
		sessionData,
		user,
		currentSession,
		status,
		isAuthenticated,
		isPending,
		error,
		activeOrganizationId,
		hasActiveOrganization,
		signInWithEmail,
		completeTwoFactorSignIn,
		signUpWithEmail,
		signOut,
		forgotPassword,
		resetPassword,
		refetch,
		waitUntilReady,
		recheckSession,
	};
}

// Detached scopes outlive their callers and must be stopped on hot replacement.
if (import.meta.hot) {
	import.meta.hot.dispose(() => {
		sessionScope?.stop();
		sessionScope = null;
		sharedSession = null;
	});
}
