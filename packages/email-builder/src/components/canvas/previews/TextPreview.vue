<script setup lang="ts">
import { computed } from 'vue';
import type { BlockFrame } from '@owlat/email-renderer';
import type { EditorBlock, EmailTheme, TextBlockContent } from '../../../types';
import { EDITABLE_MARK } from '../../../utils/canvasFragment';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';
import RenderedText from '../RenderedText.vue';

const { t } = useBuilderI18n();

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
	frame?: BlockFrame;
}>();

const html = computed(() => (props.block.content as TextBlockContent).html || EDITABLE_MARK);
</script>

<template>
	<RenderedText class="text-preview" :block="block" :theme="theme" :frame="frame" :html="html">
		<span v-if="html === EDITABLE_MARK" class="opacity-40">{{
			t('builder.canvas.preview.textPlaceholder')
		}}</span>
	</RenderedText>
</template>
