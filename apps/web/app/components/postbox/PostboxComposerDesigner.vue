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
 *
 * The design holds what a person writes. The signature and the quoted or
 * forwarded mail stay in `bodyHtml`, and the body shows them below the builder; see
 * `utils/postboxDesignSync`, which also takes over the text that was there first.
 */
import { api } from '@owlat/api';
import type { EditorBlock, EmailBuilder, EmailBuilderConfig } from '@owlat/email-builder';
import { provideEmailEditorHandlers } from '~/composables/emailEditorHandlers';
import type { InlineImageSources } from '~/composables/postbox/usePostboxInlineImages';
import { currentConversationLinkOrigin } from '~/utils/conversationLinkOrigin';
import type { createDesignSync } from '~/utils/postboxDesignSync';
import { loadPostboxRenderer } from '~/composables/postbox/usePostboxChunkWarmup';

// Imported dynamically although this component is lazy too: a static import here
// makes the bundler merge the builder with modules that small dialogs share, and
// each of those dialogs then loads the merged chunk.
const LazyEmailBuilder = defineAsyncComponent(() =>
	import('@owlat/email-builder').then((m) => m.EmailBuilder)
);

const props = defineProps<{ inlineImageSources: InlineImageSources }>();
const emit = defineEmits<{ (e: 'return-to-writing'): void }>();

const blocks = defineModel<EditorBlock[]>('blocks', { required: true });
const bodyHtml = defineModel<string>('bodyHtml', { required: true });
const subject = defineModel<string>('subject', { required: true });

const { t } = useI18n();
const builderFits = useEmailBuilderViewport();
const { showMediaPicker, onMediaPickerSelect } = provideEmailEditorHandlers({
	uploadPastedImages: false,
	imageUrl: (src) =>
		src.startsWith('cid:')
			? props.inlineImageSources.urls.get(src.slice('cid:'.length))
			: undefined,
});

// Read from the kit itself: `useEmailTheme` would load the kit's projection into
// the composer's chunk.
const { data: brandKit } = useOrganizationQuery(api.workspaces.brandKit.get);
const config = computed<EmailBuilderConfig>(() => ({
	mode: 'compose',
	assetBaseUrl: currentConversationLinkOrigin() ?? undefined,
	// The one brand kit value a design is sent with; the rest is the default theme.
	theme: { isLightOnly: brandKit.value?.design.isLightOnly === true },
}));

const builder = ref<InstanceType<typeof EmailBuilder> | null>(null);

// The builder keeps its own canvas when blocks with the ids it last emitted come
// in, so a design set from outside (a restored copy) would show the old text and
// be overwritten by the next edit. Those start the builder over.
const emitted = new WeakSet<EditorBlock[]>();
const builderKey = ref(0);
// The builder emits the same array for every edit after its first, which the
// model does not count as a change.
const edits = ref(0);
function onBuilderEdit(next: EditorBlock[]) {
	emitted.add(toRaw(next));
	blocks.value = next;
	edits.value++;
}
watch(blocks, (next) => {
	if (!emitted.has(toRaw(next))) builderKey.value++;
});

// The builder waits for the first pass, so the text it starts with is not a change
// its Undo could take away.
const sync = shallowRef<ReturnType<typeof createDesignSync> | null>(null);
function settle() {
	if (!sync.value) return;
	const settled = sync.value({ blocks: blocks.value, bodyHtml: bodyHtml.value });
	if (settled.blocks !== blocks.value) blocks.value = settled.blocks;
	if (settled.bodyHtml !== bodyHtml.value) bodyHtml.value = settled.bodyHtml;
}
watch([blocks, bodyHtml, edits], settle);
onMounted(async () => {
	// Not a static import: the renderer would become part of this chunk's closure.
	const { createDesignSync } = await loadPostboxRenderer();
	sync.value = createDesignSync();
	settle();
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
			v-if="sync"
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
