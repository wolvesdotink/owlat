<script setup lang="ts">
import { computed } from 'vue';
import type { TableBlockContent } from '../../../types';
import { tableColumnCount, withColumnHidden } from '../../../utils/tableColumns';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';

const { t } = useBuilderI18n();

const props = defineProps<{
	content: TableBlockContent;
	/** The visible field label, used as the group's legend. */
	label: string;
}>();

const emit = defineEmits<{
	(e: 'update', value: number[]): void;
}>();

const columns = computed(() => {
	const hidden = new Set(props.content.hideOnMobileColumns ?? []);
	const list = Array.from({ length: tableColumnCount(props.content) }, (_, index) => ({
		name:
			props.content.headers?.[index]?.trim() ||
			t('builder.panel.hiddenColumns.column', { index: index + 1 }),
		hidden: hidden.has(index),
	}));
	const visible = list.filter((column) => !column.hidden).length;
	return list.map((column) => ({ ...column, locked: !column.hidden && visible === 1 }));
});

function toggle(index: number, event: Event) {
	emit(
		'update',
		withColumnHidden(props.content, index, (event.target as HTMLInputElement).checked)
	);
}
</script>

<template>
	<fieldset v-if="columns.length > 0" class="flex flex-col border-none p-0 m-0 min-w-0">
		<legend
			class="p-0 mb-[5px] text-caption font-medium leading-none text-text-primary tracking-[-0.01em]"
		>
			{{ label }}
		</legend>
		<label
			v-for="(column, index) in columns"
			:key="index"
			class="flex items-center gap-2 py-1 pointer-coarse:min-h-11 text-caption text-text-primary"
			:class="column.locked ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'"
		>
			<input
				type="checkbox"
				class="h-4 w-4 shrink-0 m-0 accent-brand focus-visible:outline-2 focus-visible:outline-brand focus-visible:outline-offset-2"
				:checked="column.hidden"
				:disabled="column.locked"
				@change="toggle(index, $event)"
			/>
			<span class="min-w-0 truncate">{{ column.name }}</span>
		</label>
		<p class="text-2xs leading-[1.4] text-text-tertiary m-0 mt-1">
			{{ t('builder.panel.hiddenColumns.help') }}
		</p>
	</fieldset>
</template>
