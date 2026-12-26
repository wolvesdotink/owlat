<script setup lang="ts">
/** The line between two parts of the sending picture; it points down on a phone. */
import { ChevronDownIcon, ChevronRightIcon } from '@coolicons/vue';

withDefaults(defineProps<{ state?: 'active' | 'waiting' | 'idle' }>(), { state: 'active' });

const LINE = {
	active: 'border-solid border-success/60',
	waiting: 'border-dashed border-warning/60',
	idle: 'border-dashed border-border-strong',
} as const;
const HEAD = {
	active: 'text-success',
	waiting: 'text-warning',
	idle: 'text-text-tertiary',
} as const;
</script>

<template>
	<div class="flex flex-col items-center md:flex-row" aria-hidden="true">
		<span
			class="h-4 border-l-2 md:h-0 md:flex-1 md:border-l-0 md:border-t-2"
			:class="LINE[state]"
		/>
		<ChevronDownIcon class="-mt-2 size-4 md:hidden" :class="HEAD[state]" />
		<ChevronRightIcon class="-ml-2.5 hidden size-4 shrink-0 md:block" :class="HEAD[state]" />
	</div>
</template>
