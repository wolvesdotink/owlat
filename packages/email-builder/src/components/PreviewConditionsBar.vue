<script setup lang="ts">
/** Says above the preview that Blocks are missing, and why, and shows them. */
import { FilterIcon } from '@coolicons/vue';
import { computed } from 'vue';
import { useBuilderI18n } from '../i18n/useBuilderI18n';
import type { LeftOutBlocks } from '../utils/previewConditions';

const props = defineProps<LeftOutBlocks & { showsEveryBlock: boolean }>();
const emit = defineEmits<{ (e: 'update:shows-every-block', value: boolean): void }>();

const { t } = useBuilderI18n();

const message = computed(() => {
	if (props.showsEveryBlock) return t('builder.preview.conditions.all');
	const reasons = [
		{ key: 'builder.preview.conditions.leftOut', count: props.byCondition },
		{ key: 'builder.preview.conditions.withoutEntries', count: props.byList },
	];
	return reasons
		.filter(({ count }) => count > 0)
		.map(({ key, count }) => t(key, { count }))
		.join(' ');
});
</script>

<template>
	<div
		class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 border-b border-border-subtle bg-bg-surface text-caption text-text-secondary"
		data-testid="preview-conditions"
	>
		<span class="flex items-center gap-1.5" role="status">
			<FilterIcon :size="13" class="shrink-0 text-text-tertiary" aria-hidden="true" />
			{{ message }}
		</span>
		<button
			type="button"
			class="p-0 bg-transparent border-none text-caption font-medium text-brand cursor-pointer hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
			@click="emit('update:shows-every-block', !showsEveryBlock)"
		>
			{{
				showsEveryBlock
					? t('builder.preview.conditions.showSent')
					: t('builder.preview.conditions.showAll')
			}}
		</button>
	</div>
</template>
