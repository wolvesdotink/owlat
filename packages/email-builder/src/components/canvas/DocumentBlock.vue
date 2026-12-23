<script setup lang="ts">
import { computed, inject, type Component } from 'vue';
import type { BlockFrame } from '@owlat/email-renderer';
import type { EditorBlock, EmailTheme, Variable, SlashCommand } from '../../types';
import type { ParentContext } from './types';
import InlineTextEditor from './InlineTextEditor.vue';

// Preview components
import TextPreview from './previews/TextPreview.vue';
import ImagePreview from './previews/ImagePreview.vue';
import ButtonPreview from './previews/ButtonPreview.vue';
import SpacerPreview from './previews/SpacerPreview.vue';
import SocialPreview from './previews/SocialPreview.vue';
import AccordionPreview from './previews/AccordionPreview.vue';
import ColumnsPreview from './previews/ColumnsPreview.vue';
import ContainerPreview from './previews/ContainerPreview.vue';
import HeroPreview from './previews/HeroPreview.vue';
import RendererPreview from './previews/RendererPreview.vue';
import IframePreview from './previews/IframePreview.vue';

const previewComponents: Record<string, Component> = {
	text: TextPreview,
	image: ImagePreview,
	button: ButtonPreview,
	divider: RendererPreview,
	spacer: SpacerPreview,
	social: SocialPreview,
	menu: RendererPreview,
	list: RendererPreview,
	progressBar: RendererPreview,
	accordion: AccordionPreview,
	columns: ColumnsPreview,
	container: ContainerPreview,
	hero: HeroPreview,
	// These hold author HTML and controls, or come from a plugin: a sandboxed
	// frame each. They are rare enough in one email for its cost.
	table: IframePreview,
	rawHtml: IframePreview,
	video: IframePreview,
	carousel: IframePreview,
};

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
	/** Where a nested Block sits. A root Block has none. */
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

const previewComponent = computed(() => {
	return previewComponents[props.block.type] || IframePreview;
});

// A nested text Block being edited inline shows the editor in place of its
// preview. The canvas mounts the editor for a root Block itself.
const isInlineEditing = computed(
	() => !!props.frame && props.inlineEditBlockId === props.block.id && props.block.type === 'text'
);

const registerInlineEditor = inject<(ref: { el: HTMLElement } | null) => void>(
	'registerInlineEditor',
	() => {}
);

function handleInlineEditorRef(comp: unknown) {
	const el = (comp as { el?: HTMLElement | null } | null)?.el;
	if (el) registerInlineEditor({ el });
}
</script>

<template>
	<InlineTextEditor
		v-if="isInlineEditing"
		:ref="handleInlineEditorRef"
		:block="block"
		:theme="theme"
		:frame="frame"
		:variables="variables"
		@exit="emit('exit-inline-edit')"
		@slash-command-select="(cmd: SlashCommand) => emit('slash-command-select', cmd, block.id)"
		@insert-block-after="emit('insert-block-after', block.id)"
		@open-link-dialog="emit('open-link-dialog', block.id)"
	/>
	<component
		v-else
		:is="previewComponent"
		:block="block"
		:theme="theme"
		:frame="frame"
		:selected-nested-item-id="selectedNestedItemId"
		:inline-edit-block-id="inlineEditBlockId"
		:variables="variables"
		@select-nested="
			(payload: { itemId: string; context: ParentContext; element: HTMLElement }) =>
				emit('select-nested', payload)
		"
		@update-children="
			(blockId: string, children: unknown[]) => emit('update-children', blockId, children)
		"
		@double-click-block="(id: string) => emit('double-click-block', id)"
		@exit-inline-edit="emit('exit-inline-edit')"
		@slash-command-select="
			(cmd: SlashCommand, blockId: string) => emit('slash-command-select', cmd, blockId)
		"
		@insert-block-after="(id: string) => emit('insert-block-after', id)"
		@open-link-dialog="(id: string) => emit('open-link-dialog', id)"
	/>
</template>
