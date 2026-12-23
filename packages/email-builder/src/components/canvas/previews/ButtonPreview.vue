<script setup lang="ts">
import { computed } from 'vue';
import type { BlockFrame } from '@owlat/email-renderer';
import type { EditorBlock, EmailTheme, ButtonBlockContent } from '../../../types';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';
import RendererPreview from './RendererPreview.vue';

const { t } = useBuilderI18n();

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
	frame?: BlockFrame;
}>();

// A button without a label is an empty sliver in the email; show what goes there.
const shown = computed(() => {
	const content = props.block.content as ButtonBlockContent;
	return content.text
		? props.block
		: ({
				...props.block,
				content: { ...content, text: t('builder.canvas.preview.buttonText') },
			} as EditorBlock);
});
</script>

<template>
	<RendererPreview :block="shown" :theme="theme" :frame="frame" />
</template>
