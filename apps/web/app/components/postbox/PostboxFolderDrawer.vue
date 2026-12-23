<script setup lang="ts">
import type { Id } from '@owlat/api/dataModel';
import { useEscapeLayer } from '@owlat/ui/composables/useEscapeLayer';
import { useModalFocus } from '@owlat/ui/composables/useModalFocus';
import { useSidebarMailFolders } from '~/composables/shell/useSidebarMailFolders';

// Pane 1's responsive shell: an off-canvas drawer below lg (same pattern as the
// dashboard shell's mobile sidebar). At lg+ the folders are in the app sidebar,
// and this is a static column only while that sidebar is an icon strip. The rail itself is
// unchanged — this only decides where it sits. The default slot replaces the
// mailbox's folder rail (All inboxes puts its inbox list there).
const props = defineProps<{
	mailboxId?: Id<'mailboxes'>;
	folderRole?: string;
	folderId?: Id<'mailFolders'>;
	open: boolean;
	/** Zen mode: no static column at lg+; below lg the drawer still opens. */
	zen?: boolean;
}>();

const { t } = useI18n();
const { sidebarHoldsFolders } = useSidebarMailFolders();

const emit = defineEmits<{ 'update:open': [value: boolean] }>();

// Off-canvas is a transform, not an unmount, so the rail's links and controls
// would otherwise stay in the tab order and the accessibility tree while the
// drawer is closed. (The dashboard shell also inerts its sidebar, but only for
// the desktop auto-hide/focus-mode state — its mobile drawer is not covered, so
// this needs its own viewport check rather than the shell's condition.)
const isDesktopViewport = useMediaQuery('(min-width: 1024px)');
const isOffCanvas = computed(() => !isDesktopViewport.value && !props.open);
// Below lg the open drawer covers the list and reader behind its scrim, so it
// is a modal: focus moves into it, stays there, and goes back to the opener on
// close. Either way the open drawer is one layer of the shared Escape stack,
// above Zen mode.
const isOverlay = computed(() => !isDesktopViewport.value && props.open);
const panelEl = ref<HTMLElement | null>(null);
const close = () => emit('update:open', false);
useModalFocus(panelEl, isOverlay, close);
useEscapeLayer(() => props.open && !isOverlay.value, close);
</script>

<template>
	<Transition
		enter-active-class="transition-opacity duration-(--motion-moderate)"
		enter-from-class="opacity-0"
		enter-to-class="opacity-100"
		leave-active-class="transition-opacity duration-(--motion-moderate-exit)"
		leave-from-class="opacity-100"
		leave-to-class="opacity-0"
	>
		<div v-if="open" class="fixed inset-0 bg-scrim/50 z-40 lg:hidden" @click="close" />
	</Transition>

	<DashboardNavigationPortal
		v-if="!sidebarHoldsFolders"
		:title="t('shell.dashboard.mailNavigation')"
		inline
	>
		<div
			ref="panelEl"
			:role="isOverlay ? 'dialog' : undefined"
			:aria-modal="isOverlay ? 'true' : undefined"
			:aria-label="isOverlay ? t('shell.dashboard.mailNavigation') : undefined"
			class="fixed top-0 left-0 z-50 h-full flex transition-transform pt-[env(safe-area-inset-top)] lg:pt-0 lg:static lg:z-auto lg:h-auto lg:translate-x-0 lg:transition-none"
			:class="[
				open
					? 'translate-x-0 duration-(--motion-moderate)'
					: '-translate-x-full duration-(--motion-moderate-exit)',
				zen && !open ? 'lg:hidden' : '',
			]"
			:inert="isOffCanvas ? true : undefined"
		>
			<!-- Below lg the rail IS the drawer: it was opened deliberately and there
		     is no adjacent content to make room for, so the saved collapsed
		     preference (a desktop space tradeoff) must not turn it into an icon
		     strip. At lg+ the drawer is a static column and the preference wins. -->
			<slot>
				<PostboxFolderRail
					v-if="mailboxId"
					:mailbox-id="mailboxId"
					:folder-role="folderRole ?? ''"
					:folder-id="folderId"
					:force-expanded="true"
				/>
			</slot>
		</div>
	</DashboardNavigationPortal>
</template>
