<script setup lang="ts">
import type { Id } from '@owlat/api/dataModel';
import type { ContextMenuItem } from '@owlat/ui/components/ui/ContextMenu.vue';
import { isFolderRailPress } from '~/utils/fixedShortcutPresses';
import { resolveActiveShortcut } from '~/utils/shortcutScope';
import { useShortcutLabels } from '~/composables/useShortcutLabels';
import { openMailboxGroupKey } from '~/composables/useShellSidebarPrefs';
import { answerQueueHrefFor } from '~/utils/postboxReplyQueue';
import { usePostboxMessageDropTargets } from '~/composables/postbox/usePostboxMessageDrag';
import {
	CheckAllIcon,
	ChevronDoubleLeftIcon,
	ChevronDoubleRightIcon,
	FolderIcon,
	FolderPlusIcon,
	PencilIcon,
	PinOffIcon,
	ReplyIcon,
	SearchIcon,
	Slider1Icon,
	TrashIcon,
} from '@coolicons/vue';

const props = defineProps<{
	mailboxId: Id<'mailboxes'>;
	folderRole: string;
	folderId?: Id<'mailFolders'>;
	/** Ignore the persisted icon-strip collapse and render fully expanded —
	 * used by the stack-mode drawer, which must always open readable. */
	forceExpanded?: boolean;
	/** In the app sidebar, under the mailbox's own inbox row: the sidebar already
	 * names the mailbox and links the Answer queue, so the rail leaves both out,
	 * along with its section headings and empty sections. */
	nested?: boolean;
}>();

const { t } = useI18n();
const { chordLabel, chordAria } = useShortcutLabels();
/** The rail toggle's own chord, bound in `onGlobalKey` below. */
const RAIL_TOGGLE_CHORD = 'mod+shift+D';

const mailboxIdRef = computed(() => props.mailboxId);
const { systemFolders, customFolders, unreadByRole } = usePostboxFolders(mailboxIdRef);

// Spam and Trash are destination folders you rarely browse, so they live in the
// "More" group with the rest of the long tail; everything else in the system set
// is a daily click and stays at the top of the rail.
const MORE_ROLES = new Set(['spam', 'trash']);
const primaryFolders = computed(() =>
	systemFolders.value.filter((folder) => !MORE_ROLES.has(folder.role ?? ''))
);
const moreFolders = computed(() =>
	systemFolders.value.filter((folder) => MORE_ROLES.has(folder.role ?? ''))
);

// Collapsible folder rail — icon strip when collapsed. Persisted per-device.
// forceExpanded (drawer staging) wins over the saved preference.
const { collapsed: savedCollapsed, toggle: toggleRail } = usePostboxRailCollapsed();
const railCollapsed = computed(() => !props.forceExpanded && savedCollapsed.value);

// Answer queue row: the one queue, filtered to this mailbox, with a count that
// says which mailbox it covers — the sidebar's Answer queue counts every inbox,
// so a bare number here would read as a second queue that disagrees with it.
// The count subscription is shared/deduped with the inbox strip in PostboxLayout.
const { count: replyQueueCount } = usePostboxReplyQueueCount(mailboxIdRef);
const { sections: mailboxSections } = usePostboxMailbox();
const mailboxName = computed(
	() =>
		[...mailboxSections.value.personal, ...mailboxSections.value.team].find(
			(mailbox) => mailbox.mailboxId === props.mailboxId
		)?.label ?? t('components.postbox.postboxFolderRail.thisInbox')
);
const answerQueueHref = computed(() => answerQueueHrefFor(props.mailboxId));

// Folder and label CRUD are setup-time verbs, so they live in one "Manage
// folders & labels" dialog, not as hover-revealed pencils and trashcans on
// these rows; the rail keeps only ENTRY points to it (the More group, and a
// right-click on any row).
const { openManager, pendingFolderDelete, requestFolderDelete, clearFolderDelete } =
	usePostboxManageDialog();
const folderActions = usePostboxFolderActions(mailboxIdRef);

// Custom folders take dragged messages too (the system rows wire their own).
const drop = usePostboxMessageDropTargets(mailboxIdRef);

const folderBulk = usePostboxFolderBulk(mailboxIdRef);

