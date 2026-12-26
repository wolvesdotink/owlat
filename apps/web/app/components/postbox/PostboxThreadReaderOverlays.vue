<script setup lang="ts">
import type { ConversationLinkTarget } from '~/utils/conversationLink';
import type { PostboxReaderMessage } from '~/composables/postbox/postboxReaderMessage';
import type { usePostboxReaderActions } from '~/composables/postbox/usePostboxReaderActions';
import type { usePostboxReaderAttachments } from '~/composables/postbox/usePostboxReaderAttachments';
import type { usePostboxReaderCommands } from '~/composables/postbox/usePostboxReaderCommands';
import type { usePostboxReaderBrief } from '~/composables/postbox/usePostboxReaderBrief';

/**
 * What PostboxThreadReader opens over the conversation: the keyboard-flow
 * pickers for the open message, the full brief, the sender profile, the
 * share-in-chat, share-as-image and never-spam dialogs and the attachment Quick Look. One
 * of each per reader, whichever message card asked for it.
 */
defineProps<{
	mailboxId: string;
	/** The reader's thread-level triage, which owns the pickers' state. */
	actions: ReturnType<typeof usePostboxReaderActions>;
	/** The move picker's "Other mailboxes" section. */
	moves: ReturnType<typeof usePostboxReaderCommands>['moves'];
	brief: ReturnType<typeof usePostboxReaderBrief>;
	messages: PostboxReaderMessage[];
	/** Shared mailboxes post the link to team rooms only. */
	shared: boolean;
	attachments: ReturnType<typeof usePostboxReaderAttachments>;
}>();

const briefOpen = defineModel<boolean>('briefOpen', { required: true });
const senderProfile = defineModel<{ fromAddress: string; fromName: string | null } | null>(
	'senderProfile',
	{ required: true }
);
// The last sender shown, kept after close so the panel has something to render
// while it slides out.
const lastSenderProfile = ref<{ fromAddress: string; fromName: string | null } | null>(null);
watch(
	senderProfile,
	(next) => {
		if (next) lastSenderProfile.value = next;
	},
	{ immediate: true }
);
const shareTarget = defineModel<ConversationLinkTarget | null>('shareTarget', { required: true });
const shareImageMessage = defineModel<PostboxReaderMessage | null>('shareImageMessage', {
	required: true,
});
</script>

<template>
	<!-- Keyboard-flow pickers for the open message (h / l / v). -->
	<PostboxSnoozeDialog
		:open="actions.snoozeDialogOpen.value"
		:hint-text="actions.snoozeHintText.value"
		scoped
		@update:open="actions.snoozeDialogOpen.value = $event"
		@confirm="actions.snoozeOpenMessage"
		@confirm-until-reply="actions.snoozeOpenMessageUntilReply"
	/>
	<PostboxLabelPickerDialog
		:open="actions.labelDialogOpen.value"
		:labels="actions.labels.value"
		@update:open="actions.labelDialogOpen.value = $event"
		@pick="actions.applyLabelToOpenMessage"
	/>
	<PostboxMovePickerDialog
		:open="actions.moveDialogOpen.value"
		:folders="actions.movableFolders.value"
		:mailboxes="moves.targets.value"
		@update:open="actions.moveDialogOpen.value = $event"
		@pick="actions.moveOpenMessageTo"
		@pick-mailbox="moves.pick"
	/>

	<!-- "Full brief": the whole brief card beside the conversation. -->
	<PostboxBriefSheet v-model:open="briefOpen" :state="brief" :messages="messages" />

	<!-- Plan idea 45: one slide-over for whichever sender line was clicked. -->
	<!-- Stays mounted once a sender was opened and follows `senderProfile` for
	     open, so closing runs the slide-out instead of unmounting mid-panel. -->
	<PostboxSenderProfile
		v-if="lastSenderProfile"
		:open="senderProfile !== null"
		:mailbox-id="mailboxId"
		:from-address="lastSenderProfile.fromAddress"
		:from-name="lastSenderProfile.fromName"
		@update:open="(open: boolean) => !open && (senderProfile = null)"
	/>

	<LazyChatLinkEmailDialog
		v-if="shareTarget"
		:conversation="shareTarget"
		:audience="shared ? 'shared' : 'personal'"
		@close="shareTarget = null"
	/>

	<!-- Lazy: the canvas card and its redaction tools load on first use. -->
	<LazyPostboxShareImageDialog
		v-if="shareImageMessage"
		:message="shareImageMessage"
		@close="shareImageMessage = null"
	/>

	<!-- Lazy: only for mail in Spam, or from the command palette. -->
	<LazyPostboxNeverSpamDialog
		v-if="actions.spam.neverSpamMessageId.value"
		:message-id="actions.spam.neverSpamMessageId.value"
		:spam="actions.spam"
		@close="actions.spam.neverSpamMessageId.value = null"
	/>

	<!-- Quick Look overlay for image/PDF attachments (Teleports to body). -->
	<PostboxAttachmentLightbox
		v-if="attachments.lightbox.value"
		:attachments="attachments.lightbox.value.attachments"
		:initial-index="attachments.lightbox.value.index"
		:load-part="attachments.loadLightboxPart"
		@close="attachments.lightbox.value = null"
		@download="attachments.downloadLightboxAttachment"
	/>
</template>
