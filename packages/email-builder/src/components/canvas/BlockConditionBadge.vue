<script setup lang="ts">
/** Says on the canvas that a Block is not shown to everyone, or more than once; its own label says it too. */
import { FilterIcon, ListOrderedIcon } from '@coolicons/vue';

defineProps<{ condition: string; repeat: string }>();
</script>

<template>
	<div
		class="pointer-events-none absolute -bottom-2.5 right-2 z-[5] flex max-w-[80%] justify-end gap-1"
		aria-hidden="true"
	>
		<template
			v-for="[kind, text] in [['condition', condition] as const, ['repeat', repeat] as const]"
		>
			<span
				v-if="text"
				:key="kind"
				class="inline-flex min-w-0 items-center gap-1 rounded border border-border-default bg-bg-elevated px-1.5 text-2xs leading-4 font-medium text-text-secondary shadow-sm"
				:data-testid="`block-${kind}`"
			>
				<component
					:is="kind === 'condition' ? FilterIcon : ListOrderedIcon"
					:size="10"
					class="shrink-0"
				/>
				<span class="truncate">{{ text }}</span>
			</span>
		</template>
	</div>
</template>
