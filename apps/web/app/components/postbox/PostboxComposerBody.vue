<script setup lang="ts">
/**
 * The mailbox composer's body: the basic editor in Simple mode, the full email
 * builder in Designer mode, and a skeleton while a reopened draft's body loads.
 *
 * The designer loads when it is first opened: it brings the whole email builder
 * and renderer with it.
 */
import type { EditorBlock } from '@owlat/email-builder';
import type { ComposerMode, ComposerSeed } from '~/composables/postbox/usePostboxCompose';
import type { BasicEditorHandle } from '~/composables/postbox/usePostboxComposerAnswerFrame';
import type { InlineImageSources } from '~/composables/postbox/usePostboxInlineImages';
import type {
	EditorSnippet,
	SnippetInsertOptions,
} from '~/composables/postbox/usePostboxSnippetPicker';
import { splitAnswerBody } from '@owlat/shared/answerMode';
import { loadPostboxRenderer } from '~/composables/postbox/usePostboxChunkWarmup';
import PostboxComposerDesignTail from './PostboxComposerDesignTail.vue';
import UiSkeletonText from '@owlat/ui/components/ui/SkeletonText.vue';

// The designer asks for the renderer once it is there; loading both here fetches
// them side by side.
const PostboxComposerDesigner = defineAsyncComponent(async () => {
	const [designer] = await Promise.all([
		import('./PostboxComposerDesigner.vue'),
		loadPostboxRenderer(),
	]);
	return designer;
});

const props = defineProps<{
	mailboxId: ComposerSeed['mailboxId'];
	composerMode: ComposerMode;
	/** Withheld until a reopened draft's body loads (see usePostboxCompose). */
	bodyPending: boolean;
	inlineImageSources: InlineImageSources;
	persistentToolbar: boolean;
	rewriteEnabled: boolean;
	embedImage: (file: File) => Promise<{ contentId: string; previewUrl: string } | null>;
	onRemoveEmbeddedImage: (contentId: string) => void;
	snippets?: EditorSnippet[];
	snippetInsert?: SnippetInsertOptions;
	/** Receives the basic editor while it is mounted, and null once it is not. */
	bindEditor: (editor: BasicEditorHandle | null) => void;
}>();

const emit = defineEmits<{ (e: 'return-to-writing'): void }>();

const bodyHtml = defineModel<string>('bodyHtml', { required: true });
const bodyBlocks = defineModel<EditorBlock[]>('bodyBlocks', { required: true });
const subject = defineModel<string>('subject', { required: true });

const { t } = useI18n();
/** What an open design does not hold: the signature and the quoted or forwarded mail. */
const designTail = computed(() =>
	props.composerMode === 'full' ? splitAnswerBody(bodyHtml.value).tail : ''
);
// Inline ghost-text autocomplete: gated by the `ai` flag AND the per-user
// toggle; the subject line is the bounded thread context for the prompt.
const { ghostSuggestionsEnabled } = usePostboxGhostGate();

function bindEditorRef(editor: unknown) {
	props.bindEditor(editor as BasicEditorHandle | null);
}
</script>

<template>
	<div
		v-if="bodyPending"
		class="h-full px-4 py-3"
		role="group"
		aria-busy="true"
		:aria-label="t('components.postbox.postboxComposer.bodyLoading')"
	>
		<UiSkeletonText :lines="3" />
	</div>
	<PostboxBasicEditor
		v-else-if="composerMode === 'simple'"
		:key="inlineImageSources.scope"
		:ref="bindEditorRef"
		v-model="bodyHtml"
		:placeholder="t('components.postbox.postboxComposer.bodyPlaceholder')"
		:suggestions-enabled="ghostSuggestionsEnabled"
		:ghost-thread-context="subject"
		:rewrite-enabled="rewriteEnabled"
		:rewrite-mailbox-id="mailboxId"
		:persistent-toolbar="persistentToolbar"
		:emoji-shortcodes-enabled="true"
		:inline-images-enabled="true"
		:embed-image="embedImage"
		:on-remove-embedded-image="onRemoveEmbeddedImage"
		:inline-image-sources="inlineImageSources"
		:snippets="snippets"
		:snippet-insert="snippetInsert"
	/>
	<div v-else class="flex h-full flex-col">
		<div class="min-h-0 flex-1">
			<PostboxComposerDesigner
				v-model:blocks="bodyBlocks"
				v-model:body-html="bodyHtml"
				v-model:subject="subject"
				:inline-image-sources="inlineImageSources"
				@return-to-writing="emit('return-to-writing')"
			/>
		</div>
		<!-- Here and not in the designer's chunk: the editor above brings the
		     sanitizer it needs already. -->
		<PostboxComposerDesignTail
			v-if="designTail"
			:html="designTail"
			:inline-image-sources="inlineImageSources"
		/>
	</div>
</template>
