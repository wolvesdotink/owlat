<script setup lang="ts">
/** A Block with nothing to edit in place: the email's own HTML, or an empty state. */
import type { BlockFrame } from '@owlat/email-renderer';
import type { EditorBlock, EmailTheme } from '../../../types';
import { useCanvasBlock } from '../../../composables/useCanvasBlock';
import RenderedBlock from '../RenderedBlock.vue';
import BlockEmptyState from './BlockEmptyState.vue';

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
	frame?: BlockFrame;
	decorate?: (root: DocumentFragment) => void;
}>();

const rendered = useCanvasBlock(() => props);
</script>

<template>
	<RenderedBlock
		v-if="rendered.html"
		class="cursor-default"
		:html="rendered.html"
		:theme="theme"
		:decorate="decorate"
	/>
	<BlockEmptyState v-else :type="block.type" />
</template>
