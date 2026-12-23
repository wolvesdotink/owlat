<script setup lang="ts">
import { useModalFocus } from '@owlat/ui/composables/useModalFocus';
/**
 * Everything this mailbox knows about one correspondent, as a slide-over from
 * the reader's sender line (plan idea 45).
 *
 * The backend has held VIP, screener state, authentication verdicts and the
 * whole correspondence history per sender for a long time; there was nowhere to
 * see any of it together, and clicking a sender did nothing. This panel is that
 * place: recent threads, shared attachments, the two triage toggles, pinned-key
 * state, one honest line about how their mail authenticates, and a way out into
 * a full `from:` search.
 *
 * Reads are per-surface on purpose rather than one god-query. Each already
 * exists with its own authorization story — the profile and attachment index
 * are mailbox-scoped soft-auth reads, key status is an authed org-member read
 * — and stacking them behind one new endpoint would mean re-deciding all three.
 *
 * Every panel is fail-soft: a read that returns nothing renders nothing, and
 * the panel never invents a fact it did not get an answer for.
 */
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import { useLocalized } from '~/composables/useLocalized';
import { extractEmailAddress } from '~/utils/emailAddress';
import { formatDateTime } from '~/utils/formatters';
import {
	senderAuthLine,
	senderAuthTone,
	senderCountLine,
	senderSearchLink,
} from '~/utils/postboxSenderProfile';
import {
	CloseIcon,
	CrownIcon,
	LockIcon,
	PaperclipIcon,
	SearchIcon,
	UserCheckCornerIcon,
} from '@coolicons/vue';

const props = defineProps<{
	open: boolean;
	mailboxId: string;
	/** The From line as displayed; the address is extracted from it. */
	fromAddress: string;
	fromName?: string | null;
}>();

const emit = defineEmits<{ 'update:open': [value: boolean] }>();

const dialogEl = ref<HTMLElement | null>(null);
useModalFocus(dialogEl, () => props.open, close);

const { t } = useI18n();
const localized = useLocalized();
const { isEnabled: isFeatureEnabled } = useFeatureFlag();

const email = computed(() => extractEmailAddress(props.fromAddress));
// Everything below is skipped while the panel is closed: a reader with twenty
// collapsed messages must not open twenty subscriptions nobody is looking at.
const scope = computed(() =>
	props.open && email.value.includes('@')
		? { mailboxId: props.mailboxId as Id<'mailboxes'>, email: email.value }
		: ('skip' as const)
);

const {
	data: profile,
	isLoading: profileLoading,
	error: profileError,
	refetch: refetchProfile,
} = useConvexQuery(api.mail.senderProfile.profile, () => scope.value);
const { data: files } = useConvexQuery(api.mail.mailbox.attachments.list, () =>
	scope.value === 'skip'
		? ('skip' as const)
		: { mailboxId: scope.value.mailboxId, fromAddress: scope.value.email, limit: 6 }
);
// Pinned-key state is only a fact when Sealed Mail is on; asking otherwise
// would render an empty trust row on every deployment that does not seal.
const { data: keyStatus } = useConvexQuery(api.e2ee.recipientKeys.getRecipientKeyStatus, () =>
	props.open && isFeatureEnabled('sealedMail') && email.value.includes('@')
		? { address: email.value }
		: ('skip' as const)
);

const { isVip, canAccept, isAccepted, toggleVip, acceptSender, busy } = usePostboxSenderState({
	mailboxId: () => props.mailboxId,
	email,
	enabled: () => props.open,
});
const isKeyPinned = computed(
	() => keyStatus.value != null && keyStatus.value.outcome !== 'notFound'
);

const authLine = computed(() =>
	profile.value ? senderAuthLine(profile.value.auth) : { key: '', params: undefined }
);
const authTone = computed(() => (profile.value ? senderAuthTone(profile.value.auth) : 'muted'));
const countLine = computed(() =>
	profile.value
		? senderCountLine(profile.value.messageCount, profile.value.isCountCapped)
		: { key: '', params: undefined }
);
const searchLink = computed(() => senderSearchLink(email.value));

function close() {
	emit('update:open', false);
}
</script>

