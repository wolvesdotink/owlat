<script setup lang="ts">
import { useNow } from '~/composables/useNow';
import { formatDateTime } from '~/utils/formatters';
import { TriangleWarningIcon } from '@coolicons/vue';

// Says that a form reached its cap on confirmation emails: as a warning on the
// card while some still wait, and as a quiet note in the expanded card after.
const props = defineProps<{
	/** When the last waiting email is due (`formEndpoints.confirmationsDelayedUntil`). */
	delayedUntil?: number;
	/** When turning the form off last dropped its waiting emails. */
	droppedAt?: number;
	expanded: boolean;
}>();

const { t } = useI18n();
const now = useNow({ intervalMs: 60_000 });
// A drop ends the queue at that moment, which can be ahead of the clock's last
// tick, so the two times are compared rather than left to the clock.
const isWaiting = computed(
	() => (props.delayedUntil ?? 0) > now.value && props.delayedUntil !== props.droppedAt
);
</script>

<template>
	<div v-if="isWaiting" class="px-6 pb-4">
		<div
			class="flex items-start gap-3 rounded-lg border border-warning/40 bg-warning/5 p-4 text-sm text-text-secondary"
			role="status"
		>
			<TriangleWarningIcon class="mt-0.5 h-4 w-4 shrink-0 text-warning" />
			<p>
				{{
					t('components.forms.confirmationQueueNotice.waiting', {
						time: formatDateTime(delayedUntil),
					})
				}}
			</p>
		</div>
	</div>
	<p v-else-if="delayedUntil && expanded" class="px-6 pb-4 text-xs text-text-tertiary">
		{{ t('components.forms.confirmationQueueNotice.past', { time: formatDateTime(delayedUntil) }) }}
	</p>
</template>
