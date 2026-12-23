<script setup lang="ts">
/**
 * A text Block's box and typography as the email draws them. With
 * `EDITABLE_MARK` for `html`, the default slot sits where the text goes and
 * inherits the text's styles: the inline editor and the preview cannot differ.
 */
import type { BlockFrame } from '@owlat/email-renderer';
import type { EditorBlock, EmailTheme } from '../../types';
import { slotAtMark } from '../../utils/canvasFragment';
import { useCanvasBlock } from '../../composables/useCanvasBlock';
import RenderedBlock from './RenderedBlock.vue';

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
	frame?: BlockFrame;
	html: string;
}>();

const rendered = useCanvasBlock(() => ({
	block: { ...props.block, content: { ...props.block.content, html: props.html } } as EditorBlock,
	theme: props.theme,
	frame: props.frame,
}));

function slotText(root: DocumentFragment) {
	slotAtMark(root, '');
}
</script>

<template>
	<RenderedBlock :html="rendered.html" :theme="theme" :decorate="slotText"><slot /></RenderedBlock>
</template>
