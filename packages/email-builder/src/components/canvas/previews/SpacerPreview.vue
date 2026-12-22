<script setup lang="ts">
import { computed } from 'vue';
import type { BlockFrame } from '@owlat/email-renderer';
import type { EditorBlock, EmailTheme, SpacerBlockContent } from '../../../types';
import RendererPreview from './RendererPreview.vue';

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
	frame?: BlockFrame;
}>();

const height = computed(() => (props.block.content as SpacerBlockContent).height ?? 20);
</script>

<template>
	<div class="relative">
		<RendererPreview :block="block" :theme="theme" :frame="frame" />
		<!-- The gap is blank in the email. The outline lies over it and takes no space. -->
		<div
			data-canvas-only
			class="absolute inset-0 flex items-center justify-center border border-dashed border-border-subtle rounded pointer-events-none"
		>
			<span
				class="text-2xs font-semibold text-text-tertiary bg-bg-elevated/80 px-1.5 py-0.5 rounded"
				>{{ height }}px</span
			>
		</div>
	</div>
</template>
