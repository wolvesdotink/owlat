<script setup lang="ts">
/**
 * ONE team inbox, as the admin roster page shows it: identity, badges, the row
 * of affordances, the member summary, and the three panels that open in place
 * (member management, history import, and external-credential repair).
 *
 * Everything here is about a SINGLE inbox. The page above owns what is true
 * ACROSS inboxes — which panel is open (only one at a time), the destructive
 * confirmation dialogs, and the mutations themselves — so this component asks
 * rather than acts: it reports intent through events and renders the state the
 * page hands back.
 */
import type { FunctionReturnType } from 'convex/server';
import { api } from '@owlat/api';
import { providerForImapHost } from '~/utils/mailAutodiscover';
import { formatNumber } from '~/utils/formatters';
import { useImportPause } from '~/composables/postbox/useMailMigration';
import {
	ArrowRightIcon,
	ChevronUpIcon,
	CloudDownloadIcon,
	DownloadIcon,
	KeyIcon,
	MailPlusIcon,
	MailsIcon,
	ReloadIcon,
	ShieldOffIcon,
	TrashIcon,
	TriangleWarningIcon,
	UsersIcon,
} from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';

const MENU_ITEM_CLASS =
	'w-full flex items-center gap-2 px-3 py-1.5 text-sm text-left hover:bg-bg-surface whitespace-nowrap';

type SharedInbox = FunctionReturnType<typeof api.mail.mailboxMembers.listShared>[number];

const props = defineProps<{
	inbox: SharedInbox;
	/** The member-management panel is the one currently open on the page. */
	expanded: boolean;
	/** The credential-repair panel is the one currently open on the page. */
	reconnecting: boolean;
	/** The history-import panel is the one currently open on the page. */
	importing: boolean;
	sealedMailEnabled: boolean;
}>();

const emit = defineEmits<{
	toggleExpanded: [];
	toggleReconnect: [];
	toggleImport: [];
	open: [];
	rotateKey: [];
	revokeKey: [];
	purge: [];
	reconnected: [];
}>();

const { t, locale } = useI18n();

// An external team inbox whose credentials stopped working (a rotated app
// password → auth_error). The credentials live off the mailbox on the shared
// external account, so `listShared` surfaces that account's status.
const hasConnectionError = computed(
	() =>
		props.inbox.kind === 'external' &&
		(props.inbox.externalStatus === 'auth_error' || props.inbox.externalStatus === 'error')
);

// Reconnect is only reachable on an ACTIVE inbox: `getSharedExternalAccount`
// (the form's prefill) and `_updateCredentialsSharedInternal` both go through
// `requireMailboxAccess`, which refuses a non-active mailbox — so offering the
// button on a suspended inbox would open an empty, formless panel. A suspended
// inbox with a broken connection is surfaced via `reconnectBlocked` instead.
const needsReconnect = computed(() => hasConnectionError.value && props.inbox.status === 'active');

// A broken connection the admin can't repair yet because the inbox is suspended:
// show the problem, but explain the block rather than dead-ending on a button.
const reconnectBlocked = computed(
	() => hasConnectionError.value && props.inbox.status !== 'active'
);

// The reconnect form's non-secret prefill (servers, username) comes from the
// linked account; only the panel that's open subscribes.
// It also carries the sync mode, so an active external inbox always subscribes.
const { data: reconnectAccount, isLoading: reconnectLoading } = useConvexQuery(
	api.mail.external.sharedInbox.getSharedExternalAccount,
	() =>
		props.reconnecting || (props.inbox.kind === 'external' && props.inbox.status === 'active')
			? { mailboxId: props.inbox._id }
			: 'skip'
);
const reconnectAccountForForm = computed(() =>
	reconnectAccount.value?.configured ? reconnectAccount.value : null
);
// Match the provider to the inbox's real IMAP host, so a Gmail team inbox is
// re-authorized the way it was connected — with Google sign-in where the
// instance has an OAuth client, rather than an app-password field Google no
// longer accepts.
const reconnectProvider = computed(() =>
	providerForImapHost(reconnectAccountForForm.value?.imapHost)
);

// A history import runs for hours on a large archive, and everyone on the
// roster sees its effects (mail appearing, search filling in) — so the roster
// row carries a one-line summary of an import in flight or one that failed,
// rather than hiding that behind the panel only the starter opened.
// `getStatusShared` soft-fails to null off a team inbox, so the line simply
// never appears where there is nothing to report.
const { data: importStatus } = useConvexQuery(api.mail.migrationShared.getStatusShared, () =>
	props.inbox.kind === 'external' ? { mailboxId: props.inbox._id } : 'skip'
);

