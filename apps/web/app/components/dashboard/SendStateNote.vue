<script setup lang="ts">
/**
 * Where one email is now: what it waits for and until when, and which provider
 * carries it. Renders nothing for an email that has ended with no provider on record.
 */
import { ClockIcon, RouteIcon } from '@coolicons/vue';
import { useSendStateCopy, type SendState } from '~/composables/useSendStateCopy';

const props = defineProps<{ state: SendState }>();

const copy = useSendStateCopy();
const reason = computed(() => copy.reason(props.state));
const route = computed(() => copy.route(props.state));
const times = computed(() => copy.times(props.state));
const isHeld = computed(() => props.state.stage === 'waiting');
</script>

<template>
	<div v-if="reason || route" class="card p-4 text-sm" data-testid="send-state">
		<div v-if="reason" class="flex items-start gap-3">
			<ClockIcon
				class="mt-0.5 size-4 shrink-0"
				:class="isHeld ? 'text-warning' : 'text-text-tertiary'"
				aria-hidden="true"
			/>
			<div class="min-w-0 space-y-1">
				<p class="font-medium text-text-primary">{{ reason }}</p>
				<p v-for="line in times" :key="line" class="text-text-secondary">{{ line }}</p>
			</div>
		</div>
		<div v-if="route" class="flex items-start gap-3" :class="{ 'mt-3': reason }">
			<RouteIcon class="mt-0.5 size-4 shrink-0 text-text-tertiary" aria-hidden="true" />
			<p class="text-text-primary" data-testid="send-route">{{ route }}</p>
		</div>
	</div>
</template>
