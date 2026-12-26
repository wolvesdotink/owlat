<script setup lang="ts">
/**
 * What goes out below an open design: the signature and the quoted or forwarded
 * mail. Read-only, because the builder cannot edit it without rewriting it; it
 * is trimmed in plain writing. It is shown with the editor's own allow-list and
 * from the same HTML, so remote pictures the reader did not load stay out here
 * as well.
 */
import type { InlineImageSources } from '~/composables/postbox/usePostboxInlineImages';
import {
	bodyHasSignatureBlock,
	stripSignatureBlock,
} from '~/composables/postbox/usePostboxSignatureBody';
import { fillInlineImageSources } from '~/utils/postboxInlineImageSrc';
import { sanitizePostboxComposerHtml } from '~/utils/postboxSanitizeHtml';

const props = defineProps<{ html: string; inlineImageSources: InlineImageSources }>();

const { t } = useI18n();
const content = ref<HTMLElement | null>(null);

const note = computed(() => {
	const isSigned = bodyHasSignatureBlock(props.html);
	const hasOriginal = stripSignatureBlock(props.html).includes('gmail_quote');
	if (isSigned && hasOriginal) return t('components.postbox.postboxComposerDesigner.tailNote.both');
	return isSigned
		? t('components.postbox.postboxComposerDesigner.tailNote.signature')
		: t('components.postbox.postboxComposerDesigner.tailNote.original');
});

watch(
	[() => props.html, () => props.inlineImageSources, content],
	([html, sources], [oldHtml, , oldContent]) => {
		const el = content.value;
		if (!el) return;
		if (html !== oldHtml || el !== oldContent) {
			// The spacing before the tail belongs to the mail, not to this box.
			el.innerHTML = sanitizePostboxComposerHtml(html.replace(/^(?:\s|<br\s*\/?>)+/i, ''));
		}
		fillInlineImageSources(el, (contentId) => sources.urls.get(contentId));
	},
	{ flush: 'post', immediate: true }
);
</script>

<template>
	<section
		class="postbox-design-tail flex max-h-[35%] shrink-0 flex-col border-t border-border-subtle"
		:aria-label="t('components.postbox.postboxComposerDesigner.tailLabel')"
		data-testid="postbox-design-tail"
	>
		<p class="px-4 pt-2 pb-1 text-xs text-text-tertiary">
			{{ note }}
		</p>
		<!-- On light paper in dark mode too, as it goes out: a quoted mail brings
		     colours chosen for a light page. A link here must not leave the composer. -->
		<div
			ref="content"
			class="light min-h-0 overflow-y-auto bg-bg-elevated px-4 py-3 text-sm text-text-secondary"
			tabindex="0"
			role="group"
			:aria-label="t('components.postbox.postboxComposerDesigner.tailLabel')"
			@click.prevent
		/>
	</section>
</template>

<style scoped>
.postbox-design-tail :deep(blockquote) {
	margin: 0 0 0.6em;
	padding-left: 0.75em;
	border-left: 3px solid var(--color-border-subtle);
}
.postbox-design-tail :deep(p) {
	margin: 0 0 0.6em;
}
.postbox-design-tail :deep(a) {
	color: var(--color-brand);
	text-decoration: underline;
}
.postbox-design-tail :deep(img) {
	max-width: 100%;
	height: auto;
}
</style>
