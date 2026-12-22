<script setup lang="ts">
/**
 * Stands in for a Block the email leaves out because it has no content, so the
 * Block stays visible and clickable on the canvas.
 */
import { computed } from 'vue';
import { FileCodeIcon } from '@coolicons/vue';
import type { BlockType } from '../../../types';
import { getBlock } from '../../../registry';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';

const props = defineProps<{ type: BlockType }>();

const { t, label } = useBuilderI18n();
const blockLabel = computed(() => label(getBlock(props.type)?.label ?? props.type));
</script>

<template>
	<div
		data-canvas-only
		class="flex flex-col items-center justify-center gap-2 h-[120px] m-2 bg-bg-surface border-2 border-dashed border-border-subtle rounded-lg text-text-tertiary"
	>
		<FileCodeIcon :size="24" />
		<span class="text-xs">{{ t('builder.canvas.preview.configure', { block: blockLabel }) }}</span>
	</div>
</template>
