<script setup lang="ts">
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import {
	channelIcon,
	channelLabel,
	channelColor,
	directionIcon,
	directionLabel,
	formatTimelineTime,
	truncateTimelineText,
} from '~/composables/useUnifiedContactTimeline';
import { useChannelOutbound } from '~/composables/useChannelOutbound';
import type { SendableChannel } from '~/composables/useChannelOutbound';
import { useComposerDraft } from '~/composables/useComposerDrafts';
import { PaperPlaneIcon, ReplyIcon } from '@coolicons/vue';

const props = defineProps<{
	threadId: Id<'conversationThreads'>;
}>();

const { t } = useI18n();

// Per-thread cross-channel timeline. The inbound-message column above shows the
// email-processing pipeline (drafts, classification); this surfaces the unified
// `unifiedMessages` stream for the thread — every channel (email/sms/whatsapp/
// chat/generic), in chronological order — via `channels.messages.getThreadTimeline`.
const { data: messagesData } = useConvexQuery(api.channels.messages.getThreadTimeline, () => ({
	threadId: props.threadId,
	limit: 100,
}));

const timeline = computed(() => messagesData.value ?? []);

// Per-message reply, so an agent reading an SMS in the Team Inbox can answer it
// without leaving the thread for the AI agent or the contact page's composer.
// Replying here goes through the SAME shared send path (`useChannelOutbound`),
// pinned to this thread and to the channel the message arrived on. Email is excluded: it is answered by the draft
// composer above, which carries the MTA send pipeline, identities and threading.
const { isSending, canSendOn, send } = useChannelOutbound();

type TimelineMessage = (typeof timeline.value)[number];

// The shared channel/direction vocabulary is a module-scope registry, so its
// labels are i18n keys, not copy (see the localization guide).
const channelName = (channel: string): string => t(channelLabel(channel));
const directionName = (direction: string): string => t(directionLabel(direction));

// Delivery status is a backend enum; only the non-default states reach the badge.
const STATUS_KEYS: Record<string, string> = {
	queued: 'components.inbox.threadChannelTimeline.status.queued',
	delivered: 'components.inbox.threadChannelTimeline.status.delivered',
	read: 'components.inbox.threadChannelTimeline.status.read',
	failed: 'components.inbox.threadChannelTimeline.status.failed',
};
function statusLabel(status: string): string {
	const key = STATUS_KEYS[status];
	return key ? t(key) : status;
}

function canReplyTo(item: TimelineMessage): boolean {
	if (item.channel === 'email') return false;
	// A provider send is addressed to the contact, so a row with no contact
	// (a legacy or unlinked message) has nowhere to reply to.
	if (item.channel !== 'chat' && !item.contactId) return false;
	return canSendOn(item.channel);
}

// The open reply (which message, what is typed) is kept per thread on this
// device until it is sent or cancelled, so a reload reopens it as it was.
const NO_REPLY = { text: '', replyToId: '' };
const { draft: reply, pin } = useComposerDraft('channel-reply', () => props.threadId, NO_REPLY);
// Long channel messages show a preview; "Show all" opens the rest in place.
const TIMELINE_PREVIEW_CHARS = 120;
const expandedIds = ref(new Set<string>());
function toggleExpanded(id: string) {
	const next = new Set(expandedIds.value);
	if (next.has(id)) next.delete(id);
	else next.add(id);
	expandedIds.value = next;
}

const replyToId = computed(() => reply.value.replyToId || null);
const replyText = computed({
	get: () => reply.value.text,
	set: (text: string) => (reply.value = { ...reply.value, text }),
});

function openReply(item: TimelineMessage) {
	if (reply.value.replyToId !== item._id) reply.value = { text: '', replyToId: item._id };
}

function cancelReply() {
	reply.value = NO_REPLY;
}

async function submitReply(item: TimelineMessage) {
	const text = replyText.value;
	const settle = pin();
	const sent = await send({
		channel: item.channel as SendableChannel,
		text,
		contactId: item.contactId ?? null,
		threadId: props.threadId,
	});
	// Only the reply that was sent goes: text changed meanwhile stays.
	if (sent) {
		settle((now) => (now.replyToId === item._id && now.text === text ? NO_REPLY : now));
	}
}
</script>