// The import panel is reachable on an ACTIVE external inbox only — every shared
// migration entry point goes through `requireMailboxAccess`, which refuses a
// suspended mailbox. The summary line above still reports an import that was
// already running when the inbox was suspended.
const canImport = computed(
	() => props.inbox.kind === 'external' && props.inbox.status === 'active'
);

const { isPaused: importPaused, resumesAtLabel: importResumesAt } = useImportPause(
	computed(() => importStatus.value ?? null)
);

const importSummary = computed(() => {
	const status = importStatus.value;
	if (!status) return null;
	if (importPaused.value) {
		return t('dashboard.admin.team.inboxes.import.inline.paused', {
			when: importResumesAt.value,
		});
	}
	if (status.status === 'importing') {
		// Before the worker has counted the folders there is no total to show —
		// a "0 of 0" line reads as a stalled import rather than a starting one.
		return status.messagesTotal > 0
			? t('dashboard.admin.team.inboxes.import.inline.importing', {
					imported: formatNumber(status.messagesImported, locale.value),
					total: formatNumber(status.messagesTotal, locale.value),
				})
			: t('dashboard.admin.team.inboxes.import.inline.discovering');
	}
	if (status.status === 'indexing') {
		return t('dashboard.admin.team.inboxes.import.inline.indexing');
	}
	if (status.status === 'failed') {
		return t('dashboard.admin.team.inboxes.import.inline.failed');
	}
	return null;
});

const owner = computed(() => {
	const found = props.inbox.members.find((m) => m.role === 'owner');
	return found ? found.name || found.email || found.authUserId : null;
});

const AVATAR_PREVIEW_LIMIT = 5;
const avatarPreview = computed(() => props.inbox.members.slice(0, AVATAR_PREVIEW_LIMIT));

const createdOn = computed(() =>
	new Intl.DateTimeFormat(locale.value, {
		year: 'numeric',
		month: 'short',
		day: 'numeric',
	}).format(new Date(props.inbox.createdAt))
);
</script>

