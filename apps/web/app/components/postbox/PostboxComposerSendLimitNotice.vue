<script setup lang="ts">
/**
 * This draft was not sent because its mailbox reached the sending limit: which
 * limit, and when sending works again. Once that time has passed it says so
 * instead. A message with more recipients than the limit has no such time.
 */
import type { SendLimitHit } from '~/composables/postbox/usePostboxComposeSendRefusals';
import { usePostboxRowNow } from '~/composables/postbox/usePostboxListClock';
import { TriangleWarningIcon } from '@coolicons/vue';

const props = defineProps<{ hit: SendLimitHit }>();

const { t } = useI18n();
const now = usePostboxRowNow();
const isOver = computed(() => props.hit.retryAt !== undefined && props.hit.retryAt <= now.value);

const message = computed(() => {
	const { window, limit, retryAt } = props.hit;
	if (retryAt === undefined) return t(`components.postbox.sendLimit.tooMany.${window}`, { limit });
	if (isOver.value) return t('components.postbox.sendLimit.over');
	return t(`components.postbox.sendLimit.until.${window}`, {
		limit,
		when: formatDateTime(retryAt),
	});
});

// The notice leads the composer's scroll region, which may be scrolled down to
// the body when Send is refused: bring the reason into view.
const root = ref<HTMLElement | null>(null);
watch(
	() => props.hit,
	async () => {
		await nextTick();
		root.value?.scrollIntoView?.({ block: 'nearest' });
	},
	{ immediate: true }
);
</script>

<template>
	<div
		ref="root"
		class="mx-3 mt-2 flex items-center gap-2 rounded border px-3 py-2 text-xs"
		:class="isOver ? 'border-border-subtle bg-bg-surface' : 'border-error/40 bg-error/10'"
		:role="isOver ? 'status' : 'alert'"
		data-testid="composer-send-limit"
	>
		<TriangleWarningIcon
			class="w-4 h-4 flex-shrink-0"
			:class="isOver ? 'text-text-secondary' : 'text-error'"
		/>
		<span class="min-w-0 flex-1 text-text-secondary">{{ message }}</span>
	</div>
</template>
