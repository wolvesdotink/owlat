import { useMediaQuery } from '~/composables/useMediaQuery';

/**
 * Whether the app sidebar shows the open mailbox's folders. It does on desktop
 * at full width. Collapsed to its icon strip it has no room for them, and below
 * `lg` it is a drawer of its own, so there the Postbox shows its folder rail.
 *
 * The sidebar and the Postbox both read this: exactly one folder rail is
 * mounted, because the rail also owns the search key and the folder dialogs.
 */
export function useSidebarMailFolders() {
	const isDesktopViewport = useMediaQuery('(min-width: 1024px)');
	const { effectiveCollapsed } = useSidebarState();
	return {
		sidebarHoldsFolders: computed(() => isDesktopViewport.value && !effectiveCollapsed.value),
	};
}
