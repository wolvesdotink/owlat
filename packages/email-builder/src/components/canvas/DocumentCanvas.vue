<script setup lang="ts">
import UiTooltip from '@owlat/ui/components/ui/Tooltip.vue';
import { computed, ref, watch, nextTick, inject, toRaw } from 'vue';
import type {
	EditorBlock,
	EmailTheme,
	Variable,
	SlashCommand,
	BlockType,
	RemoteBlockMark as RemoteMark,
} from '../../types';
import type { ParentContext } from './types';
import DocumentBlock from './DocumentBlock.vue';
import RemoteBlockMark from './RemoteBlockMark.vue';
import BlockConditionBadge from './BlockConditionBadge.vue';
import DragHandle from './DragHandle.vue';
import BlockPlaceholder from './BlockPlaceholder.vue';
import BlockInsertPoint from './BlockInsertPoint.vue';
import InlineTextEditor from './InlineTextEditor.vue';
import CanvasEmptyState from './CanvasEmptyState.vue';
import { useDraggable } from 'vue-draggable-plus';
import { LinkIcon } from '@coolicons/vue';
import { blockAccessibleLabel } from '../../utils/blockLabel';
import {
	CONDITION_CONTEXT_KEY,
	conditionOf,
	describeCondition,
	type ProvidedConditionContext,
} from '../../utils/blockCondition';
import { repeatOf } from '../../utils/blockRepeat';
import { getBlock } from '../../registry';
import { routeCanvasPaste } from '../../utils/canvasPaste';
import { isEditableTarget, nextListboxIndex } from '../../utils/canvasListboxNav';
import {
	buildLinkedBlockIndex,
	LINKED_BLOCK_INDEX_KEY,
	type CanvasDisplayItem,
	type LinkedBlockIndex,
} from '../../composables/useLinkedBlocks';
import { useBuilderI18n } from '../../i18n/useBuilderI18n';

const { t, label } = useBuilderI18n();

const props = defineProps<{
	blocks: EditorBlock[];
	selectedBlockId: string | null;
	selectedNestedItemId?: string | null;
	theme: Required<EmailTheme>;
	inlineEditBlockId?: string | null;
	variables?: Variable[];
	/** Restrict the insertable palette to this allowlist (EmailBuilderConfig.blockTypes). Undefined = all. */
	blockTypes?: BlockType[];
	/** The canvas takes pasted images; otherwise they are left to the host. */
	acceptsImagePaste?: boolean;
	/** Other people on root blocks, keyed by block id (co-editing). */
	remoteMarks?: Record<string, RemoteMark>;
}>();

const emit = defineEmits<{
	(e: 'update:blocks', blocks: EditorBlock[]): void;
	(e: 'select', blockId: string): void;
	(
		e: 'select-nested',
		payload: { itemId: string; context: ParentContext; element: HTMLElement }
	): void;
	(e: 'clear-selection'): void;
	(e: 'update-children', blockId: string, children: unknown[]): void;
	(e: 'double-click-block', blockId: string): void;
	(e: 'exit-inline-edit'): void;
	(e: 'slash-command-select', command: SlashCommand, blockId: string): void;
	(e: 'add-text-block'): void;
	(e: 'insert-block-after', blockId: string): void;
	(e: 'insert-block-at', type: BlockType, afterBlockId: string): void;
	(e: 'open-link-dialog', blockId: string): void;
	(e: 'paste-image', file: File): void;
	(e: 'paste-rich-content', html: string): void;
}>();

const sendLogic = inject<ProvidedConditionContext | undefined>(CONDITION_CONTEXT_KEY, undefined);

/** The Block's condition as a sentence; empty when everyone sees the Block. */
function conditionText(block: EditorBlock): string {
	const condition = conditionOf(block);
	return condition ? describeCondition(condition, props.variables ?? [], t) : '';
}

