<script setup lang="ts">
/** The Delivery hub's 30-day delivery-rate chart. The page owns the query. */
import type { FunctionReturnType } from 'convex/server';
import { api } from '@owlat/api';
import type { ChartDatum } from '@owlat/ui/utils/chart';
import { formatDate } from '~/utils/formatters';

const props = defineProps<{
	snapshots:
		| FunctionReturnType<typeof api.analytics.reputationSnapshots.getDeliverySnapshots>
		| null
		| undefined;
	isLoading: boolean;
	error: Error | null;
}>();
const emit = defineEmits<{ retry: [] }>();

const { t, locale } = useI18n();

// The query already bounds itself to the last 30 daily points, so the chart is a
// true 30-day window (it can't silently grow to the 90-day retention horizon).
const trendData = computed<ChartDatum[]>(() =>
	(props.snapshots ?? []).map((s) => ({
		label: formatDate(s.periodStart, 'short', locale.value),
		value: s.deliveryRate,
	}))
);
const collectingHistory = computed(() => (props.snapshots?.length ?? 0) < 7);
function formatRate(value: number): string {
	return new Intl.NumberFormat(locale.value, {
		style: 'percent',
		minimumFractionDigits: 1,
		maximumFractionDigits: 1,
	}).format(value);
}
</script>

<template>
	<UiCard>
		<div class="space-y-3">
			<div>
				<h2 class="text-base font-medium text-text-primary">
					{{ t('dashboard.admin.delivery.index.trend.title') }}
				</h2>
				<p class="text-sm text-text-secondary">
					{{ t('dashboard.admin.delivery.index.trend.subtitle') }}
				</p>
			</div>
			<!-- Behind its own boundary: an empty history draws a flat chart under
				 "Collecting history — full trends in a week", which tells an operator
				 with three weeks of sending behind them that this deployment is new. -->
			<UiQueryBoundary
				:loading="isLoading"
				:error="error"
				:error-title="t('dashboard.admin.delivery.index.trend.errorTitle')"
				:error-message="t('dashboard.admin.delivery.index.trend.errorMessage')"
				@retry="emit('retry')"
			>
				<template #loading>
					<div
						class="h-40 animate-pulse motion-reduce:animate-none rounded-(--radius-card) bg-bg-surface"
						role="status"
						aria-live="polite"
						:aria-label="t('dashboard.admin.delivery.index.trend.loading')"
					/>
				</template>
				<UiTrendChart
					:data="trendData"
					:format-value="formatRate"
					:aria-label="t('dashboard.admin.delivery.index.trend.chartLabel')"
				/>
				<p v-if="collectingHistory" class="mt-3 text-xs text-text-tertiary">
					{{ t('dashboard.admin.delivery.index.trend.collecting') }}
				</p>
			</UiQueryBoundary>
		</div>
	</UiCard>
</template>
