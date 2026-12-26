<script setup lang="ts">
/** What a filter's dry run found in recent mail (see PostboxFilterRuleBuilder). */
import { formatCompactRelativeTime } from '~/utils/formatters';
import type { usePostboxFilterPreview } from '~/composables/postbox/usePostboxFilterPreview';

defineProps<{
	preview: NonNullable<ReturnType<typeof usePostboxFilterPreview>['preview']['value']>;
}>();

const { t } = useI18n();
</script>

<template>
	<div>
		<p class="text-xs text-text-secondary">
			{{
				t('components.postbox.postboxFilterRuleBuilder.previewSummary', {
					count: preview.matchCount,
					scanned: preview.scanned,
				})
			}}
		</p>
		<p v-if="preview.undecidedCount" class="text-xs text-text-tertiary">
			{{
				t('components.postbox.postboxFilterRuleBuilder.previewUndecided', {
					count: preview.undecidedCount,
				})
			}}
		</p>
		<ul v-if="preview.matches.length > 0" class="mt-1.5 space-y-1">
			<li
				v-for="match in preview.matches"
				:key="match.messageId"
				class="text-xs text-text-tertiary flex items-baseline gap-2 min-w-0"
			>
				<span class="truncate flex-1">{{ match.subject }}</span>
				<span class="truncate max-w-[10rem]">{{ match.fromAddress }}</span>
				<span class="flex-shrink-0">{{ formatCompactRelativeTime(match.receivedAt) }}</span>
			</li>
		</ul>
	</div>
</template>