/** That the Block repeats, and for what; empty when it does not. */
function repeatText(block: EditorBlock): string {
	const repeat = repeatOf(block);
	if (!repeat) return '';
	if (sendLogic && !sendLogic.value.sendsLists) return t('builder.repeat.badgeLeftOut');
	const list = props.variables?.find(({ key }) => key === repeat.variable)?.label;
	return t('builder.repeat.badge', { list: list ?? repeat.variable });
}

function blockName(block: EditorBlock): string {
	return [blockAccessibleLabel(block, { t, label }), conditionText(block), repeatText(block)]
		.filter(Boolean)
		.join('. ');
}

// The sheet's side padding (`px-10`) and a Block's border (`border-2`) lie
// outside the email's width, so a Block has as much room as in the email and
// its text wraps at the same words.
const CANVAS_CHROME_WIDTH = 2 * 40 + 2 * 2;
const canvasWidth = computed(() => (props.theme.baseWidth ?? 600) + CANVAS_CHROME_WIDTH);

// Dragging state for hiding insert points
const isDragging = ref(false);

// Expose the inner element for sidebar positioning
const canvasInnerRef = ref<HTMLElement | null>(null);
defineExpose({ canvasInnerElement: canvasInnerRef });

// Linked block state: one index over the root Blocks (shared by EmailBuilder
// when it indexes this same array), so the per-Block template lookups below
// are map reads and a selection change reuses the index untouched.
const sharedLinkedIndex = inject(LINKED_BLOCK_INDEX_KEY, null);
const linkedIndex = computed<LinkedBlockIndex>(() => {
	const shared = sharedLinkedIndex?.value;
	if (shared && toRaw(shared.source) === toRaw(props.blocks)) return shared;
	return buildLinkedBlockIndex(props.blocks);
});
const isLinkedBlockFn = (id: string) => !!linkedIndex.value.byId.get(id)?.groupId;
const isFirstInLinkedGroup = (id: string) => !!linkedIndex.value.byId.get(id)?.isFirstInGroup;
const isLastInLinkedGroup = (id: string) => !!linkedIndex.value.byId.get(id)?.isLastInGroup;
const requestDetachLinkedBlock = inject<(id: string) => void>('requestDetachLinkedBlock', () => {});
const setBlockElement = inject<(blockId: string, el: HTMLElement | null) => void>(
	'setBlockElement',
	() => {}
);

// Register inline editor ref with parent EmailBuilder
const registerInlineEditor = inject<(ref: { el: HTMLElement } | null) => void>(
	'registerInlineEditor',
	() => {}
);

// Group linked blocks into single draggable units (built with the index above)
type DisplayItem = CanvasDisplayItem;

const displayItems = computed<DisplayItem[]>(() => linkedIndex.value.displayItems);

// Direct ref for Sortable.js — no VueDraggable component overhead
const containerRef = ref<HTMLElement | null>(null);
const dragList = ref<DisplayItem[]>([]);

// Sync parent → dragList with guard to prevent re-emission
let isExternalSync = false;
watch(
	displayItems,
	(newItems) => {
		isExternalSync = true;
		dragList.value = [...newItems];
		nextTick(() => {
			isExternalSync = false;
		});
	},
	{ immediate: true }
);

// Initialize Sortable.js directly via composable
useDraggable(containerRef, dragList, {
	group: { name: 'canvas', put: true },
	handle: '.drag-handle',
	animation: 200,
	ghostClass: 'document-canvas__ghost',
	onStart: () => {
		isDragging.value = true;
	},
	onEnd: () => {
		syncDragListToParent();
		nextTick(() => {
			isDragging.value = false;
		});
	},
	onAdd: () => {
		syncDragListToParent();
	},
});

function syncDragListToParent() {
	if (isExternalSync) return;
	const normalized: DisplayItem[] = dragList.value.map((item: DisplayItem | EditorBlock) => {
		if ('blocks' in item && Array.isArray(item.blocks)) return item as DisplayItem;
		if ('type' in item && 'content' in item) {
			return { id: item.id, blocks: [item] };
		}
		return item as DisplayItem;
	});
	const newBlocks = normalized.flatMap((item) => item.blocks);
	if (
		newBlocks.length === props.blocks.length &&
		newBlocks.every((b, i) => b.id === props.blocks[i]!.id)
	) {
		return;
	}
	emit('update:blocks', newBlocks);
}

