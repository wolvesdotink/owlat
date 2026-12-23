<script setup lang="ts">
import { computed } from 'vue';
import type { BlockFrame } from '@owlat/email-renderer';
import type {
	EditorBlock,
	EmailTheme,
	ColumnsBlockContent,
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

const content = computed(() => props.block.content as ColumnsBlockContent);
const columns = computed(() =>
	Array.from({ length: content.value.columnCount }, (_, i) => content.value.columns[i] ?? [])
);

// Widths, gaps, direction and each column's box are the renderer's.
const rendered = useCanvasBlock(() => ({
	block: {
		...props.block,
		content: {
			...content.value,
			columns: columns.value.map((_, i) => [listStandIn(`column-${i}`)]),
		},
	} as EditorBlock,
	theme: props.theme,
	frame: props.frame,
}));

function handleColumnReorder(colIdx: number, newItems: unknown[]) {
	const newColumns = [...content.value.columns];
	newColumns[colIdx] = newItems as ColumnsBlockContent['columns'][number];
	emit('update-children', props.block.id, newColumns);
}
</script>

<template>
	<RenderedBlock :html="rendered.html" :theme="theme">
		<NestedBlockList
			v-for="(col, colIdx) in columns"
			:key="colIdx"
			:slot="`column-${colIdx}`"
			:items="col"
			:group="`column-${block.id}-${colIdx}`"
			:context="{ type: 'column', parentId: block.id, columnIndex: colIdx }"
			:frame="rendered.frames[`column-${colIdx}`]"
			:empty-text="t('builder.canvas.preview.emptyColumn')"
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
			@reorder="(newItems) => handleColumnReorder(colIdx, newItems)"
		/>
	</RenderedBlock>
</template>
