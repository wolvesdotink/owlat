<script setup lang="ts">
/**
 * CampaignAbComparison — the A/B fold-in inside a campaign report. Two-column
 * variant comparison with a single roll-up status chip, a winner state, and a
 * "Pick winner" action for undecided manual tests. Purely presentational: the
 * page owns the mutation and passes `isSelectingWinner` + listens for
 * `select-winner`. (Replaces the standalone /campaigns/ab-results surface.)
 */

import type { FunctionReturnType } from 'convex/server';
import { api } from '@owlat/api';
import { formatDateTime } from '~/utils/formatters';
import { CircleCheckIcon, ClockIcon, SplitIcon, TrophyIcon } from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';

/** A/B stats shape — the non-null return of the query that feeds this block. */
type AbStats = NonNullable<FunctionReturnType<typeof api.campaigns.abTest.getABTestStats>>;

const props = defineProps<{
	stats: AbStats;
	isSelectingWinner: boolean;
	/** Nobody is left to get the winner, so there is none to pick. */
	isRestCancelled?: boolean;
}>();

const emit = defineEmits<{
	'select-winner': [winner: 'A' | 'B'];
}>();

const { t, locale } = useI18n();

// Picking the winner decides what the rest of the audience receives and cannot
// be taken back, so it asks first. The spinner then sits on the chosen button.
const confirm = useConfirm();
const pickedVariant = ref<'A' | 'B' | null>(null);
async function pickWinner(variant: 'A' | 'B') {
	const confirmed = await confirm({
		title: t('components.dashboard.campaignAbComparison.confirmTitle', { variant }),
		body: t('components.dashboard.campaignAbComparison.confirmBody', { variant }),
		confirmText: t('components.dashboard.campaignAbComparison.pickVariant', { variant }),
		variant: 'warning',
	});
	if (!confirmed) return;
	pickedVariant.value = variant;
	emit('select-winner', variant);
}

const testTypeLabel = computed(() =>
	t(
		props.stats.config?.testType === 'content'
			? 'components.dashboard.campaignAbComparison.testType.content'
			: 'components.dashboard.campaignAbComparison.testType.subject'
	)
);

const showManualPicker = computed(
	() =>
		props.stats.config?.winnerCriteria === 'manual' &&
		!props.stats.winner &&
		!props.isRestCancelled &&
		props.stats.status === 'testing'
);

const criteriaLabel = computed(() => {
	switch (props.stats.config?.winnerCriteria) {
		case 'open_rate':
			return t('components.dashboard.campaignAbComparison.criteria.openRate');
		case 'click_rate':
			return t('components.dashboard.campaignAbComparison.criteria.clickRate');
		default:
			return t('components.dashboard.campaignAbComparison.criteria.manual');
	}
});

// How the winner compares on the deciding metric. Its rate can also be the lower
// one: a person picked it, or the rates went on changing after the pick. Compared
// as rounded, so that the sentence agrees with the rates in the columns.
const winnerDifference = computed(() => {
	const { winner, config, variantA, variantB } = props.stats;
	if (!winner) return null;
	const winnerStats = winner === 'A' ? variantA : variantB;
	const loserStats = winner === 'A' ? variantB : variantA;
	const rate = config?.winnerCriteria === 'click_rate' ? 'clickRate' : 'openRate';
	const lead = Number(winnerStats[rate].toFixed(1)) - Number(loserStats[rate].toFixed(1));
	const suffix = props.stats.winnerSelectedAt ? 'Picked' : '';
	const outcome = lead > 0 ? '' : lead < 0 ? 'Lower' : 'Equal';
	return {
		metric: t(`components.dashboard.campaignAbComparison.metric.${rate}`),
		points: t(`components.dashboard.campaignAbComparison.points${lead < 0 ? 'Lower' : ''}`, {
			points: Math.abs(lead).toFixed(1),
		}),
		keypath: `components.dashboard.campaignAbComparison.winnerSummary${outcome}${suffix}`,
	};
});

const variants = computed(() => [
	{ key: 'A' as const, stats: props.stats.variantA },
	{ key: 'B' as const, stats: props.stats.variantB },
]);
</script>