<template>
	<Teleport to="body">
		<Transition
			enter-active-class="transition-opacity duration-(--motion-moderate)"
			enter-from-class="opacity-0"
			leave-active-class="transition-opacity duration-(--motion-moderate-exit)"
			leave-to-class="opacity-0"
		>
			<div v-if="open" class="fixed inset-0 z-(--z-modal) bg-scrim/50" @click="close" />
		</Transition>
		<Transition
			enter-active-class="transition-transform duration-(--motion-moderate)"
			enter-from-class="translate-x-full"
			leave-active-class="transition-transform duration-(--motion-moderate-exit)"
			leave-to-class="translate-x-full"
		>
			<aside
				v-if="open"
				class="fixed top-0 right-0 z-(--z-modal) flex h-full w-full max-w-md flex-col overflow-y-auto border-l border-border-subtle bg-bg-elevated"
				ref="dialogEl"
				tabindex="-1"
				role="dialog"
				aria-modal="true"
				:aria-label="t('components.postbox.postboxSenderProfile.title')"
				data-testid="sender-profile"
			>
				<header class="flex items-start gap-3 border-b border-border-subtle p-4">
					<UiAvatar
						:name="fromName ?? profile?.displayName ?? ''"
						:email="email"
						deterministic-color
						size="lg"
						aria-hidden="true"
					/>
					<div class="min-w-0 flex-1">
						<p class="truncate font-medium text-text-primary">
							{{ fromName || profile?.displayName || email }}
						</p>
						<p class="truncate text-xs text-text-tertiary">{{ email }}</p>
						<p class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
							<span
								:class="{
									'text-success': authTone === 'good',
									'text-warning': authTone === 'warn',
									'text-text-tertiary': authTone === 'muted',
								}"
							>
								{{ authLine.key ? localized(authLine) : '' }}
							</span>
							<span v-if="countLine.key" class="text-text-tertiary">
								{{ localized(countLine) }}
							</span>
						</p>
					</div>
					<button
						type="button"
						class="-m-1.5 rounded p-1.5 text-text-tertiary hover:bg-bg-surface hover:text-text-primary inline-flex items-center justify-center pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						:aria-label="t('common.close')"
						@click="close"
					>
						<CloseIcon class="h-4 w-4" />
					</button>
				</header>

				<div class="space-y-4 p-4">
					<div class="flex flex-wrap items-center gap-2">
						<UiButton
							size="sm"
							:variant="isVip ? 'primary' : 'outline'"
							type="button"
							:disabled="busy"
							:aria-pressed="isVip"
							@click="toggleVip"
						>
							<CrownIcon class="mr-1.5 h-3.5 w-3.5" />
							{{
								isVip
									? t('components.postbox.postboxSenderControls.removeVip')
									: t('components.postbox.postboxSenderControls.markVip')
							}}
						</UiButton>
						<!-- Accepting is one-way and only means anything while the screener
						     holds this sender back; a sender it lets through gets a state,
						     not a button. -->
						<UiButton
							v-if="canAccept"
							size="sm"
							variant="outline"
							type="button"
							:disabled="busy"
							@click="acceptSender"
						>
							<UserCheckCornerIcon class="mr-1.5 h-3.5 w-3.5" />
							{{ t('components.postbox.postboxSenderControls.accept') }}
						</UiButton>
						<span
							v-else-if="isAccepted"
							class="text-xs text-text-tertiary"
							data-testid="sender-screener-accepted"
						>
							{{ t('components.postbox.postboxSenderProfile.screenerAccepted') }}
						</span>
						<span v-if="isKeyPinned" class="flex items-center gap-1 text-xs text-success">
							<LockIcon class="h-3.5 w-3.5" />
							{{ t('components.postbox.postboxSenderProfile.keyPinned') }}
						</span>
					</div>

					<!-- The history is the panel's body: a placeholder of its shape while
					     it loads (so the sections do not push in), and a retry when the
					     read failed rather than a blank that reads as "no history". -->
					<div
						v-if="profile === undefined && profileLoading"
						class="space-y-2"
						role="status"
						data-testid="sender-profile-loading"
					>
						<span class="sr-only">{{ t('common.loading') }}</span>
						<UiSkeleton class="h-3 w-28" />
						<UiSkeleton v-for="n in 3" :key="n" class="h-9 w-full" />
					</div>
					<UiQueryBoundary
						v-else-if="profileError && profile === undefined"
						:error="profileError"
						@retry="refetchProfile"
					/>
					<section v-else-if="profile?.threads.length">
						<h3 class="mb-1.5 text-2xs font-medium tracking-wider text-text-tertiary uppercase">
							{{ t('components.postbox.postboxSenderProfile.recentThreads') }}
						</h3>
						<ul class="divide-y divide-border-subtle rounded border border-border-subtle">
							<li v-for="thread in profile.threads" :key="thread.messageId">
								<NuxtLink
									:to="`/dashboard/postbox/${thread.folderParam}/${thread.messageId}`"
									class="flex items-baseline gap-2 px-3 py-2 hover:bg-bg-surface"
									@click="close"
								>
									<span
										class="min-w-0 flex-1 truncate text-sm"
										:class="
											thread.isUnread ? 'font-medium text-text-primary' : 'text-text-secondary'
										"
									>
										{{ thread.subject || t('components.postbox.postboxSenderProfile.noSubject') }}
									</span>
									<span class="shrink-0 text-xs text-text-tertiary tabular-nums">
										{{ formatDateTime(thread.receivedAt) }}
									</span>
								</NuxtLink>
							</li>
						</ul>
					</section>

					<section v-if="files?.files.length">
						<h3 class="mb-1.5 text-2xs font-medium tracking-wider text-text-tertiary uppercase">
							{{ t('components.postbox.postboxSenderProfile.sharedFiles') }}
						</h3>
						<ul class="divide-y divide-border-subtle rounded border border-border-subtle">
							<li v-for="file in files.files" :key="file._id">
								<NuxtLink
									:to="`/dashboard/postbox/${file.folderParam}/${file.messageId}`"
									class="flex items-center gap-2 px-3 py-2 hover:bg-bg-surface"
									@click="close"
								>
									<PaperclipIcon class="h-3.5 w-3.5 shrink-0 text-text-tertiary" />
									<span class="min-w-0 flex-1 truncate text-sm text-text-secondary">
										{{ file.filename }}
									</span>
								</NuxtLink>
							</li>
						</ul>
					</section>

					<NuxtLink
						:to="searchLink"
						class="flex items-center gap-2 text-sm text-brand hover:underline"
						@click="close"
					>
						<SearchIcon class="h-4 w-4" />
						{{ t('components.postbox.postboxSenderProfile.searchAll') }}
					</NuxtLink>
				</div>
			</aside>
		</Transition>
	</Teleport>
</template>
