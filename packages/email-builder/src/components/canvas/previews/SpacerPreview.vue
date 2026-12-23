<script setup lang="ts">
import { computed } from 'vue';
import { spacerPadding } from '@owlat/email-renderer';
import type { EditorBlock, EmailTheme, SpacerBlockContent } from '../../../types';

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
}>();

const content = computed(() => props.block.content as SpacerBlockContent);

const height = computed(() => content.value.height ?? 20);

// The renderer's own reading of the padding, so the canvas gap is as tall as
// the one in the email.
const boxStyles = computed(() => ({
	padding: spacerPadding(content.value)
		.map((side) => `${side}px`)
		.join(' '),
	backgroundColor: content.value.backgroundColor || undefined,
	marginTop: `${content.value.marginTop ?? 0}px`,
	marginRight: `${content.value.marginRight ?? 0}px`,
	marginBottom: `${content.value.marginBottom ?? 0}px`,
	marginLeft: `${content.value.marginLeft ?? 0}px`,
}));
</script>

<template>
	<div :style="boxStyles">
		<div class="relative flex items-center justify-center" :style="{ height: `${height}px` }">
			<div class="absolute inset-0 border border-dashed border-border-subtle rounded" />
			<span class="text-2xs font-semibold text-text-tertiary bg-bg-elevated/80 px-1.5 py-0.5 rounded z-[1]">{{ height }}px</span>
		</div>
	</div>
</template>
