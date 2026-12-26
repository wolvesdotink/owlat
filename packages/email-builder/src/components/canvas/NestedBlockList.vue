<script setup lang="ts">
/**
 * The editable children of a composite Block (columns, container, hero): each
 * one selectable, draggable and, for text, editable in place. The composite's
 * own box comes from the renderer, so nothing here may take up space: a border
 * or margin around an item would move everything below it off the email. The
 * email's font reaches the root element, which puts the app's font back for the
 * editor's own parts.
 *
 * Keep the root a single node, without a comment beside it: the parent's `slot`
 * attribute falls through to it, and Vue drops that on a multi-node root.
 */
import { defineAsyncComponent, inject } from 'vue';
import { VueDraggable } from 'vue-draggable-plus';
import type { BlockFrame } from '@owlat/email-renderer';
import type { EditorBlock, EmailTheme, Variable, SlashCommand } from '../../types';
import type { ParentContext } from './types';

// Lazy import to break circular dependency (DocumentBlock imports the previews)
const DocumentBlock = defineAsyncComponent(() => import('./DocumentBlock.vue'));

const props = defineProps<{
	items: { id: string; type: string; content: unknown }[];
	/** Sortable group: items move only within their own list. */
	group: string;
	context: ParentContext;
	theme: Required<EmailTheme>;
	frame?: BlockFrame;
	emptyText: string;
	selectedNestedItemId?: string | null;
	inlineEditBlockId?: string | null;
	variables?: Variable[];
}>();

const emit = defineEmits<{
	(e: 'reorder', items: unknown[]): void;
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

// Nested items register their element like root Blocks do, so the toolbar
// can anchor to a selected item at any depth.
const setBlockElement = inject<(blockId: string, el: HTMLElement | null) => void>(
	'setBlockElement',
	() => {}
);

function handleSelect(itemId: string, event: MouseEvent) {
	event.stopPropagation();
	emit('select-nested', {
		itemId,
		context: props.context,
		element: event.currentTarget as HTMLElement,
	});
}

// Double-clicking a nested text Block opens it in the inline editor, in place.
function handleDoubleClick(item: { id: string; type: string }) {
	if (item.type === 'text') emit('double-click-block', item.id);
}
</script>

<template>
	<div class="font-sans text-left text-text-primary">
		<VueDraggable
			v-if="items.length > 0"
			:model-value="items"
			:group="group"
			handle=".drag-handle"
			:animation="150"
			ghost-class="opacity-30"
			@update:model-value="(newItems: unknown[]) => emit('reorder', newItems)"
		>
			<div
				v-for="item in items"
				:key="item.id"
				class="relative group/nested-block outline outline-1 -outline-offset-1 transition-[outline-color] duration-(--motion-fast)"
				:data-block-id="item.id"
				:ref="(el) => setBlockElement(item.id, el as HTMLElement | null)"
				:class="
					item.id === selectedNestedItemId
						? 'outline-brand'
						: 'outline-transparent hover:outline-border-subtle'
				"
				@click="(e) => handleSelect(item.id, e)"
				@dblclick="handleDoubleClick(item)"
			>
				<DocumentBlock
					:block="{ id: item.id, type: item.type, content: item.content } as EditorBlock"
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
			</div>
		</VueDraggable>
		<div
			v-else
			data-canvas-only
			class="flex items-center justify-center min-h-[60px] border-2 border-dashed border-border-subtle rounded text-2xs p-2 text-center text-text-tertiary"
		>
			<!-- Only the text has a fill, so the background of the list's block shows. -->
			<span class="px-1.5 py-1 rounded bg-bg-surface">{{ emptyText }}</span>
		</div>
	</div>
</template>