<template>
	<div class="card p-6" data-testid="ab-comparison">
		<div class="flex items-center justify-between gap-4 mb-6">
			<div class="flex items-center gap-3">
				<UiIconBox :icon="SplitIcon" size="sm" rounded="lg" />
				<div>
					<h3 class="text-base font-medium text-text-primary">
						{{ t('components.dashboard.campaignAbComparison.title') }}
					</h3>
					<p class="text-sm text-text-secondary">
						{{
							t('components.dashboard.campaignAbComparison.testing', { testType: testTypeLabel })
						}}
					</p>
				</div>
			</div>
			<!-- One roll-up status chip per the FF one-chip rule. -->
			<span
				v-if="stats.winner"
				class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-success/10 text-success"
				data-testid="ab-winner-chip"
			>
				<TrophyIcon class="w-3.5 h-3.5" />
				{{ t('components.dashboard.campaignAbComparison.winnerChip', { variant: stats.winner }) }}
			</span>
			<span
				v-else-if="stats.status === 'testing' && !isRestCancelled"
				class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-warning/10 text-warning"
				data-testid="ab-testing-chip"
			>
				<ClockIcon class="w-3.5 h-3.5" />
				{{ t('components.dashboard.campaignAbComparison.testingInProgress') }}
			</span>
		</div>

		<!-- Variant comparison -->
		<div class="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
			<div
				v-for="variant in variants"
				:key="variant.key"
				:class="[
					'p-4 border rounded-lg transition-colors duration-(--motion-moderate)',
					stats.winner === variant.key ? 'border-brand bg-brand/5' : 'border-border-subtle',
				]"
				data-testid="ab-variant"
			>
				<div class="flex items-center justify-between mb-4">
					<div class="flex items-center gap-2">
						<div
							class="w-8 h-8 rounded-full bg-brand/15 text-brand flex items-center justify-center font-semibold"
						>
							{{ variant.key }}
						</div>
						<span
							:class="[
								'text-text-primary',
								stats.winner === variant.key ? 'font-semibold' : 'font-medium',
							]"
							>{{
								t('components.dashboard.campaignAbComparison.variantLabel', {
									variant: variant.key,
								})
							}}</span
						>
						<TrophyIcon v-if="stats.winner === variant.key" class="w-4 h-4 text-success" />
					</div>
					<span class="text-sm text-text-tertiary tabular-nums">
						{{
							t(
								`components.dashboard.campaignAbComparison.${variant.stats.sampleSize ? 'sampleCount' : 'sentCount'}`,
								{
									count: variant.stats.sent.toLocaleString(locale),
								}
							)
						}}
					</span>
				</div>
				<div class="space-y-3">
					<div class="flex justify-between items-center">
						<span class="text-sm text-text-secondary">{{
							t('components.dashboard.campaignAbComparison.openRate')
						}}</span>
						<span class="text-sm font-medium text-text-primary tabular-nums"
							>{{ variant.stats.openRate.toFixed(1) }}%</span
						>
					</div>
					<div class="h-1.5 bg-bg-surface rounded-full overflow-hidden">
						<div
							class="h-full bg-brand rounded-full"
							:style="{ width: `${Math.min(variant.stats.openRate, 100)}%` }"
						/>
					</div>
					<div class="flex justify-between items-center">
						<span class="text-sm text-text-secondary">{{
							t('components.dashboard.campaignAbComparison.clickRate')
						}}</span>
						<span class="text-sm font-medium text-text-primary tabular-nums"
							>{{ variant.stats.clickRate.toFixed(1) }}%</span
						>
					</div>
					<div class="h-1.5 bg-bg-surface rounded-full overflow-hidden">
						<div
							class="h-full bg-brand rounded-full"
							:style="{ width: `${Math.min(variant.stats.clickRate, 100)}%` }"
						/>
					</div>
				</div>
			</div>
		</div>

		<!-- Manual winner selection (manual criteria, still testing) -->
		<div v-if="showManualPicker" class="border-t border-border-subtle pt-4">
			<p class="text-sm text-text-secondary mb-3">
				{{ t('components.dashboard.campaignAbComparison.pickPrompt') }}
			</p>
			<div class="flex gap-3">
				<UiButton
					variant="secondary"
					v-for="variant in variants"
					:key="variant.key"
					class="gap-2 flex-1"
					:disabled="isSelectingWinner"
					data-testid="ab-pick-winner"
					@click="pickWinner(variant.key)"
				>
					<SpinnerIcon v-if="isSelectingWinner && pickedVariant === variant.key" class="w-4 h-4" />
					<TrophyIcon v-else class="w-4 h-4" />
					{{ t('components.dashboard.campaignAbComparison.pickVariant', { variant: variant.key }) }}
				</UiButton>
			</div>
		</div>

		<!-- Winner summary -->
		<div
			v-else-if="stats.winner && winnerDifference"
			class="border-t border-border-subtle pt-4 flex items-center gap-2 text-sm text-text-secondary"
			data-testid="ab-winner-summary"
		>
			<CircleCheckIcon class="w-4 h-4 text-success shrink-0" />
			<I18nT :keypath="winnerDifference.keypath" tag="span" scope="global">
				<template #variant>{{ stats.winner }}</template>
				<template #difference>
					<span class="font-medium text-text-primary tabular-nums">{{
						winnerDifference.points
					}}</span>
				</template>
				<template #metric>{{ winnerDifference.metric }}</template>
				<template #criteria>{{ criteriaLabel }}</template>
				<template #date>{{ formatDateTime(stats.winnerSelectedAt ?? 0) }}</template>
			</I18nT>
		</div>
	</div>
</template>
