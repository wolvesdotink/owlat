<script setup lang="ts">
// The campaign report's "Opens over time" card: the first 48 hours after the
// first recorded open.
import { formatNumber } from '~/utils/formatters';
import { EyeIcon } from '@coolicons/vue';

const props = defineProps<{
	opensTimeline: ReadonlyArray<{ timestamp: number; count: number }> | null | undefined;
	/** How many of the first recipients the curve covers; empty when it covers everyone. */
	sampleSize?: number | null;
}>();

const { t } = useI18n();

// Opens timeline → first-48h curve for UiTrendChart. Labels are hours since
// the first recorded open; the peak is direct-labeled by the chart.
const timelineData = computed<{ label: string; value: number }[]>(() => {
	const raw = props.opensTimeline;
	if (!raw || raw.length === 0) return [];
	const start = raw[0]!.timestamp;
	const cutoff = start + 48 * 60 * 60 * 1000;
	return raw
		.filter((d) => d.timestamp <= cutoff)
		.map((d) => ({
			label: `${Math.round((d.timestamp - start) / (60 * 60 * 1000))}h`,
			value: d.count,
		}));
});
</script>

<template>
	<div class="card p-4 sm:p-6 mb-8">
		<div class="flex items-baseline justify-between gap-3 mb-6">
			<div>
				<h3 class="text-base font-medium text-text-primary">
					{{ t('dashboard.campaigns.detail.report.timeline.title') }}
				</h3>
				<p
					v-if="sampleSize"
					class="text-sm text-text-secondary"
					data-testid="opens-timeline-sample"
				>
					{{
						t('dashboard.campaigns.detail.report.sample', {
							count: formatNumber(sampleSize),
						})
					}}
				</p>
			</div>
			<span class="text-xs text-text-tertiary">{{
				t('dashboard.campaigns.detail.report.timeline.window')
			}}</span>
		</div>

		<!-- Empty state -->
		<div
			v-if="timelineData.length === 0"
			class="flex flex-col items-center justify-center py-12 text-center"
		>
			<EyeIcon class="w-10 h-10 text-text-tertiary mb-3" :stroke-width="1.5" />
			<p class="text-text-secondary">
				{{ t('dashboard.campaigns.detail.report.timeline.emptyTitle') }}
			</p>
			<p class="text-sm text-text-tertiary mt-1">
				{{ t('dashboard.campaigns.detail.report.timeline.emptyDescription') }}
			</p>
		</div>

		<!-- The chart needs two points to draw a line; every open in one hour
		     is a real result, not "no data yet". -->
		<p
			v-else-if="timelineData.length === 1"
			class="py-12 text-center text-text-secondary"
			data-testid="opens-timeline-single"
		>
			{{
				t(
					'dashboard.campaigns.detail.report.timeline.singleBucket',
					{ count: formatNumber(timelineData[0]!.value) },
					timelineData[0]!.value
				)
			}}
		</p>

		<UiTrendChart
			v-else
			:data="timelineData"
			label-peak
			:format-value="(v: number) => formatNumber(v)"
			:aria-label="t('dashboard.campaigns.detail.report.timeline.chartLabel')"
		/>
	</div>
</template>
