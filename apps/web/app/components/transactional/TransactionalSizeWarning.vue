<script setup lang="ts">
/**
 * Says that Gmail will clip this transactional email, or is about to: the size
 * check a campaign gets before it goes out. A transactional email has no review
 * step, so its editor shows this above the canvas. It judges the saved HTML,
 * which is what Publish puts live, and never holds the save or the publish.
 */
import { estimateTransactionalBytes, sizeVerdict } from '~/lib/presendChecks/size';
import type { StoredTransactionalHtml } from '~/lib/presendChecks/size';
import { TriangleWarningIcon } from '@coolicons/vue';

const props = defineProps<{ email: StoredTransactionalHtml }>();

const localized = useLocalized();

const verdict = computed(() =>
	sizeVerdict(estimateTransactionalBytes(props.email), props.email.showUnsubscribe === true)
);
</script>

<template>
	<div
		v-if="verdict.status === 'warning'"
		role="status"
		class="shrink-0 flex items-start gap-2 border-b border-warning/20 bg-warning/10 px-4 py-2"
		data-testid="transactional-size-warning"
	>
		<TriangleWarningIcon class="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
		<p class="min-w-0 text-sm text-text-primary">{{ localized(verdict.summary) }}</p>
	</div>
</template>
