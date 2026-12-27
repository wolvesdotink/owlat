<script setup lang="ts">
/** One station of the sending picture: who has the email, and how that one is doing. */
import type { IconComponent } from '@coolicons/vue';
import type { FlowState, FlowTone } from '~/lib/sendingFlow';
import { useLocalized } from '~/composables/useLocalized';

const props = withDefaults(
	defineProps<{
		icon: IconComponent;
		title: string;
		note?: string | null;
		/** The colour of the station; `neutral` for the two ends of the way. */
		tone?: FlowTone;
		/** The state in words, next to the name. */
		state?: FlowState | null;
		/** Mail does not get through here right now. */
		isWaiting?: boolean;
		/** An end of the way: narrow, and its name below the icon where there is room. */
		isEnd?: boolean;
	}>(),
	{ note: null, tone: 'neutral', state: null, isWaiting: false, isEnd: false }
);

const localized = useLocalized();

const BORDER: Record<FlowTone, string> = {
	success: 'border-success/40',
	warning: 'border-warning/60',
	error: 'border-error/40',
	neutral: 'border-border-default',
};
const surface = computed(() => [
	BORDER[props.tone],
	props.isWaiting ? 'border-dashed bg-warning-subtle' : 'bg-bg-elevated',
]);
</script>

<template>
	<div
		class="flex min-w-0 flex-col justify-center gap-3 rounded-lg border p-4"
		:class="[surface, isEnd ? 'md:max-w-36' : '']"
	>
		<div class="flex items-center gap-3" :class="isEnd ? 'md:flex-col md:text-center' : ''">
			<UiIconBox
				:icon="icon"
				size="sm"
				:variant="tone === 'neutral' ? 'surface' : tone"
				rounded="lg"
			/>
			<div class="min-w-0" :class="isEnd ? '' : 'flex-1'">
				<p class="text-sm font-medium text-text-primary">{{ title }}</p>
				<p v-if="note" class="text-xs tabular-nums text-text-secondary">{{ note }}</p>
			</div>
			<UiBadge
				v-if="state"
				:variant="state.tone === 'neutral' ? 'neutral' : state.tone"
				pill
				class="shrink-0"
				>{{ localized(state.label) }}</UiBadge
			>
		</div>
		<slot />
	</div>
</template>
