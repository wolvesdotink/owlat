/**
 * Holding a navigation while nobody knows whether the visitor is signed in.
 *
 * "The server says there is no session" and "the server did not answer" are
 * different states, and only the first one leads to sign-in. For the second, a
 * route guard marks the navigation as held and lets it finish, so the address
 * bar keeps the page the person wanted. app.vue renders ShellSessionHold in
 * place of the layout and the page of a held route, so nothing protected is
 * set up and none of its queries run; that screen repeats the navigation once
 * the session is known, and the guards decide again.
 *
 * The mark lives on the route's own `meta`, which vue-router builds anew for
 * every navigation: leaving the route or repeating it drops the mark.
 */
import type { RouteLocationNormalized } from 'vue-router';

declare module 'vue-router' {
	interface RouteMeta {
		/** A guard could not find out whether the visitor is signed in. */
		awaitingSession?: boolean;
	}
}

/**
 * Whether an auth error is the server turning the session away. Every other
 * failure (no response, a timeout, a 5xx, a 404 from a backend that is still
 * being deployed, a 429) says nothing about the session.
 */
export function isSessionRefusal(error: { status?: number }): boolean {
	return error.status === 401 || error.status === 403;
}

export function holdForSession(to: RouteLocationNormalized): void {
	to.meta.awaitingSession = true;
}

/**
 * Wait for the session and say whether the guard may decide on it. `false`
 * means the navigation is held: the guard returns without deciding. Once one
 * guard of a navigation held it, the later ones neither wait again nor let it
 * through on an answer the earlier ones did not see.
 */
export async function isSessionKnown(to: RouteLocationNormalized): Promise<boolean> {
	if (to.meta.awaitingSession) return false;
	const status = await useAuth().waitUntilReady();
	if (status === 'authenticated' || status === 'unauthenticated') return true;
	holdForSession(to);
	return false;
}
