<script setup lang="ts">
import type { NavigationItem } from '~/lib/dashboardNavigationCore';
import { ALL_INBOXES_PATH, isUnifiedFolderPath } from '~/utils/postboxAllInboxes';
import {
	BrainIcon,
	ChatCircleIcon,
	DashboardIcon,
	InboxIcon,
	ReplyAllIcon,
	RobotIcon,
	SparklesIcon,
} from '@coolicons/vue';
import { navIcon } from '~/lib/navIcons';
import { openMailboxGroupKey } from '~/composables/useShellSidebarPrefs';
import { uniqueRailLabels } from '~/utils/inboxIdentity';
import { usePostboxMailboxDropTargets } from '~/composables/postbox/usePostboxMessageDrag';
import { useSidebarMailFolders } from '~/composables/shell/useSidebarMailFolders';

/**
 * The Conversations workspace's sidebar (idea borrowed from T3 Code: the
 * sidebar lists the work, not pages). Three pinned destinations — the
 * Workbench (one tab per inbox), the Answer queue, All inboxes — then every inbox the viewer reads with its
 * latest conversations and one status each (the open one shows its folders instead), the team inbox for owners/admins,
 * chat, and the Assistant and Knowledge for every member while they are on. Collapsed (the icon rail) it keeps the pinned icons and one swatch
 * per inbox with its mark or initials, its unread count and a highlight on the
 * inbox that is open. Every inbox, folded or not, takes a message drag from a
 * Postbox list into that mailbox (`usePostboxMailboxDropTargets`).
 */
const props = defineProps<{
	collapsed: boolean;
	/** Plugin-contributed destinations for this workspace. */
	extraItems: readonly NavigationItem[];
}>();

const { t } = useI18n();
const route = useRoute();
const { isEnabled } = useFeatureFlag();
const { isAdmin, isRoleLoading } = usePermissions();
const { inboxes, hasPersonalMail } = useInboxes();
const { count: answerCount } = useAnswerQueueCount();
const { perInbox, sort, isCollapsed, toggleGroup } = useShellSidebarPrefs();
const mailboxDrop = usePostboxMailboxDropTargets();

const showTeamInbox = computed(() => isAdmin.value && isEnabled('inbox'));
const showChat = computed(() => isAdmin.value && isEnabled('chat'));
// The team inbox and chat are admin-only, and the page renders before the role
// is known. Hold their place with a skeleton instead of letting them pop in.
const showRoleSkeleton = computed(
	() => isRoleLoading.value && (isEnabled('inbox') || isEnabled('chat'))
);
// The Assistant and Knowledge are for every member (the welcome page promises
// them to all), so each is gated on its feature alone. Named with the
// navigation table's own keys, so the sidebar and ⌘K say the same word.
const tools = computed(() => [
	...(isEnabled('ai.assistant')
		? [
				{
					to: '/dashboard/assistant',
					icon: SparklesIcon,
					label: t('shared.dashboardNavigation.sections.assistant'),
					testid: 'shell-nav-assistant',
				},
			]
		: []),
	...(isEnabled('ai.knowledge')
		? [
				{
					to: '/dashboard/knowledge',
					icon: BrainIcon,
					label: t('shared.dashboardNavigation.sections.knowledge'),
					testid: 'shell-nav-knowledge',
				},
			]
		: []),
]);
const TEAM_INBOX_HREF = '/dashboard/inbox';

const pinned = computed(() => [
	{
		to: '/dashboard',
		icon: DashboardIcon,
		label: t('components.shell.nav.today'),
		exact: true,
		count: 0,
	},
	{
		to: '/dashboard/answer',
		icon: ReplyAllIcon,
		label: t('components.shell.nav.answer'),
		exact: false,
		count: answerCount.value,
	},
	// All inboxes merges the mailboxes; the team inbox has its own row below.
	...(hasPersonalMail.value
		? [
				{
					to: ALL_INBOXES_PATH,
					icon: InboxIcon,
					label: t('components.shell.nav.allInboxes'),
					exact: false,
					count: 0,
				},
			]
		: []),
]);

