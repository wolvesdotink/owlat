<script setup lang="ts">
import { computed } from 'vue';
import type { BlockFrame } from '@owlat/email-renderer';
import type { EditorBlock, EmailTheme, SocialBlockContent } from '../../../types';
import { LINK_ATTRIBUTE } from '../../../utils/canvasFragment';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';
import RendererPreview from './RendererPreview.vue';

const { t } = useBuilderI18n();

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
	frame?: BlockFrame;
}>();

// The email leaves out an icon without a URL. The canvas shows it dimmed, so
// the author can see it is there to be linked: a stand-in address makes the
// renderer draw it, and marks it for `dimUnlinked`.
const STAND_IN_URL = 'https://unlinked.invalid/';

const links = computed(() => (props.block.content as SocialBlockContent).links ?? []);
const hasUnlinkedIcons = computed(() => links.value.some((link) => link.enabled && !link.url));

const shown = computed(
	() =>
		({
			...props.block,
			content: {
				...props.block.content,
				links: links.value.map((link) => (link.url ? link : { ...link, url: STAND_IN_URL })),
			},
		}) as EditorBlock
);

function dimUnlinked(root: DocumentFragment) {
	for (const anchor of root.querySelectorAll<HTMLElement>(`a[${LINK_ATTRIBUTE}]`)) {
		const url = anchor.getAttribute(LINK_ATTRIBUTE)!;
		const isUnlinked = url === STAND_IN_URL;
		anchor.title = isUnlinked ? t('builder.canvas.preview.socialNoUrl') : url;
		if (isUnlinked) anchor.style.opacity = '0.35';
	}
}
</script>

<template>
	<div>
		<RendererPreview :block="shown" :theme="theme" :frame="frame" :decorate="dimUnlinked" />
		<div
			v-if="hasUnlinkedIcons"
			data-canvas-only
			class="px-6 pb-1.5 text-center text-2xs text-text-tertiary"
		>
			{{ t('builder.canvas.preview.socialDimmed') }}
		</div>
	</div>
</template>