<template>
	<!-- Nothing to show until another channel has spoken on this thread: an
	     email-only thread (most of them) must not carry an empty card. -->
	<div v-if="timeline.length > 0" class="card" data-testid="thread-channel-timeline">
		<div class="mb-4">
			<h2 class="text-base font-medium text-text-primary">
				{{ t('components.inbox.threadChannelTimeline.title') }}
			</h2>
			<p class="text-text-tertiary text-sm mt-0.5">
				{{ t('components.inbox.threadChannelTimeline.subtitle') }}
			</p>
		</div>

		<!-- Timeline list -->
		<div class="space-y-1">
			<div v-for="(item, index) in timeline" :key="item._id" class="relative">
				<!-- Timeline connector -->
				<div
					v-if="index < timeline.length - 1"
					class="absolute left-4 top-9 bottom-0 w-px bg-border-subtle"
				/>

				<!-- Timeline item -->
				<div class="flex items-start gap-3 py-2.5">
					<!-- Channel icon -->
					<div
						class="flex-shrink-0 w-8 h-8 rounded-full bg-bg-surface flex items-center justify-center"
					>
						<component
							:is="channelIcon(item.channel)"
							class="w-4 h-4"
							:class="channelColor(item.channel)"
						/>
					</div>

					<!-- Content -->
					<div class="flex-1 min-w-0">
						<div class="flex items-center gap-2 mb-0.5">
							<!-- Direction badge -->
							<span
								:class="[
									'inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-medium',
									item.direction === 'inbound'
										? 'bg-info-subtle text-info'
										: 'bg-success-subtle text-success',
								]"
							>
								<component :is="directionIcon(item.direction)" class="w-3 h-3" />
								{{ directionName(item.direction) }}
							</span>

							<!-- Channel badge -->
							<UiBadge variant="neutral" size="sm">
								{{ channelName(item.channel) }}
							</UiBadge>

							<!-- Status -->
							<UiBadge
								v-if="item.status && item.status !== 'received' && item.status !== 'sent'"
								:variant="
									item.status === 'delivered' || item.status === 'read'
										? 'success'
										: item.status === 'failed'
											? 'error'
											: 'neutral'
								"
								size="sm"
							>
								{{ statusLabel(item.status) }}
							</UiBadge>

							<!-- Reply on this channel -->
							<button
								v-if="canReplyTo(item) && replyToId !== item._id"
								type="button"
								class="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium text-text-tertiary hover:text-text-primary hover:bg-bg-surface transition-colors"
								:aria-label="
									t('components.inbox.threadChannelTimeline.replyOn', {
										channel: channelName(item.channel),
									})
								"
								@click="openReply(item)"
							>
								<ReplyIcon class="w-3.5 h-3.5" />
								{{ t('components.inbox.threadChannelTimeline.reply') }}
							</button>
						</div>

						<!-- Subject (for email) -->
						<p v-if="item.content.subject" class="text-text-primary text-sm font-medium">
							{{ item.content.subject }}
						</p>

						<!-- Content preview -->
						<p class="text-text-secondary text-sm mt-0.5 whitespace-pre-wrap break-words">
							{{
								expandedIds.has(item._id)
									? item.content.text || ''
									: truncateTimelineText(item.content.text || '', TIMELINE_PREVIEW_CHARS)
							}}
						</p>
						<button
							v-if="(item.content.text?.length ?? 0) > TIMELINE_PREVIEW_CHARS"
							type="button"
							class="mt-0.5 text-xs text-brand hover:underline pointer-coarse:min-h-11"
							:aria-expanded="expandedIds.has(item._id)"
							@click="toggleExpanded(item._id)"
						>
							{{
								expandedIds.has(item._id)
									? t('components.inbox.threadChannelTimeline.showLess')
									: t('components.inbox.threadChannelTimeline.showAll')
							}}
						</button>
						<p v-if="item.content.isBodyTruncated" class="text-text-tertiary text-xs mt-0.5">
							{{ t('components.inbox.threadChannelTimeline.longMessage') }}
						</p>

						<!-- Time -->
						<p class="text-text-tertiary text-xs mt-1">
							{{ formatTimelineTime(item.createdAt) }}
						</p>

						<!-- Inline reply composer, scoped to this message's channel -->
						<div
							v-if="replyToId === item._id"
							class="mt-2 rounded-lg border border-border-subtle bg-bg-surface p-2"
						>
							<UiTextarea
								v-model="replyText"
								:rows="2"
								size="sm"
								:placeholder="
									t('components.inbox.threadChannelTimeline.replyPlaceholder', {
										channel: channelName(item.channel),
									})
								"
							/>
							<div class="flex items-center justify-end gap-2 mt-2">
								<UiButton variant="secondary" size="sm" :disabled="isSending" @click="cancelReply">
									{{ t('common.cancel') }}
								</UiButton>
								<UiButton
									size="sm"
									:disabled="!replyText.trim() || isSending"
									:loading="isSending"
									@click="submitReply(item)"
								>
									<template #iconLeft>
										<PaperPlaneIcon class="w-4 h-4" />
									</template>
									{{ t('common.send') }}
								</UiButton>
							</div>
						</div>
					</div>
				</div>
			</div>
		</div>
	</div>
</template>