<template>
	<!-- No overflow clipping here: the ⋯ menu's panel is absolutely positioned
	     and would be cut off at the card's edge. The tinted panels below round
	     their own bottom corners instead. -->
	<div class="card !p-0">
		<div class="p-5">
			<!-- The action group wraps under the name on narrow widths instead of
			     squeezing the name/address block to nothing. -->
			<div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
				<div class="flex items-center gap-3 min-w-0 flex-1 basis-64">
					<UiIconBox :icon="MailsIcon" size="md" variant="surface" rounded="lg" />
					<div class="min-w-0">
						<!-- State badges sit with the name they describe, not at the head
						     of the action group, where "External" read as a button label
						     and pushed the actions onto a row of their own. -->
						<div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
							<p class="font-semibold text-text-primary truncate">
								{{ inbox.displayName || inbox.address }}
							</p>
							<span
								v-if="inbox.status === 'suspended'"
								class="text-xs px-2 py-0.5 rounded bg-warning/10 text-warning"
							>
								{{ t('dashboard.admin.team.inboxes.badges.suspended') }}
							</span>
							<span
								v-if="hasConnectionError"
								class="text-xs px-2 py-0.5 rounded bg-error/10 text-error"
								:title="inbox.externalLastError || undefined"
							>
								{{ t('dashboard.admin.team.inboxes.badges.needsAttention') }}
							</span>
							<span
								v-if="inbox.kind === 'external'"
								class="text-xs px-2 py-0.5 rounded bg-bg-surface text-text-tertiary"
							>
								{{ t('dashboard.admin.team.inboxes.badges.external') }}
							</span>
						</div>
						<p class="text-sm text-text-tertiary truncate">
							<code>{{ inbox.address }}</code>
						</p>
					</div>
				</div>
				<div class="flex flex-wrap items-center gap-2">
					<UiButton
						v-if="needsReconnect"
						variant="secondary"
						size="sm"
						:aria-expanded="reconnecting"
						@click="emit('toggleReconnect')"
					>
						<ReloadIcon class="w-4 h-4 mr-1.5" />
						{{ reconnecting ? t('common.cancel') : t('dashboard.admin.team.inboxes.reconnect') }}
					</UiButton>
					<UiTooltip :text="t('dashboard.admin.team.inboxes.openInboxTitle')">
						<UiButton variant="ghost" size="sm" @click="emit('open')">
							<ArrowRightIcon class="w-4 h-4 mr-1.5" />
							{{ t('dashboard.admin.team.inboxes.openInbox') }}
						</UiButton>
					</UiTooltip>
					<!-- Suspended inboxes are refused by `requireMailboxAccess`, so the
					     panel would open on a card that can only report an error. -->
					<UiTooltip v-if="canImport" :text="t('dashboard.admin.team.inboxes.import.actionTitle')">
						<UiButton
							variant="ghost"
							size="sm"
							data-testid="team-inbox-import-toggle"
							:aria-expanded="importing"
							@click="emit('toggleImport')"
						>
							<component :is="importing ? ChevronUpIcon : DownloadIcon" class="w-4 h-4 mr-1.5" />
							{{
								importing
									? t('dashboard.admin.team.inboxes.import.close')
									: t('dashboard.admin.team.inboxes.import.action')
							}}
						</UiButton>
					</UiTooltip>
					<UiButton
						variant="secondary"
						size="sm"
						:aria-expanded="expanded"
						@click="emit('toggleExpanded')"
					>
						<component :is="expanded ? ChevronUpIcon : UsersIcon" class="w-4 h-4 mr-1.5" />
						{{
							expanded
								? t('dashboard.admin.team.inboxes.closeMembers')
								: t('dashboard.admin.team.inboxes.manageMembers')
						}}
					</UiButton>
					<!-- The key and delete verbs are rare and two of them are destructive,
					     so they sit behind one ⋯ with words, not as adjacent icon buttons
					     told apart only by a red tint. -->
					<PostboxOverflowMenu
						v-if="sealedMailEnabled || inbox.kind === 'external'"
						data-testid="team-inbox-more"
					>
						<template #default="{ close }">
							<button
								v-if="sealedMailEnabled"
								type="button"
								role="menuitem"
								:class="MENU_ITEM_CLASS"
								@click="
									emit('rotateKey');
									close();
								"
							>
								<KeyIcon class="w-4 h-4 text-text-tertiary" />
								{{ t('dashboard.admin.team.inboxes.rotateKeyTitle') }}
							</button>
							<button
								v-if="sealedMailEnabled"
								type="button"
								role="menuitem"
								:class="[MENU_ITEM_CLASS, 'text-error']"
								@click="
									emit('revokeKey');
									close();
								"
							>
								<ShieldOffIcon class="w-4 h-4" />
								{{ t('dashboard.admin.team.inboxes.revokeKeyTitle') }}
							</button>
							<button
								v-if="inbox.kind === 'external'"
								type="button"
								role="menuitem"
								:class="[MENU_ITEM_CLASS, 'text-error']"
								@click="
									emit('purge');
									close();
								"
							>
								<TrashIcon class="w-4 h-4" />
								{{ t('dashboard.admin.team.inboxes.deleteInboxTitle') }}
							</button>
						</template>
					</PostboxOverflowMenu>
				</div>
			</div>

			<div class="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
				<!-- Member avatar stack -->
				<div class="flex items-center gap-2">
					<div class="flex -space-x-1.5">
						<UiAvatar
							v-for="m in avatarPreview"
							:key="m.authUserId"
							:name="m.name"
							:email="m.email"
							:image="m.image"
							deterministic-color
							class="ring-2 ring-bg-base rounded-full"
						/>
					</div>
					<span class="text-text-secondary">
						{{ t('dashboard.admin.team.inboxes.memberCount', inbox.memberCount)
						}}<template v-if="inbox.memberCount > AVATAR_PREVIEW_LIMIT"
							>{{ ' '
							}}{{
								t('dashboard.admin.team.inboxes.moreMembers', {
									count: inbox.memberCount - AVATAR_PREVIEW_LIMIT,
								})
							}}</template
						>
					</span>
				</div>
				<span v-if="owner" class="text-text-tertiary">
					{{ t('dashboard.admin.team.inboxes.ownedBy', { owner }) }}
				</span>
				<span class="text-text-tertiary">
					{{ t('dashboard.admin.team.inboxes.createdOn', { date: createdOn }) }}
				</span>
			</div>

			<!-- Pending invites: reserved memberships waiting on org-invite acceptance. -->
			<p
				v-if="inbox.pendingInvites.length > 0"
				class="mt-3 text-xs text-text-tertiary flex items-center gap-1.5"
			>
				<MailPlusIcon class="w-3.5 h-3.5" />
				{{
					t(
						'dashboard.admin.team.inboxes.pendingInvites',
						{
							count: inbox.pendingInvites.length,
							invitees: inbox.pendingInvites.join(', '),
						},
						inbox.pendingInvites.length
					)
				}}
			</p>

			<!-- History import, for everyone on the roster rather than just whoever
			     started it: the archive filling in is a change they will notice. -->
			<p
				v-if="importSummary"
				data-testid="team-inbox-import-summary"
				class="mt-3 text-xs text-text-tertiary flex items-center gap-1.5"
			>
				<CloudDownloadIcon class="w-3.5 h-3.5 shrink-0" />
				{{ importSummary }}
			</p>

			<PostboxMicrosoftSendPath
				v-if="inbox.kind === 'external' && reconnectAccountForForm"
				:account="reconnectAccountForForm"
				:mailbox-id="inbox._id"
				class="mt-4 pt-4 border-t border-border-subtle"
			/>

			<PostboxSyncModeToggle
				v-if="inbox.kind === 'external' && reconnectAccountForForm"
				:mode="reconnectAccountForForm.syncMode"
				:mailbox-id="inbox._id"
				class="mt-4 pt-4 border-t border-border-subtle"
			/>

			<!-- Connection is broken but the inbox is suspended, so the in-place
			     reconnect (which needs an active mailbox) isn't available yet. -->
			<p v-if="reconnectBlocked" class="mt-3 text-xs text-text-tertiary flex items-start gap-1.5">
				<TriangleWarningIcon class="w-3.5 h-3.5 mt-0.5 shrink-0" />
				<span>{{ t('dashboard.admin.team.inboxes.reconnectBlocked') }}</span>
			</p>
		</div>

		<!-- Inline member management (same panel the Postbox settings page uses). -->
		<div
			v-if="expanded"
			class="border-t border-border-subtle bg-bg-surface/40 p-5 last:rounded-b-(--radius-card)"
		>
			<PostboxTeamInboxMembersPanel :mailbox-id="inbox._id" />
		</div>

		<!-- Inline history import for this team inbox. -->
		<div
			v-if="importing"
			class="border-t border-border-subtle bg-bg-surface/40 p-5 last:rounded-b-(--radius-card)"
		>
			<PostboxTeamInboxImportCard :mailbox-id="inbox._id" :address="inbox.address" />
		</div>

		<!-- Inline credential repair: rotate the shared external account's
		     password when its connection broke (auth_error). -->
		<div
			v-if="reconnecting"
			class="border-t border-border-subtle bg-bg-surface/40 p-5 last:rounded-b-(--radius-card) space-y-4"
		>
			<div>
				<h3 class="text-base font-medium text-text-primary">
					{{ t('dashboard.admin.team.inboxes.reconnectPanel.title') }}
				</h3>
				<p class="text-sm text-text-secondary mt-1">
					{{ t('dashboard.admin.team.inboxes.reconnectPanel.description') }}
				</p>
				<!-- The server's own words are for whoever debugs the connection; the
				     description above already says what to do. -->
				<details v-if="inbox.externalLastError" class="mt-2 text-xs">
					<summary class="cursor-pointer text-text-tertiary hover:text-text-primary">
						{{ t('dashboard.admin.team.inboxes.reconnectPanel.errorDetails') }}
					</summary>
					<p class="mt-1 break-words text-error">{{ inbox.externalLastError }}</p>
				</details>
			</div>
			<!-- The form's non-secret prefill (servers, username) comes from the
			     getSharedExternalAccount subscription; show a pending state until it
			     resolves so the panel isn't briefly empty and formless. -->
			<div v-if="reconnectLoading && !reconnectAccountForForm" class="p-4 flex justify-center">
				<SpinnerIcon class="w-5 h-5 text-text-tertiary" />
			</div>
			<PostboxMailboxConnectForm
				v-else-if="reconnectAccountForForm"
				:provider="reconnectProvider"
				mode="update"
				shared
				:mailbox-id="inbox._id"
				:account="reconnectAccountForForm"
				@submitted="emit('reconnected')"
				@cancel="emit('toggleReconnect')"
			/>
		</div>
	</div>
</template>
