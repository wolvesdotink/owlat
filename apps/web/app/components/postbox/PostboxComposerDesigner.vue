<script setup lang="ts">
/**
 * The mailbox composer's Designer mode: the email builder with what it needs
 * from its host. A component of its own because the handlers reach the builder
 * through provide/inject, so an ancestor has to provide them.
 *
 * Personal mail differs from an email editor page in two ways. An image pasted
 * on the canvas is attached to the message, like any file pasted into the
 * composer, instead of going to the media library everyone can browse. And
 * text is written to the blocks as it is typed, so autosave, Send and leaving
 * never miss what is still in an open text editor.
 */
import type { EditorBlock, EmailBuilder, EmailBuilderConfig } from '@owlat/email-builder';
import { provideEmailEditorHandlers } from '~/composables/emailEditorHandlers';
import { currentConversationLinkOrigin } from '~/utils/conversationLinkOrigin';

// Imported dynamically although this component is lazy too: a static import here
// makes the bundler merge the builder with modules that small dialogs share, and
// each of those dialogs then loads the merged chunk.
const LazyEmailBuilder = defineAsyncComponent(() =>
	import('@owlat/email-builder').then((m) => m.EmailBuilder)
);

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

// The builder keeps its own canvas when blocks with the ids it last emitted come
// in, so a design set from outside (a restored copy) would show the old text and
// be overwritten by the next edit. Those start the builder over.
const emitted = new WeakSet<EditorBlock[]>();
const builderKey = ref(0);
function onBuilderEdit(next: EditorBlock[]) {
	emitted.add(toRaw(next));
	blocks.value = next;
}
watch(blocks, (next) => {
	if (!emitted.has(toRaw(next))) builderKey.value++;
});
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
		<LazyEmailBuilder
			:key="builderKey"
			ref="builder"
			:blocks="blocks"
			v-model:subject="subject"
			name=""
			:variables="[]"
			:config="config"
			@update:blocks="onBuilderEdit"
		/>
		<MediaPickerModal
			v-model:open="showMediaPicker"
			:upload-note="t('components.postbox.postboxComposerDesigner.uploadNote')"
			@select="onMediaPickerSelect"
		/>
	</div>
</template>
