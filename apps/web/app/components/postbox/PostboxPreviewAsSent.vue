<script setup lang="ts">
/**
 * "Preview as sent" (plan idea 14).
 *
 * Three renderings of the draft as it will actually arrive: the HTML part, the
 * REAL `text/plain` alternative that ships beside it, and the same source
 * rendered dark. All three come from the one `renderDraftBodies` the outbound
 * dispatch action calls, so the preview cannot promise something the send does
 * not deliver.
 *
 * The plain-text pane is the point. It is the part nobody ever sees — terminal
 * clients, screen readers and "show original" all get it — and for a
 * block-built message it is routinely mangled. Showing it beside the HTML is
 * the only way a sender finds that out before the recipient does.
 *
 * The renderer is fetched while the composer is idle, not with the page. A
 * dialog opened before it has arrived holds a spinner in the frame's size, and
 * one whose fetch failed says so and offers to try again.
 *
 * Read-only: nothing here edits or sends. The panes render inside a sandboxed,
 * CSP-locked iframe, exactly like the reader's message body.
 */
import type { ComposerMode } from '~/composables/postbox/usePostboxCompose';
import type { EditorBlock } from '@owlat/email-builder';
import type { InlineImageSources } from '~/composables/postbox/usePostboxInlineImages';
import {
	loadPostboxRenderer,
	usePostboxChunkWarmup,
} from '~/composables/postbox/usePostboxChunkWarmup';
import {
	SENT_PREVIEW_PANES,
	isEmptyPlainText,
	sentPreviewSrcdoc,
	type SentPreviewPaneId,
} from '~/utils/postboxSentPreview';

const props = defineProps<{
	open: boolean;
	subject: string;
	bodyHtml: string;
	bodyBlocks: EditorBlock[];
	composerMode: ComposerMode;
	/** Where the editor shows pasted images from, by Content-ID. */
	inlineImageSources?: InlineImageSources;
}>();

const emit = defineEmits<{ 'update:open': [value: boolean] }>();

const { t } = useI18n();

const activePane = ref<SentPreviewPaneId>('html');
const paneOptions = computed(() =>
	SENT_PREVIEW_PANES.map((pane) => ({ value: pane.id, label: t(pane.labelKey) }))
);
const paneModel = computed({
	get: () => activePane.value,
	set: (value: string) => {
		const pane = SENT_PREVIEW_PANES.find((p) => p.id === value);
		if (pane) activePane.value = pane.id;
	},
});

const { emailTheme, renderSettings } = useEmailTheme();
const renderer = shallowRef<Awaited<ReturnType<typeof loadPostboxRenderer>> | null>(null);
const hasLoadFailed = ref(false);
async function loadRenderer() {
	hasLoadFailed.value = false;
	try {
		renderer.value = await loadPostboxRenderer();
	} catch {
		hasLoadFailed.value = true;
	}
}
onMounted(() => usePostboxChunkWarmup({ loaders: [loadRenderer] }).warm());
watch(
	() => props.open,
	(open) => {
		if (open && !renderer.value) void loadRenderer();
	},
	{ immediate: true }
);

// Derived only while the dialog is open: rendering a whole email document on
// every keystroke of a composer nobody is previewing would be pure waste.
const preview = computed(() => {
	if (!props.open || !renderer.value) return null;
	const urls = props.inlineImageSources?.urls;
	return renderer.value.buildSentPreview(
		{
			composerMode: props.composerMode,
			bodyHtml: props.bodyHtml,
			bodyBlocks: props.composerMode === 'full' ? JSON.stringify(props.bodyBlocks) : undefined,
			subject: props.subject,
		},
		{
			assetBaseUrl: renderSettings.value.assetBaseUrl,
			isLightOnly: emailTheme.value.isLightOnly === true,
		},
		(contentId) => urls?.get(contentId)
	);
});

const srcdoc = computed(() => {
	const rendered = preview.value;
	if (!rendered) return '';
	return sentPreviewSrcdoc(activePane.value === 'dark' ? rendered.dark : rendered.html);
});

const plainText = computed(() => preview.value?.text ?? '');
const plainIsEmpty = computed(() => isEmptyPlainText(plainText.value));
</script>

<template>
	<UiModal
		:open="open"
		size="4xl"
		:title="t('components.postbox.postboxPreviewAsSent.title')"
		@update:open="emit('update:open', $event)"
	>
		<div class="space-y-3" data-testid="preview-as-sent">
			<p class="text-xs text-text-tertiary">
				{{ t('components.postbox.postboxPreviewAsSent.hint') }}
			</p>

			<div class="flex items-center gap-1">
				<!-- The shared segmented control: one tab stop, arrow keys between the
				     views, the selected one announced. -->
				<UiSegmentedControl
					v-model="paneModel"
					size="sm"
					fit="content"
					:options="paneOptions"
					:aria-label="t('components.postbox.postboxPreviewAsSent.title')"
				/>
			</div>

			<p class="text-xs text-text-secondary">
				{{ t(`components.postbox.postboxPreviewAsSent.captions.${activePane}`) }}
			</p>

			<div
				v-if="!renderer"
				class="flex h-[60vh] flex-col items-center justify-center gap-4 text-center"
			>
				<div
					v-if="hasLoadFailed"
					class="flex flex-col items-center gap-4"
					role="alert"
					data-testid="preview-load-failed"
				>
					<p class="max-w-sm text-sm text-text-secondary">
						{{ t('components.postbox.postboxPreviewAsSent.loadFailed') }}
					</p>
					<UiButton data-testid="preview-retry" @click="loadRenderer">
						{{ t('common.tryAgain') }}
					</UiButton>
				</div>
				<UiSpinner v-else :label="t('common.loading')" />
			</div>
			<pre
				v-else-if="activePane === 'plain'"
				class="max-h-[60vh] overflow-auto rounded border border-border-subtle bg-bg-surface p-3 text-xs whitespace-pre-wrap font-mono text-text-primary"
				data-testid="preview-plain-text"
				>{{
					plainIsEmpty ? t('components.postbox.postboxPreviewAsSent.emptyPlain') : plainText
				}}</pre>
			<!-- palette-ok: this is the recipient's paper, not our chrome. The email
			     ships its own palette, and the whole point of the two panes is that
			     one shows it on a light client and the other on a dark one — a
			     token that follows OUR theme would show neither honestly. -->
			<iframe
				v-else
				:srcdoc="srcdoc"
				sandbox=""
				referrerpolicy="no-referrer"
				class="w-full h-[60vh] rounded border border-border-subtle"
				:class="activePane === 'dark' ? 'bg-black' : 'bg-white'"
				:title="t(`components.postbox.postboxPreviewAsSent.panes.${activePane}`)"
			/>
		</div>
	</UiModal>
</template>