/** Icon-rail labels: the shortest start of each name that tells it apart. */
const railLabels = computed(() => {
	const labels = uniqueRailLabels(inboxes.value.map((inbox) => inbox.name));
	return new Map(inboxes.value.map((inbox, index) => [inbox.mailboxId, labels[index]!]));
});

// The mailbox the Postbox is showing: the one its URL names, else the shared
// selection, else the first inbox, as the Postbox resolves it. Outside the Postbox no inbox is open,
// even though the selection persists.
const { activeMailboxId } = usePostboxActiveMailbox();
const openMailboxId = computed(() => {
	if (!route.path.startsWith('/dashboard/postbox')) return null;
	// All inboxes and the unified folders show every mailbox at once; their
	// pinned row is the one lit.
	if (isUnifiedFolderPath(route.path)) return null;
	const requested = route.query['mailbox'];
	if (typeof requested === 'string') return requested;
	const known = inboxes.value.some((inbox) => inbox.mailboxId === activeMailboxId.value);
	return known ? activeMailboxId.value : (inboxes.value[0]?.mailboxId ?? null);
});

// The open mailbox unfolds in place to its folders. That fold is its own
// preference: a group kept folded for its conversations still shows folders.
const { sidebarHoldsFolders } = useSidebarMailFolders();
const showsFolders = (mailboxId: string) =>
	sidebarHoldsFolders.value && openMailboxId.value === mailboxId;
const groupKey = (mailboxId: string) =>
	showsFolders(mailboxId) ? openMailboxGroupKey(mailboxId) : `inbox:${mailboxId}`;
const showsUnifiedFolders = computed(
	() => sidebarHoldsFolders.value && isUnifiedFolderPath(route.path)
);

// Collapsed, the link's own label replaces its content, so the waiting count
// (a dot) has to be part of it to be heard.
function railPinnedLabel(item: { label: string; count: number }): string {
	return item.count > 0
		? `${item.label}, ${t('components.shell.nav.answerCount', { count: item.count }, item.count)}`
		: item.label;
}

function railInboxLabel(inbox: { name: string; unread: number }): string {
	return inbox.unread > 0
		? t('components.shell.nav.inboxUnread', { name: inbox.name, count: inbox.unread })
		: inbox.name;
}

function isActive(to: string, exact: boolean): boolean {
	// The unified folders are All inboxes' own folders, so its row stays lit there.
	if (to === ALL_INBOXES_PATH) return isUnifiedFolderPath(route.path);
	return exact ? route.path === to : route.path === to || route.path.startsWith(`${to}/`);
}
</script>

