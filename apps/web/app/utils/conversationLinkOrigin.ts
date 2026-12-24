/**
 * The web address this instance is reached at. A module of its own because
 * every page that renders an email reads it (`useEmailTheme`), and those pages
 * must not load the clipboard and link-parsing code of `useConversationLink`.
 */
import { getActiveWorkspace, isDesktopRuntime } from '~/lib/desktop/activeWorkspace';

function httpOrigin(raw: string | null | undefined): string | null {
	if (!raw) return null;
	try {
		const url = new URL(raw);
		return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
	} catch {
		return null;
	}
}

/**
 * The origin a copied link points at. In the desktop app the page origin is the
 * webview's own (`tauri://…`), which no browser and no teammate can open, so
 * the active workspace's web address is used instead. `null` when there is no
 * HTTP(S) origin to point at: the caller reports a failed copy rather than
 * handing out a link that cannot work.
 */
export function conversationLinkOrigin(env: {
	desktop: boolean;
	workspaceSiteUrl?: string | null;
	locationOrigin: string;
}): string | null {
	return env.desktop ? httpOrigin(env.workspaceSiteUrl) : httpOrigin(env.locationOrigin);
}

/**
 * The origin links to this instance point at, read now (see
 * `conversationLinkOrigin`). The desktop workspace is fixed for a page load.
 */
export function currentConversationLinkOrigin(): string | null {
	if (import.meta.server) return null;
	return conversationLinkOrigin({
		desktop: isDesktopRuntime(),
		workspaceSiteUrl: getActiveWorkspace()?.siteUrl ?? null,
		locationOrigin: window.location.origin,
	});
}