function handleCanvasClick(event: MouseEvent) {
	const target = event.target as HTMLElement;
	if (
		target.classList.contains('document-canvas__bg') ||
		target.classList.contains('document-canvas__inner')
	) {
		emit('clear-selection');
	}
}

function handlePaste(event: ClipboardEvent) {
	routeCanvasPaste(event, {
		image: props.acceptsImagePaste ? (file) => emit('paste-image', file) : undefined,
		html: (html) => emit('paste-rich-content', html),
	});
}

function handleBlockSelect(blockId: string, event: MouseEvent) {
	event.stopPropagation();
	emit('select', blockId);
}

function handleBlockDoubleClick(blockId: string, blockType: string) {
	if (blockType === 'text') {
		emit('double-click-block', blockId);
	}
}

// Ref callback to register block elements. The same elements are the focusable
// blocks, so keep a local map for focus management instead of re-querying by
// id (block ids come from the host and are not selector-safe).
const focusableBlocks = new Map<string, HTMLElement>();

function setBlockRef(blockId: string, el: HTMLElement | null) {
	if (el) focusableBlocks.set(blockId, el);
	else focusableBlocks.delete(blockId);
	setBlockElement(blockId, el);
}

// ---------------------------------------------------------------------------
// List semantics: roving tabindex + focus that tracks selection
// ---------------------------------------------------------------------------

/**
 * Roving tabindex. Exactly one block is tabbable so the canvas is a single
 * Tab stop; with nothing selected that is the first block, which is where
 * arrow navigation starts from.
 */
function blockTabIndex(blockId: string): number {
	if (props.selectedBlockId) return props.selectedBlockId === blockId ? 0 : -1;
	return props.blocks[0]?.id === blockId ? 0 : -1;
}

/**
 * List navigation, listbox-style: arrows, Home and End move the selection.
 * Alt+Arrow is deliberately left alone — the editor's global keydown routing
 * (utils/editorKeyboard) uses it to *move* the selected block, so here it must
 * not also move the selection.
 */
function handleListKeydown(event: KeyboardEvent) {
	if (event.altKey || event.metaKey || event.ctrlKey) return;
	if (isEditableTarget(event.target)) return;

	const blocks = props.blocks;
	const current = blocks.findIndex((b) => b.id === props.selectedBlockId);
	const next = nextListboxIndex(event.key, current, blocks.length);
	if (next === null) return;

	event.preventDefault();
	const target = blocks[next];
	if (target && target.id !== props.selectedBlockId) emit('select', target.id);
}

// Focus follows selection, so the block a screen reader announces is the block
// the keyboard acts on. Focus is only pulled when it already lives inside the
// canvas (or nowhere) — a selection driven from the toolbar or a panel field
// must not yank focus out of the control the user is operating.
watch(
	() => props.selectedBlockId,
	(blockId) => {
		if (!blockId || props.inlineEditBlockId === blockId) return;
		const active = document.activeElement;
		if (active && active !== document.body && !containerRef.value?.contains(active)) return;
		nextTick(() => {
			const el = focusableBlocks.get(blockId);
			if (el && el !== document.activeElement) el.focus({ preventScroll: true });
		});
	}
);

// Track inline editor refs from InlineTextEditor
type InlineEditorComponentRef = {
	el?: HTMLElement | { value?: HTMLElement | null } | null;
} | null;

const inlineEditorComps = ref<Map<string, InlineEditorComponentRef>>(new Map());
function handleInlineEditorMounted(blockId: string, comp: InlineEditorComponentRef) {
	inlineEditorComps.value.set(blockId, comp);
	const el = comp?.el;
	const htmlEl = el && (('value' in el ? el.value : el) as HTMLElement | null);
	if (htmlEl) {
		registerInlineEditor({ el: htmlEl });
	}
}
</script>

