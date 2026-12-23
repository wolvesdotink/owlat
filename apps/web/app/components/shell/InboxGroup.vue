<script setup lang="ts">
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import type { InboxIdentity } from '~/utils/inboxIdentity';
import {
	CONVERSATION_STATUS_LABEL,
	CONVERSATION_STATUS_PRIORITY,
	type ConversationStatus,
} from '~/utils/conversationStatus';
import type { SidebarThreadSort } from '~/composables/useShellSidebarPrefs';
import { ChevronDownIcon, PlusIcon } from '@coolicons/vue';

/**
 * One inbox in the Conversations sidebar: a header (chip, most urgent status,
 * "+" to write from this inbox) and its latest conversations, each with one
 * status. "Show more" carries the most urgent status that did not fit, so
 * nothing urgent hides behind the fold. Collapsing keeps the header's dot.
 * While its mailbox is open (`isOpen`) the group shows the mailbox's folders
 * instead: the conversations are in the list beside it.
 * The header takes a message drag from a Postbox list (`drop`, from
 * `usePostboxMailboxDropTargets`), moving the rows into this inbox.
 */
const props = defineProps<{
	inbox: InboxIdentity<Id<'mailboxes'>>;
	limit: number;
	sort: SidebarThreadSort;
	collapsed: boolean;
	drop?: Record<string, (event: DragEvent) => void>;
	isDropTarget?: boolean;
	isOpen?: boolean;
}>();
const emit = defineEmits<{ toggle: [] }>();

const { t } = useI18n();
const route = useRoute();

// keepPreviousData: collapsing, expanding or changing the per-inbox count keeps
// the rows and the status dot until the new list lands, instead of blinking
// them out. Each group is keyed by its mailbox, so the rows never cross inboxes.
const { data } = useConvexQuery(
	api.today.mailbox.sidebarThreads,
	() => ({
		mailboxId: props.inbox.mailboxId,
		limit: props.collapsed || props.isOpen ? 0 : props.limit,
	}),
	{ keepPreviousData: true }
);

const rows = computed(() => {
	const threads = [...(data.value?.threads ?? [])];
	if (props.sort === 'priority') {
		const rank = (s: ConversationStatus | null) =>
			s === null ? CONVERSATION_STATUS_PRIORITY.length : CONVERSATION_STATUS_PRIORITY.indexOf(s);
		threads.sort((a, b) => rank(a.status) - rank(b.status) || b.lastMessageAt - a.lastMessageAt);
	}
	return threads;
});

const inboxHref = computed(() => `/dashboard/postbox/inbox?mailbox=${props.inbox.mailboxId}`);
const composeHref = computed(() => `/compose?mailbox=${props.inbox.mailboxId}`);

const activeMessageId = computed(() => {
	const match = /^\/dashboard\/postbox\/[^/]+\/([^/?#]+)/.exec(route.path);
	return match?.[1] ?? null;
});

/** "Team, 3 unread, Needs you": the same start as the entry on the icon strip. */
const headerLabel = computed(() => {
	const { name, unread } = props.inbox;
	const label = unread > 0 ? t('components.shell.nav.inboxUnread', { name, count: unread }) : name;
	const status = data.value?.groupStatus;
	return status ? `${label}, ${t(CONVERSATION_STATUS_LABEL[status])}` : label;
});

const moreCount = computed(() =>
	Math.max(0, props.inbox.unread - rows.value.filter((r) => r.isUnread).length)
);
</script>

<template>
	<div class="mt-0.5">
		<div
			class="group/inbox flex items-center gap-1 rounded-md pr-1 hover:bg-(--surface-2-hover)"
			:class="{ 'pbx-drop-target': isDropTarget }"
			v-on="drop ?? {}"
		>
			<button
				type="button"
				class="flex size-6 shrink-0 items-center justify-center rounded text-text-tertiary hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand pointer-coarse:size-11"
				:aria-expanded="!collapsed"
				:aria-label="
					t(
						`components.shell.inboxGroup.${collapsed ? 'expand' : 'collapse'}${isOpen ? 'Folders' : ''}`,
						{
							name: inbox.name,
						}
					)
				"
				@click="emit('toggle')"
			>
				<ChevronDownIcon
					class="size-3 transition-transform duration-(--motion-fast)"
					:class="collapsed ? '-rotate-90' : ''"
				/>
			</button>
			<UiTooltip :text="inbox.address">
				<NuxtLink
					:to="inboxHref"
					:aria-label="headerLabel"
					class="flex min-w-0 flex-1 items-center gap-2 py-1 pointer-coarse:min-h-11"
				>
					<InboxChip
						:name="inbox.name"
						:slot="inbox.slot"
						:mark="inbox.mark"
						variant="plain"
						size="md"
					/>
					<ShellStatusPill v-if="data?.groupStatus" :status="data.groupStatus" dot-only />
					<span
						v-if="inbox.unread > 0 && (!isOpen || collapsed)"
						class="ml-auto text-2xs tabular-nums text-text-tertiary"
						>{{ inbox.unread > 99 ? '99+' : inbox.unread }}</span
					>
				</NuxtLink>
			</UiTooltip>
			<UiTooltip :text="t('components.shell.inboxGroup.compose', { name: inbox.name })">
				<NuxtLink
					:to="composeHref"
					class="flex size-6 shrink-0 items-center justify-center rounded text-text-tertiary opacity-0 transition-opacity hover:text-text-primary focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand group-hover/inbox:opacity-100 max-lg:opacity-100 pointer-coarse:size-11 pointer-coarse:opacity-100"
					:aria-label="t('components.shell.inboxGroup.compose', { name: inbox.name })"
				>
					<PlusIcon class="size-3.5" />
				</NuxtLink>
			</UiTooltip>
		</div>

		<!-- Folded, the rail stays mounted: it owns the search key and the folder
		     dialogs. -->
		<ShellMailboxFolders v-if="isOpen" v-show="!collapsed" :mailbox-id="inbox.mailboxId" />
		<div v-else-if="!collapsed" class="mt-px space-y-px">
			<ShellThreadRow
				v-for="row in rows"
				:key="row.threadId"
				:to="
					row.latestMessageId
						? `/dashboard/postbox/inbox/${row.latestMessageId}?mailbox=${inbox.mailboxId}`
						: inboxHref
				"
				:jump-key="`mail:${row.threadId}`"
				:title="row.subject || t('components.shell.noSubject')"
				:meta="formatCompactRelativeTime(row.lastMessageAt)"
				:status="row.status"
				:is-unread="row.isUnread"
				:is-active="row.latestMessageId !== null && activeMessageId === row.latestMessageId"
				indented
			/>
			<NuxtLink
				v-if="limit > 0 && (moreCount > 0 || data?.hiddenStatus)"
				:to="inboxHref"
				class="flex items-center gap-2 rounded-md py-1 pl-7 pr-2 text-2xs text-text-tertiary hover:bg-(--surface-2-hover) hover:text-text-primary"
			>
				<span>{{
					moreCount > 0
						? t('components.shell.inboxGroup.moreUnread', { count: moreCount }, moreCount)
						: t('components.shell.inboxGroup.showMore')
				}}</span>
				<ShellStatusPill v-if="data?.hiddenStatus" :status="data.hiddenStatus" />
			</NuxtLink>
		</div>
	</div>
</template>