/** Right-click on a custom-folder row. */
function folderMenuItems(folder: {
	_id: string;
	name: string;
	unseenCount: number;
	totalCount: number;
}): ContextMenuItem[] {
	return [
		{
			id: 'mark-all-read',
			label: t('components.postbox.postboxFolderActions.markAllRead'),
			icon: CheckAllIcon,
			disabled: folder.unseenCount === 0,
			run: () => void folderBulk.markAllRead(folder),
		},
		{
			id: 'rename',
			label: t('components.postbox.postboxFolderRail.renameFolder'),
			icon: PencilIcon,
			separatorBefore: true,
			run: () => openManager({ editFolderId: folder._id as Id<'mailFolders'> }),
		},
		{
			id: 'delete',
			label: t('components.postbox.postboxFolderRail.deleteFolder'),
			icon: TrashIcon,
			danger: true,
			run: () => requestFolderDelete({ _id: folder._id as Id<'mailFolders'>, name: folder.name }),
		},
		{
			id: 'new',
			label: t('components.postbox.postboxFolderRail.newFolder'),
			icon: FolderPlusIcon,
			separatorBefore: true,
			run: () => openManager({ section: 'folders', create: true }),
		},
		{
			id: 'manage',
			label: t('components.postbox.postboxLabelManager.title'),
			icon: Slider1Icon,
			run: () => openManager({ section: 'folders' }),
		},
	];
}

// Deleting the folder you are reading has to take you somewhere; the rail is
// the surface that knows which folder that is, which is why the one
// confirmation dialog lives here rather than inside the manage dialog.
async function confirmDeleteFolder() {
	const folder = pendingFolderDelete.value;
	if (folder && (await folderActions.remove(folder._id)) && props.folderId === folder._id) {
		void navigateTo('/dashboard/postbox/inbox');
	}
	clearFolderDelete();
}

// Pinned saved searches — recurring questions ("unread from Ines", "invoices
// with attachments") as rail rows. Each is a plain `?q=` link, so a pinned
// search and a bookmarked one are the same navigation.
const { pinnedSearches, setPinned } = usePostboxSavedSearches(mailboxIdRef);
const route = useRoute();
const activeSavedQuery = computed(() =>
	route.path === '/dashboard/postbox/search' ? String(route.query['q'] ?? '') : ''
);

// The open label view, so the tree can reveal (and mark) its branch.
const activeLabelId = computed(() =>
	route.path.startsWith('/dashboard/postbox/label/') ? String(route.params['labelId'] ?? '') : ''
);

// Search entry point: the app-wide overlay, opened in Mail scope. The rail used
// to host its own box with its own grammar and its own history; there is now one
// search, and `/` reaches it here exactly as it reached the box before.
const { open: openCommandPalette } = useCommandPalette();
const { toggleHidden: toggleShellNavigation } = useSidebarState();
const { toggleGroup } = useShellSidebarPrefs();

function onGlobalKey(event: KeyboardEvent) {
	// A press something nearer claimed (a remapped shortcut) does one thing.
	if (event.defaultPrevented) return;
	// Cmd/Ctrl+Shift+D folds the folders away: under the inbox in the app
	// sidebar, or the rail between full width and the icon strip. Works regardless of focus so it's reachable from anywhere.
	if (isFolderRailPress(event)) {
		event.preventDefault();
		if (props.nested) toggleGroup(openMailboxGroupKey(props.mailboxId));
		else if (props.forceExpanded) toggleShellNavigation();
		else toggleRail();
		return;
	}
	// `postbox.search` through the registry, not a literal '/': the settings
	// card offers this key for remapping, so the handler has to honour it.
	if (resolveActiveShortcut(event, ['postbox']) !== 'postbox.search') return;
	const el = event.target as HTMLElement | null;
	if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) {
		return;
	}
	event.preventDefault();
	openCommandPalette({ scope: 'mail' });
}

onMounted(() => {
	// oxlint-disable-next-line owlat/no-raw-keydown-listener -- resolves postbox.search through the registry; the chord is postbox.toggleRail
	window.addEventListener('keydown', onGlobalKey);
});
onBeforeUnmount(() => window.removeEventListener('keydown', onGlobalKey));
</script>