<template>
	<div
		class="document-canvas__bg flex-1 overflow-y-auto flex justify-center p-6 scrollbar-thin-overlay bg-bg-base"
		@click="handleCanvasClick"
		@paste="handlePaste"
	>
		<div
			ref="canvasInnerRef"
			class="document-canvas__inner max-w-full min-h-[200px]"
			:style="{ width: `${canvasWidth}px` }"
		>
			<div
				class="relative rounded-lg shadow-[0_1px_4px_rgba(0,0,0,0.08)] px-10 py-6"
				:style="{ backgroundColor: theme.backgroundColor || '#ffffff' }"
			>
				<!-- Its own surface: on a dark email background the subject went dark on dark. -->
				<div
					v-if="$slots['subject-fields']"
					class="-mx-10 -mt-6 mb-2 px-10 pt-6 pb-2 rounded-t-lg bg-bg-elevated"
				>
					<slot name="subject-fields" />
				</div>

				<!--
					The block list is a list, not a listbox: a block is a container of
					real controls (drag handle, detach button, the inline text editor's
					contenteditable), and an `option` makes every one of its descendants
					presentational — they would all vanish from the a11y tree. So: one
					`listitem` per draggable unit (Sortable's own element, which also
					keeps the hover-only insert point inside the item instead of
					dangling as a stray child of the list), each block inside it a named
					`group` carrying `aria-current` for the selection and the roving
					tabindex that keeps the canvas a single Tab stop.
				-->
				<div
					ref="containerRef"
					role="list"
					:aria-label="t('builder.canvas.blocks')"
					@keydown="handleListKeydown"
				>
					<div v-for="item in displayItems" :key="item.id" role="listitem">
						<div
							v-for="block in item.blocks"
							:key="block.id"
							:ref="(el) => setBlockRef(block.id, el as HTMLElement)"
							role="group"
							:aria-current="selectedBlockId === block.id ? 'true' : undefined"
							:aria-label="blockName(block)"
							:tabindex="blockTabIndex(block.id)"
							:class="[
								'relative group/block transition-[border-color,box-shadow] duration-(--motion-moderate) rounded-md eb-canvas-block',
								isLinkedBlockFn(block.id)
									? [
											'border-x-2 border-y-0 border-dashed border-border-default my-0 rounded-none',
											isFirstInLinkedGroup(block.id) && 'border-t-2 rounded-t-md mt-2',
											isLastInLinkedGroup(block.id) && 'border-b-2 rounded-b-md mb-1',
											isFirstInLinkedGroup(block.id) &&
												isLastInLinkedGroup(block.id) &&
												'!rounded-md',
											selectedBlockId === block.id && '!border-brand',
											selectedBlockId !== block.id && 'hover:border-border-strong',
										]
									: [
											'border-2 my-0.5',
											selectedBlockId === block.id || inlineEditBlockId === block.id
												? 'border-brand shadow-[0_0_0_1px_rgba(196,120,90,0.15)]'
												: 'border-transparent hover:border-border-subtle',
										],
							]"
							:data-block-id="block.id"
							@click="(e) => handleBlockSelect(block.id, e)"
							@dblclick="() => handleBlockDoubleClick(block.id, block.type)"
						>
							<!-- Drag handle -->
							<DragHandle
								v-if="!isLinkedBlockFn(block.id) || isFirstInLinkedGroup(block.id)"
								:visible="selectedBlockId === block.id"
							/>

							<RemoteBlockMark v-if="remoteMarks?.[block.id]" :mark="remoteMarks[block.id]!" />

							<BlockConditionBadge
								v-if="conditionOf(block) || repeatOf(block)"
								:condition="conditionText(block)"
								:repeat="repeatText(block)"
							/>

							<!-- Block type label -->
							<div
								v-if="selectedBlockId === block.id && inlineEditBlockId !== block.id"
								class="absolute -top-2.5 left-2 text-2xs leading-4 font-semibold py-0 px-2 rounded bg-text-primary text-text-inverse uppercase z-[5] shadow-sm animate-eb-slide-up"
							>
								{{ label(getBlock(block.type)?.label ?? block.type) }}
							</div>

							<!-- Linked group header -->
							<div
								v-if="isLinkedBlockFn(block.id) && isFirstInLinkedGroup(block.id)"
								class="absolute -top-[9px] left-3 z-[6] inline-flex items-center gap-1 bg-bg-elevated px-1.5"
							>
								<span
									class="text-2xs font-semibold text-text-tertiary uppercase whitespace-nowrap tracking-[0.02em]"
								>
									{{ block.savedBlockRef?.blockName || t('builder.toolbar.linkedBlock') }}
								</span>
								<UiTooltip :text="t('builder.toolbar.detach')">
									<button
										class="inline-flex items-center justify-center w-[18px] h-[18px] p-0 text-text-tertiary bg-transparent border-none rounded-[3px] cursor-pointer transition-colors duration-(--motion-fast) hover:text-brand hover:bg-brand/10"
										:aria-label="
											t('builder.canvas.detachBlock', {
												block: block.savedBlockRef?.blockName || t('builder.canvas.linkedBlock'),
											})
										"
										type="button"
										@click.stop="requestDetachLinkedBlock(block.id)"
									>
										<LinkIcon :size="12" />
									</button>
								</UiTooltip>
							</div>

							<!-- Block content: inline text editor or preview -->
							<div v-if="inlineEditBlockId === block.id && block.type === 'text'" class="relative">
								<InlineTextEditor
									:ref="
										(comp) =>
											comp &&
											handleInlineEditorMounted(
												block.id,
												comp as unknown as InlineEditorComponentRef
											)
									"
									:block="block"
									:theme="theme"
									:variables="variables"
									@exit="emit('exit-inline-edit')"
									@slash-command-select="
										(cmd: SlashCommand) => emit('slash-command-select', cmd, block.id)
									"
									@insert-block-after="emit('insert-block-after', block.id)"
									@open-link-dialog="emit('open-link-dialog', block.id)"
								/>
							</div>
							<div v-else>
								<DocumentBlock
									:block="block"
									:theme="theme"
									:selected-nested-item-id="selectedNestedItemId"
									:inline-edit-block-id="inlineEditBlockId"
									:variables="variables"
									@select-nested="(payload) => emit('select-nested', payload)"
									@update-children="
										(blockId, children) => emit('update-children', blockId, children)
									"
									@double-click-block="(id) => emit('double-click-block', id)"
									@exit-inline-edit="emit('exit-inline-edit')"
									@slash-command-select="
										(cmd: SlashCommand, blockId: string) =>
											emit('slash-command-select', cmd, blockId)
									"
									@insert-block-after="(id: string) => emit('insert-block-after', id)"
									@open-link-dialog="(id: string) => emit('open-link-dialog', id)"
								/>
							</div>
						</div>
						<!-- Insert point after each block -->
						<BlockInsertPoint
							:after-block-id="item.blocks[item.blocks.length - 1]!.id"
							:is-dragging="isDragging"
							:block-types="blockTypes"
							@insert-block="(type, afterId) => emit('insert-block-at', type, afterId)"
						/>
					</div>
				</div>

				<!-- Block placeholder at bottom -->
				<BlockPlaceholder v-if="blocks.length > 0" @click="emit('add-text-block')" />

				<CanvasEmptyState v-if="blocks.length === 0" @click="emit('add-text-block')" />
			</div>

			<!-- Slot for content below the email canvas (e.g. attachments) -->
			<slot name="after-canvas" />
		</div>
	</div>
</template>

<style>
.document-canvas__ghost {
	opacity: 0.4;
	transform: scale(0.98);
}
</style>
