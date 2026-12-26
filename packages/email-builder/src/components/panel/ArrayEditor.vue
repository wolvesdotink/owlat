<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import type { PropertyField } from '../../schema/types';
import { createArrayItem } from '../../schema/arrayItem';
import { ArrowDownIcon, ArrowUpIcon, DragVerticalIcon, PlusIcon, TrashIcon } from '@coolicons/vue';
import { VueDraggable } from 'vue-draggable-plus';
import IconButton from '../ui/IconButton.vue';
import ActionButton from '../ui/ActionButton.vue';
import FieldLabel from '../ui/FieldLabel.vue';
import ImageField from './fields/ImageField.vue';
import { pickedPicture, typedPicture } from '../../utils/imageStorage';
import { useBuilderI18n } from '../../i18n/useBuilderI18n';

const { t, label } = useBuilderI18n();

const props = defineProps<{
	field: PropertyField;
	value: unknown[];
}>();

const emit = defineEmits<{
	/**
	 * `order` comes with an added, removed or moved item: the old position of
	 * each item, where a new item has the position after the last old one.
	 */
	(e: 'update', value: unknown[], order?: number[]): void;
}>();

const items = computed(() => {
	if (!Array.isArray(props.value)) return [];
	return props.value;
});

// Primitive string array (string[]): render one text input per item.
const isStringArray = computed(() => {
	if (props.field.itemType === 'string') return true;
	if (props.field.itemType === 'string[]') return false;
	return items.value.length > 0 && typeof items.value[0] === 'string';
});

// Matrix (string[][]): render a row of text inputs, one per cell.
const isMatrix = computed(() => props.field.itemType === 'string[]');

const positions = computed(() => items.value.map((_, index) => index));

function addItem() {
	emit(
		'update',
		[...items.value, createArrayItem(props.field, items.value)],
		[...positions.value, items.value.length]
	);
}

function reorder(order: number[]) {
	emit(
		'update',
		order.map((index) => items.value[index]),
		order
	);
}

function removeItem(index: number) {
	reorder(positions.value.filter((position) => position !== index));
}

function updateItem(index: number, value: unknown) {
	const updated = [...items.value];
	updated[index] = value;
	emit('update', updated);
}

function updateCell(rowIndex: number, cellIndex: number, value: string) {
	const updated = [...items.value];
	const current = updated[rowIndex];
	const row = Array.isArray(current) ? [...current] : [];
	row[cellIndex] = value;
	updated[rowIndex] = row;
	emit('update', updated);
}

function updateItemFields(index: number, patch: Record<string, unknown>) {
	const updated = [...items.value];
	updated[index] = { ...(updated[index] as Record<string, unknown>), ...patch };
	emit('update', updated);
}

// The keyboard route for reordering (the drag handle is pointer-only). Rows
// are keyed by index, so after a move focus is put back on the same button of
// the row the item moved to.
const rootRef = ref<HTMLElement | null>(null);

function moveItem(index: number, delta: -1 | 1) {
	const target = index + delta;
	if (target < 0 || target >= items.value.length) return;
	const order = [...positions.value];
	order[index] = target;
	order[target] = index;
	reorder(order);
	const direction = delta < 0 ? 'up' : 'down';
	nextTick(() => {
		const button = rootRef.value?.querySelector<HTMLButtonElement>(
			`[data-move="${direction}"][data-index="${target}"] button, button[data-move="${direction}"][data-index="${target}"]`
		);
		button?.focus();
	});
}
</script>

