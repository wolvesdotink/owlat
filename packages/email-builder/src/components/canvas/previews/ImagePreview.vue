<script setup lang="ts">
import { computed } from 'vue';
import { ImageIcon } from '@coolicons/vue';
import type { BlockFrame } from '@owlat/email-renderer';
import type { EditorBlock, EmailTheme, ImageBlockContent } from '../../../types';
import { blockBoxStyle } from '../../../utils/blocks';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';
import RendererPreview from './RendererPreview.vue';

const { t } = useBuilderI18n();

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
	frame?: BlockFrame;
}>();

const content = computed(() => props.block.content as ImageBlockContent);
const placeholderStyles = computed(() => ({
	textAlign: content.value.align || ('center' as const),
	...blockBoxStyle(props.block),
}));
</script>

<template>
	<RendererPreview v-if="content.src" :block="block" :theme="theme" :frame="frame" />
	<!-- The email leaves an image without a file out; here it is where one goes. -->
	<div v-else data-canvas-only :style="placeholderStyles">
		<div
			class="inline-flex flex-col items-center justify-center gap-2 bg-bg-surface border-2 border-dashed border-border-subtle rounded-lg text-text-tertiary"
			:style="{ width: content.width ? `${content.width}%` : '100%', height: '120px' }"
		>
			<ImageIcon :size="24" />
			<span class="text-xs">{{ t('builder.canvas.preview.noImage') }}</span>
		</div>
	</div>
</template>
