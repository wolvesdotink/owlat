<script setup lang="ts">
import { computed } from 'vue';
import type { ColumnsBlockContent, ColumnStyle } from '../../../types';
import ColorField from './ColorField.vue';
import FieldLabel from '../../ui/FieldLabel.vue';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';

const { t } = useBuilderI18n();

const props = defineProps<{
	content: ColumnsBlockContent;
	/** The colour of a column this field sets. */
	property: 'backgroundColor' | 'darkBackgroundColor' | 'darkTextColor';
	/** The visible field label, used as the group's legend. */
	label: string;
}>();

const emit = defineEmits<{
	(e: 'update', value: ColumnStyle[]): void;
}>();

// Styles of columns that are switched off stay in the list, so they are back
// with the column.
const styles = computed<ColumnStyle[]>(() => {
	const stored = props.content.columnStyles ?? [];
	const length = Math.max(props.content.columnCount, stored.length);
	return Array.from({ length }, (_, index) => stored[index] ?? {});
});

function update(index: number, color: string) {
	emit(
		'update',
		styles.value.map((style, i) => (i === index ? { ...style, [props.property]: color } : style))
	);
}
</script>

<template>
	<fieldset class="flex flex-col gap-2.5 border-none p-0 m-0 min-w-0">
		<legend
			class="p-0 mb-[5px] text-caption font-medium leading-none text-text-primary tracking-[-0.01em]"
		>
			{{ label }}
		</legend>
		<div v-for="column in content.columnCount" :key="column" class="flex flex-col gap-[5px]">
			<FieldLabel size="sm">{{
				t('builder.panel.columnColor.column', { index: column })
			}}</FieldLabel>
			<ColorField
				:value="styles[column - 1]?.[property] ?? ''"
				:label="t('builder.panel.columnColor.field', { field: label, index: column })"
				@update="(color) => update(column - 1, color)"
			/>
		</div>
	</fieldset>
</template>