<template>
	<div ref="rootRef" class="flex flex-col gap-1">
		<VueDraggable
			:model-value="positions"
			handle=".array-editor-drag-handle"
			:animation="150"
			class="flex flex-col gap-1"
			@update:model-value="(order: number[]) => reorder([...order])"
		>
			<div v-for="(item, index) in items" :key="index" class="group/item flex items-start gap-1 p-1.5 border border-border-subtle rounded-lg bg-bg-surface transition-[border-color] duration-(--motion-fast) hover:border-border-strong">
				<div class="array-editor-drag-handle flex items-center py-1 cursor-grab text-text-tertiary opacity-0 group-hover/item:opacity-100 group-focus-within/item:opacity-100 pointer-coarse:opacity-100 transition-opacity duration-(--motion-fast) active:cursor-grabbing" aria-hidden="true">
					<DragVerticalIcon :size="12" />
				</div>

				<div class="flex-1 flex flex-col gap-1 min-w-0">
					<!-- String array: simple text input -->
					<template v-if="isStringArray">
						<input
							type="text"
							:aria-label="t('builder.panel.array.item', { index: index + 1 })"
							class="w-full py-1 px-1.5 text-xs border border-border-strong rounded bg-bg-surface text-text-primary outline-none pointer-coarse:text-base transition-[border-color] duration-(--motion-fast) focus:border-brand"
							:value="item as string"
							@input="(e) => updateItem(index, (e.target as HTMLInputElement).value)"
						/>
					</template>

					<!-- Matrix (string[][]): one text input per cell -->
					<template v-else-if="isMatrix">
						<div class="flex flex-wrap gap-1">
							<input
								v-for="(cell, cellIndex) in (item as string[])"
								:key="cellIndex"
								type="text"
								:aria-label="t('builder.panel.array.cell', { row: index + 1, cell: cellIndex + 1 })"
								class="min-w-0 flex-1 py-1 px-1.5 text-xs border border-border-strong rounded bg-bg-surface text-text-primary outline-none pointer-coarse:text-base transition-[border-color] duration-(--motion-fast) focus:border-brand"
								:value="cell"
								@input="(e) => updateCell(index, cellIndex, (e.target as HTMLInputElement).value)"
							/>
						</div>
					</template>

					<!-- Object array: render sub-fields -->
					<template v-else-if="field.itemSchema">
						<div
							v-for="subField in field.itemSchema"
							:key="subField.key"
							class="flex flex-col gap-0.5"
						>
							<FieldLabel size="sm">{{ label(subField.label) }}</FieldLabel>
							<!-- Simple text/url sub-fields -->
							<input
								v-if="subField.type === 'text' || subField.type === 'url'"
								:type="subField.type === 'url' ? 'url' : 'text'"
								:aria-label="
									t('builder.panel.array.fieldOfItem', {
										field: label(subField.label),
										index: index + 1,
									})
								"
								class="w-full py-1 px-1.5 text-xs border border-border-strong rounded bg-bg-surface text-text-primary outline-none pointer-coarse:text-base transition-[border-color] duration-(--motion-fast) focus:border-brand"
								:value="(item as Record<string, unknown>)[subField.key] ?? ''"
								:placeholder="subField.placeholder && label(subField.placeholder)"
								@input="
									(e) =>
										updateItemFields(index, {
											[subField.key]: (e.target as HTMLInputElement).value,
										})
								"
							/>
							<!-- Picture sub-field -->
							<ImageField
								v-else-if="subField.type === 'image'"
								compact
								:value="String((item as Record<string, unknown>)[subField.key] ?? '')"
								:label="
									t('builder.panel.array.fieldOfItem', {
										field: label(subField.label),
										index: index + 1,
									})
								"
								:placeholder="subField.placeholder && label(subField.placeholder)"
								@update="(url) => updateItemFields(index, typedPicture(subField, url))"
								@select="(result) => updateItemFields(index, pickedPicture(subField, result))"
							/>
							<!-- Toggle sub-field -->
							<button
								v-else-if="subField.type === 'toggle'"
								class="relative w-7 h-4 rounded-lg border-none cursor-pointer p-0 transition-[background] duration-(--motion-moderate)"
								:class="(item as Record<string, unknown>)[subField.key] ? 'bg-brand' : 'bg-text-tertiary/70'"
								type="button"
								role="switch"
								:aria-label="label(subField.label)"
								:aria-checked="!!(item as Record<string, unknown>)[subField.key]"
								@click="updateItemFields(index, { [subField.key]: !(item as Record<string, unknown>)[subField.key] })"
							>
								<span
									class="absolute top-0.5 left-0.5 w-3 h-3 rounded-full bg-white transition-transform duration-(--motion-moderate)"
									:class="{ 'translate-x-3': (item as Record<string, unknown>)[subField.key] }"
								/>
							</button>
							<!-- Select sub-field -->
							<select
								v-else-if="subField.type === 'select'"
								:aria-label="label(subField.label)"
								class="w-full py-1 px-1.5 text-xs border border-border-strong rounded bg-bg-surface text-text-primary outline-none pointer-coarse:text-base transition-[border-color] duration-(--motion-fast) focus:border-brand"
								:value="(item as Record<string, unknown>)[subField.key] ?? ''"
								@change="(e) => updateItemFields(index, { [subField.key]: (e.target as HTMLSelectElement).value })"
							>
								<option v-for="opt in subField.options" :key="String(opt.value)" :value="opt.value">
									{{ label(opt.label) }}
								</option>
							</select>
						</div>
					</template>
				</div>

				<!-- Row actions: shown on hover, while focus is inside the row (so a
				     keyboard user never lands on an invisible button), and always on
				     touch, where there is no hover. -->
				<div
					class="flex shrink-0 flex-col items-center opacity-0 group-hover/item:opacity-100 group-focus-within/item:opacity-100 pointer-coarse:opacity-100 transition-opacity duration-(--motion-fast)"
				>
					<IconButton
						v-if="items.length > 1"
						:icon="ArrowUpIcon"
						:title="t('builder.panel.array.moveUp', { index: index + 1 })"
						size="sm"
						data-move="up"
						:data-index="index"
						:class="{ invisible: index === 0 }"
						@click="moveItem(index, -1)"
					/>
					<IconButton
						v-if="items.length > 1"
						:icon="ArrowDownIcon"
						:title="t('builder.panel.array.moveDown', { index: index + 1 })"
						size="sm"
						data-move="down"
						:data-index="index"
						:class="{ invisible: index === items.length - 1 }"
						@click="moveItem(index, 1)"
					/>
					<IconButton
						:icon="TrashIcon"
						:title="t('builder.panel.array.remove')"
						:aria-label="t('builder.panel.array.removeItem', { index: index + 1 })"
						size="sm"
						variant="destructive"
						@click="removeItem(index)"
					/>
				</div>
			</div>
		</VueDraggable>

		<ActionButton :icon="PlusIcon" :label="t('builder.panel.array.add')" @click="addItem" />
	</div>
</template>