<template>
	<div class="flex flex-col gap-px">
		<UiTooltip
			v-for="item in pinned"
			:key="item.to"
			:text="props.collapsed ? item.label : undefined"
		>
			<NuxtLink
				:to="item.to"
				:aria-current="isActive(item.to, item.exact) ? 'page' : undefined"
				:aria-label="props.collapsed ? railPinnedLabel(item) : undefined"
				class="relative flex items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors"
				:class="[
					isActive(item.to, item.exact)
						? 'bg-(--surface-2-selected) text-text-primary'
						: 'text-text-secondary hover:bg-(--surface-2-hover) hover:text-text-primary',
					props.collapsed ? 'justify-center' : '',
				]"
			>
				<component
					:is="navIcon(item.icon, isActive(item.to, item.exact))"
					class="size-4.5 shrink-0"
					:class="isActive(item.to, item.exact) ? 'text-brand' : 'text-text-tertiary'"
				/>
				<span v-if="!props.collapsed" class="flex-1 truncate">{{ item.label }}</span>
				<span
					v-if="item.count > 0 && !props.collapsed"
					class="rounded-full bg-bg-surface px-1.5 text-2xs font-semibold leading-4 text-text-primary tabular-nums"
					>{{ item.count > 99 ? '99+' : item.count }}</span
				>
				<span
					v-else-if="item.count > 0"
					class="absolute right-1.5 top-1 size-2 rounded-full bg-text-primary ring-2 ring-bg-elevated"
					aria-hidden="true"
				/>
			</NuxtLink>
		</UiTooltip>

		<!-- All inboxes is the last pinned row, so its folders sit right under it. -->
		<ShellUnifiedFolders v-if="!props.collapsed && showsUnifiedFolders" />

		<template v-if="props.collapsed">
			<div class="my-2 border-t border-border-subtle" aria-hidden="true" />
			<UiTooltip v-for="inbox in inboxes" :key="inbox.mailboxId" :text="inbox.name">
				<!-- aria-current is always passed: the router marks every entry as
				     current on any Postbox inbox, because it ignores the query. -->
				<NuxtLink
					:to="`/dashboard/postbox/inbox?mailbox=${inbox.mailboxId}`"
					:aria-label="railInboxLabel(inbox)"
					:aria-current="openMailboxId === inbox.mailboxId ? 'page' : undefined"
					class="relative flex justify-center rounded-lg py-2 transition-colors"
					:class="[
						openMailboxId === inbox.mailboxId
							? 'bg-(--surface-2-selected)'
							: 'hover:bg-(--surface-2-hover)',
						{ 'pbx-drop-target': mailboxDrop.isOver(inbox.mailboxId) },
					]"
					v-on="mailboxDrop.mailbox(inbox.mailboxId)"
				>
					<InboxChip
						:name="railLabels.get(inbox.mailboxId) ?? inbox.name.charAt(0)"
						:slot="inbox.slot"
						:mark="inbox.mark"
						mark-only
						variant="plain"
						size="md"
					/>
					<span
						v-if="inbox.unread > 0"
						class="absolute -right-1 -top-0.5 min-w-4 rounded-full bg-text-primary px-1 text-center text-2xs font-semibold leading-4 text-bg-elevated tabular-nums ring-2 ring-bg-elevated"
						aria-hidden="true"
						data-testid="rail-inbox-unread"
						>{{ inbox.unread > 99 ? '99+' : inbox.unread }}</span
					>
				</NuxtLink>
			</UiTooltip>
			<UiTooltip v-if="showTeamInbox" :text="t('components.shell.teamInbox')">
				<NuxtLink
					:to="TEAM_INBOX_HREF"
					:aria-label="t('components.shell.teamInbox')"
					:aria-current="isActive(TEAM_INBOX_HREF, false) ? 'page' : undefined"
					class="flex justify-center rounded-lg py-2 hover:bg-(--surface-2-hover) hover:text-text-primary"
					:class="isActive(TEAM_INBOX_HREF, false) ? 'text-brand' : 'text-text-tertiary'"
				>
					<component :is="navIcon(RobotIcon, isActive(TEAM_INBOX_HREF, false))" class="size-4.5" />
				</NuxtLink>
			</UiTooltip>
			<UiTooltip v-if="showChat" :text="t('components.shell.chat.title')">
				<NuxtLink
					to="/dashboard/chat"
					:aria-label="t('components.shell.chat.title')"
					class="flex justify-center rounded-lg py-2 text-text-tertiary hover:bg-(--surface-2-hover) hover:text-text-primary"
				>
					<ChatCircleIcon class="size-4.5" />
				</NuxtLink>
			</UiTooltip>
			<UiTooltip v-for="tool in tools" :key="tool.to" :text="tool.label">
				<NuxtLink
					:to="tool.to"
					:aria-label="tool.label"
					:aria-current="isActive(tool.to, false) ? 'page' : undefined"
					class="flex justify-center rounded-lg py-2 hover:bg-(--surface-2-hover) hover:text-text-primary"
					:class="isActive(tool.to, false) ? 'text-brand' : 'text-text-tertiary'"
					:data-testid="tool.testid"
				>
					<component :is="navIcon(tool.icon, isActive(tool.to, false))" class="size-4.5" />
				</NuxtLink>
			</UiTooltip>
			<UiTooltip v-for="item in extraItems" :key="item.href" :text="t(item.name)">
				<NuxtLink
					:to="item.href"
					:aria-label="t(item.name)"
					class="flex justify-center rounded-lg py-2 text-text-tertiary hover:bg-(--surface-2-hover) hover:text-text-primary"
				>
					<component :is="item.icon" class="size-4.5" />
				</NuxtLink>
			</UiTooltip>
		</template>

		<template v-else>
			<!-- Fixed destinations sit with the pinned rows, above the inbox tree, which
			     grows with mail and would push them below the fold on a laptop. -->
			<NuxtLink
				v-for="tool in tools"
				:key="tool.to"
				:to="tool.to"
				:aria-current="isActive(tool.to, false) ? 'page' : undefined"
				class="flex items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors"
				:class="
					isActive(tool.to, false)
						? 'bg-(--surface-2-selected) text-text-primary'
						: 'text-text-secondary hover:bg-(--surface-2-hover) hover:text-text-primary'
				"
				:data-testid="tool.testid"
			>
				<component
					:is="navIcon(tool.icon, isActive(tool.to, false))"
					class="size-4.5 shrink-0"
					:class="isActive(tool.to, false) ? 'text-brand' : 'text-text-tertiary'"
				/>
				<span class="flex-1 truncate">{{ tool.label }}</span>
			</NuxtLink>
			<div
				v-if="inboxes.length > 0 || showTeamInbox"
				class="mt-3 flex items-center justify-between pl-2 pr-1"
			>
				<span class="text-2xs font-medium uppercase tracking-wider text-text-tertiary">{{
					t('components.shell.nav.inboxes')
				}}</span>
				<ShellSidebarOptions />
			</div>
			<ShellInboxGroup
				v-for="inbox in inboxes"
				:key="inbox.mailboxId"
				:inbox="inbox"
				:limit="perInbox"
				:sort="sort"
				:collapsed="isCollapsed(groupKey(inbox.mailboxId))"
				:is-open="showsFolders(inbox.mailboxId)"
				:drop="mailboxDrop.mailbox(inbox.mailboxId)"
				:is-drop-target="mailboxDrop.isOver(inbox.mailboxId)"
				@toggle="toggleGroup(groupKey(inbox.mailboxId))"
			/>
			<ShellTeamInboxGroup
				v-if="showTeamInbox"
				:limit="perInbox"
				:sort="sort"
				:collapsed="isCollapsed('team-inbox')"
				@toggle="toggleGroup('team-inbox')"
			/>
			<ShellChatGroup
				v-if="showChat"
				:collapsed="isCollapsed('chat')"
				@toggle="toggleGroup('chat')"
			/>
			<div
				v-if="showRoleSkeleton"
				class="mt-3 space-y-2 px-3"
				data-testid="shell-nav-role-skeleton"
			>
				<UiSkeleton class="h-3 w-20" />
				<UiSkeleton class="h-4 w-full" />
				<UiSkeleton class="h-4 w-3/4" />
			</div>
			<template v-if="extraItems.length > 0">
				<div class="mt-3 px-2 text-2xs font-medium uppercase tracking-wider text-text-tertiary">
					{{ t('components.shell.nav.more') }}
				</div>
				<NuxtLink
					v-for="item in extraItems"
					:key="item.href"
					:to="item.href"
					class="flex items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm text-text-secondary hover:bg-(--surface-2-hover) hover:text-text-primary"
				>
					<component :is="item.icon" class="size-4 text-text-tertiary" />
					<span class="truncate">{{ t(item.name) }}</span>
				</NuxtLink>
			</template>
		</template>
	</div>
</template>
