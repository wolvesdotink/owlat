<script setup lang="ts">
/**
 * What waiting mail waits for, and since when: one box per relay and cause.
 * Campaigns and transactional mail that wait for the same thing share a box.
 */
import { CircleWarningIcon } from '@coolicons/vue';
import { useRelayWaitCopy, type RelayWait, type RelayWaits } from '~/composables/useRelayWaitCopy';

const props = defineProps<{ waits: RelayWaits }>();

const copy = useRelayWaitCopy();

const boxes = computed(() => {
	const byCause = new Map<string, { wait: RelayWait; lines: string[] }>();
	for (const stream of ['campaign', 'transactional'] as const) {
		for (const wait of props.waits[stream].filter(copy.isInForce)) {
			const key = `${wait.provider}:${wait.reason}`;
			const box = byCause.get(key) ?? { wait, lines: [] };
			box.lines.push(copy.since(wait.since, stream));
			byCause.set(key, box);
		}
	}
	return [...byCause].map(([key, box]) => ({ key, ...box }));
});
</script>

<template>
	<div
		v-for="box in boxes"
		:key="box.key"
		data-testid="relay-wait"
		class="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/8 p-3 text-sm text-text-primary"
	>
		<CircleWarningIcon class="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
		<div class="space-y-1">
			<p class="font-medium">{{ copy.title(box.wait) }}</p>
			<p class="text-text-secondary">{{ copy.body(box.wait) }}</p>
			<p v-for="line in box.lines" :key="line" class="text-text-tertiary">{{ line }}</p>
		</div>
	</div>
</template>
