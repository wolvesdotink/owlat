<script setup lang="ts">
/** Says on the canvas that a Block is not shown to everyone; the Block's own label says it too. */
import { FilterIcon } from '@coolicons/vue';

defineProps<{ text: string }>();
</script>

<template>
	<div
		class="pointer-events-none absolute -bottom-2.5 right-2 z-[5] inline-flex max-w-[80%] items-center gap-1 rounded border border-border-default bg-bg-elevated px-1.5 text-2xs leading-4 font-medium text-text-secondary shadow-sm"
		data-testid="block-condition"
		aria-hidden="true"
	>
		<FilterIcon :size="10" class="shrink-0" />
		<span class="truncate">{{ text }}</span>
	</div>
</template>
