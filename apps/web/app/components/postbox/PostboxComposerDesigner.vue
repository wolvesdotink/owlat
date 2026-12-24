<script setup lang="ts">
/**
 * The mailbox composer's Designer mode: the email builder with what it needs
 * from its host. A component of its own because the handlers reach the builder
 * through provide/inject, so an ancestor has to provide them, and because
 * whatever imports them pulls in the whole builder.
 *
 * Personal mail differs from an email editor page in two ways. An image pasted
 * on the canvas is attached to the message, like any file pasted into the
 * composer, instead of going to the media library everyone can browse. And
 * text is written to the blocks as it is typed, so autosave, Send and leaving
 * never miss what is still in an open text editor.
 */
import { EmailBuilder, type EditorBlock, type EmailBuilderConfig } from '@owlat/email-builder';
import { provideEmailEditorHandlers } from '~/composables/emailEditorHandlers';
import { currentConversationLinkOrigin } from '~/utils/conversationLinkOrigin';

const emit = defineEmits<{ (e: 'return-to-writing'): void }>();

const blocks = defineModel<EditorBlock[]>('blocks', { required: true });
const subject = defineModel<string>('subject', { required: true });

const { t } = useI18n();
const builderFits = useEmailBuilderViewport();
const { showMediaPicker, onMediaPickerSelect } = provideEmailEditorHandlers({
	uploadPastedImages: false,
});

const config: EmailBuilderConfig = {
	mode: 'compose',
	assetBaseUrl: currentConversationLinkOrigin() ?? undefined,
};

const builder = ref<InstanceType<typeof EmailBuilder> | null>(null);
</script>

<template>
	<EmailBuilderViewportGate v-if="!builderFits">
		<template #action>
			<UiButton variant="secondary" @click="emit('return-to-writing')">
				{{ t('components.postbox.postboxComposerModeControls.returnToWriting') }}
			</UiButton>
		</template>
	</EmailBuilderViewportGate>
	<div v-else class="h-full" @input="builder?.syncInlineEdit()">
		<EmailBuilder
			ref="builder"
			v-model:blocks="blocks"
			v-model:subject="subject"
			name=""
			:variables="[]"
			:config="config"
		/>
		<MediaPickerModal
			v-model:open="showMediaPicker"
			:upload-note="t('components.postbox.postboxComposerDesigner.uploadNote')"
			@select="onMediaPickerSelect"
		/>
	</div>
</template>