<template>
	<!-- Pane 1: folder rail — collapses to a ~48px icon strip (Cmd/Ctrl+Shift+D
	     or the chevron at the bottom). Every row here is navigation: no folder
	     or label CRUD, no search box. Search is the app-wide overlay, on `/` and
	     Cmd/Ctrl+K; CRUD is the "Manage folders & labels" dialog, reachable from
	     "More" and from a right-click on any folder or label row. -->
	<component
		:is="nested ? 'div' : 'aside'"
		class="flex flex-col"
		:class="
			nested
				? 'gap-0.5 pl-5 pb-1'
				: [
						'border-r border-border-subtle bg-bg-elevated',
						railCollapsed ? 'w-12 p-2 gap-1.5 items-center' : 'w-56 p-3 gap-2',
					]
		"
	>
		<!-- Identity. The mailbox switcher is a single small chip and renders
		     nothing at all for a lone personal mailbox — a chip offering one
		     choice is chrome. Compose is the top bar's (and the phone tab bar's)
		     one create button, so the rail no longer carries a second one. -->
		<PostboxMailboxSwitcher v-if="!nested" :mailbox-id="mailboxId" :collapsed="railCollapsed" />

		<PostboxFolderList
			:mailbox-id="mailboxId"
			:folders="primaryFolders"
			:unread-counts="unreadByRole"
			:active-folder="folderRole"
			:collapsed="railCollapsed"
		/>

		<!-- Answer queue — mail in this mailbox waiting on a reply. It opens the
		     one Answer queue filtered to this mailbox, and its count names the
		     mailbox so it cannot be mistaken for the all-inbox count. -->
		<PostboxRailLink
			v-if="!nested"
			:to="answerQueueHref"
			:icon="ReplyIcon"
			:label="t('components.postbox.postboxFolderRail.replyQueue')"
			:collapsed="railCollapsed"
			:count="replyQueueCount"
			:count-text="
				t(
					'components.postbox.postboxFolderRail.replyQueueScopedCount',
					{ count: replyQueueCount, name: mailboxName },
					replyQueueCount
				)
			"
			:count-label="
				t(
					'components.postbox.postboxFolderRail.replyQueueAriaLabel',
					{ count: replyQueueCount, name: mailboxName },
					replyQueueCount
				)
			"
		/>

		<!-- Custom folders (no role; user-created or custom IMAP folders).
		     Expanded-only, and navigation only — right-click for the verbs. -->
		<div v-if="nested ? customFolders.length > 0 : !railCollapsed" :class="{ 'mt-3': !nested }">
			<header v-if="!nested" class="flex items-center mb-1 px-2">
				<h3 class="text-2xs font-medium uppercase tracking-wider text-text-tertiary">
					{{ t('components.postbox.postboxFolderRail.foldersHeading') }}
				</h3>
			</header>
			<ul class="flex flex-col gap-0.5">
				<UiContextMenu
					v-for="folder in customFolders"
					:key="folder._id"
					:items="folderMenuItems(folder)"
				>
					<template #default="{ onContextmenu, onKeydown }">
						<li class="flex items-center" @contextmenu="onContextmenu" @keydown="onKeydown">
							<NuxtLink
								:to="`/dashboard/postbox/${folder._id}`"
								class="flex-1 flex items-center gap-2 px-2.5 py-1.5 rounded text-sm hover:bg-bg-surface min-w-0"
								:aria-current="folderId === folder._id ? 'page' : undefined"
								:class="{
									'bg-bg-surface text-brand': folderId === folder._id,
									'pbx-drop-target': drop.isOverFolder(folder._id),
								}"
								v-on="drop.folder(folder)"
							>
								<FolderIcon class="w-4 h-4 flex-shrink-0" />
								<span class="truncate">{{ folder.name }}</span>
							</NuxtLink>
						</li>
					</template>
				</UiContextMenu>
				<li v-if="customFolders.length === 0" class="text-xs text-text-tertiary px-2 py-1">
					{{ t('components.postbox.postboxFolderRail.noCustomFolders') }}
				</li>
			</ul>
		</div>

		<!-- Pinned saved searches. Expanded-only, and rendered only once something
		     is pinned: an empty section would be a permanent unexplained heading
		     in a rail that is already dense. -->
		<div v-if="!railCollapsed && pinnedSearches.length > 0" :class="{ 'mt-3': !nested }">
			<header v-if="!nested" class="flex items-center justify-between mb-1 px-2">
				<h3 class="text-2xs font-medium uppercase tracking-wider text-text-tertiary">
					{{ t('components.postbox.postboxFolderRail.pinnedSearchesHeading') }}
				</h3>
			</header>
			<ul class="flex flex-col gap-0.5">
				<li v-for="saved in pinnedSearches" :key="saved._id" class="group flex items-center">
					<UiTooltip :text="saved.rawQuery">
						<NuxtLink
							:to="savedSearchPath(saved.rawQuery)"
							class="flex-1 flex items-center gap-2 px-2.5 py-1.5 rounded text-sm hover:bg-bg-surface min-w-0"
							:aria-current="activeSavedQuery === saved.rawQuery ? 'page' : undefined"
							:class="{ 'bg-bg-surface text-brand': activeSavedQuery === saved.rawQuery }"
						>
							<SearchIcon class="w-4 h-4 flex-shrink-0" />
							<span class="truncate">{{ saved.name }}</span>
						</NuxtLink>
					</UiTooltip>
					<UiTooltip :text="t('components.postbox.postboxFolderRail.unpinSearch')">
						<button
							type="button"
							class="opacity-0 group-hover:opacity-100 focus:opacity-100 pointer-coarse:opacity-100 pointer-coarse:p-2.5 p-1 text-text-tertiary hover:text-text-primary"
							:aria-label="
								t('components.postbox.postboxFolderRail.unpinSearchAriaLabel', { name: saved.name })
							"
							@click="setPinned(saved._id, false)"
						>
							<PinOffIcon class="w-3 h-3" />
						</button>
					</UiTooltip>
				</li>
			</ul>
		</div>

		<!-- Labels, as navigation. Creating, renaming, recolouring, reordering and
		     deleting them all happen in the manage dialog; a right-click on a row
		     is the shortcut there. -->
		<div v-if="!railCollapsed" :class="{ 'mt-3': !nested }">
			<header v-if="!nested" class="flex items-center mb-1 px-2">
				<h3 class="text-2xs font-medium uppercase tracking-wider text-text-tertiary">
					{{ t('components.postbox.postboxFolderRail.labelsHeading') }}
				</h3>
			</header>
			<PostboxLabelTree
				:mailbox-id="mailboxId"
				:active-label-id="activeLabelId"
				:hide-empty="nested"
			/>
		</div>

		<!-- The long tail: Spam, Trash, Snoozed, Files, Subscriptions, Contacts,
		     Import, Settings, and the manage surface. -->
		<PostboxRailMoreGroup
			:class="{ 'mt-3': !nested }"
			:mailbox-id="mailboxId"
			:collapsed="railCollapsed"
			:folders="moreFolders"
			:folder-role="folderRole"
		/>

		<!-- Standalone rails may collapse; a rail hosted by the shell stays readable. -->
		<UiTooltip
			v-if="!forceExpanded"
			:text="
				railCollapsed
					? t('components.postbox.postboxFolderRail.expandSidebar')
					: t('components.postbox.postboxFolderRail.collapseSidebar')
			"
			:shortcut="chordLabel(RAIL_TOGGLE_CHORD)"
		>
			<button
				type="button"
				class="mt-auto flex items-center justify-center rounded text-text-tertiary hover:text-text-primary hover:bg-bg-surface"
				:class="railCollapsed ? 'w-9 h-9' : 'w-full gap-1.5 px-2.5 py-1.5 text-xs'"
				:aria-label="
					railCollapsed
						? t('components.postbox.postboxFolderRail.expandSidebar')
						: t('components.postbox.postboxFolderRail.collapseSidebar')
				"
				:aria-keyshortcuts="chordAria(RAIL_TOGGLE_CHORD)"
				:aria-pressed="railCollapsed"
				@click="toggleRail"
			>
				<component
					:is="railCollapsed ? ChevronDoubleRightIcon : ChevronDoubleLeftIcon"
					class="w-4 h-4"
				/>
				<span v-if="!railCollapsed">{{ t('components.postbox.postboxFolderRail.collapse') }}</span>
			</button>
		</UiTooltip>
	</component>

	<UiConfirmationDialog
		:open="!!pendingFolderDelete"
		variant="danger"
		:title="t('components.postbox.postboxFolderRail.deleteFolder')"
		:description="
			t('components.postbox.postboxFolderRail.deleteFolderDescription', {
				name: pendingFolderDelete?.name ?? '',
			})
		"
		:confirm-text="t('components.postbox.postboxFolderRail.deleteFolder')"
		@update:open="
			(v: boolean) => {
				if (!v) clearFolderDelete();
			}
		"
		@confirm="confirmDeleteFolder"
	/>

	<PostboxLabelManager :mailbox-id="mailboxId" />
</template>
