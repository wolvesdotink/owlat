<script setup lang="ts">
import { computed } from 'vue';
import { ImageIcon } from '@coolicons/vue';
import type { BlockFrame } from '@owlat/email-renderer';
import type {
	EditorBlock,
	EmailTheme,
	HeroBlockContent,
	Variable,
	SlashCommand,
} from '../../../types';
import type { ParentContext } from '../types';
import { listStandIn, useCanvasBlock } from '../../../composables/useCanvasBlock';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';
import NestedBlockList from '../NestedBlockList.vue';
import RenderedBlock from '../RenderedBlock.vue';

const { t } = useBuilderI18n();

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
	frame?: BlockFrame;
	selectedNestedItemId?: string | null;
	inlineEditBlockId?: string | null;
	variables?: Variable[];
}>();

const emit = defineEmits<{
	(
		e: 'select-nested',
		payload: { itemId: string; context: ParentContext; element: HTMLElement }
	): void;
	(e: 'update-children', blockId: string, children: unknown[]): void;
	(e: 'double-click-block', blockId: string): void;
	(e: 'exit-inline-edit'): void;
	(e: 'slash-command-select', command: SlashCommand, blockId: string): void;
	(e: 'insert-block-after', blockId: string): void;
	(e: 'open-link-dialog', blockId: string): void;
}>();

const items = computed(() => (props.block.content as HeroBlockContent).items ?? []);

// An empty hero without a background is an invisible box; say what it can hold.
const isBare = computed(() => {
	const content = props.block.content as HeroBlockContent;
	const { backgroundImage, backgroundGradient, overlayColor } = content;
	return items.value.length === 0 && !backgroundImage && !backgroundGradient && !overlayColor;
});

// The box, its padding, background and width are the renderer's.
const rendered = useCanvasBlock(() => ({
	block: {
		...props.block,
		content: { ...props.block.content, items: [listStandIn('items')] },
	} as EditorBlock,
	theme: props.theme,
	frame: props.frame,
}));
</script>

<template>
	<RenderedBlock :html="rendered.html" :theme="theme">
		<div slot="items">
			<div
				v-if="isBare"
				data-canvas-only
				class="flex flex-col items-center gap-1 pb-3 font-sans text-text-tertiary"
			>
				<ImageIcon :size="32" />
				<span class="text-xs">{{ t('builder.canvas.preview.heroImage') }}</span>
			</div>
			<NestedBlockList
				:items="items"
				:group="`hero-${block.id}`"
				:context="{ type: 'container', parentId: block.id }"
				:frame="rendered.frames['items']"
				:empty-text="t('builder.canvas.preview.emptyContainer')"
				:theme="theme"
				:selected-nested-item-id="selectedNestedItemId"
				:inline-edit-block-id="inlineEditBlockId"
				:variables="variables"
				@select-nested="(payload) => emit('select-nested', payload)"
				@update-children="(blockId, children) => emit('update-children', blockId, children)"
				@double-click-block="(id) => emit('double-click-block', id)"
				@exit-inline-edit="emit('exit-inline-edit')"
				@slash-command-select="(cmd, blockId) => emit('slash-command-select', cmd, blockId)"
				@insert-block-after="(id) => emit('insert-block-after', id)"
				@open-link-dialog="(id) => emit('open-link-dialog', id)"
				@reorder="(newItems) => emit('update-children', block.id, newItems)"
			/>
		</div>
	</RenderedBlock>
</template>
