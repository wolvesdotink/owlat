<script setup lang="ts">
/**
 * Every email Owlat sends and where it is: what has not left yet and why, what
 * failed and what bounced. A failed read must not look like "nothing waits".
 */
import { api } from '@owlat/api';
import type { FunctionReturnType } from 'convex/server';
import { CircleCheckIcon, MailIcon } from '@coolicons/vue';

const { t } = useI18n();

useHead({ title: () => t('dashboard.admin.delivery.outgoing.title') });

definePageMeta({
	layout: 'admin',
	middleware: ['auth', 'admin'],
});

const PAGE_SIZE = 25;
const K = 'dashboard.admin.delivery.outgoing';
type Status = 'queued' | 'failed' | 'bounced' | 'all';
type Source = 'campaign' | 'single';

const status = ref<Status>('queued');
const source = ref<Source>('campaign');

const {
	results: rows,
	status: pageStatus,
	isLoading,
	error,
	refetch,
	loadMore,
} = useOrganizationPaginatedQuery(
	api.delivery.outgoing.listOutgoing,
	() => ({
		source: source.value,
		...(status.value === 'all' ? {} : { status: status.value }),
	}),
	{ initialNumItems: PAGE_SIZE }
);

const { data: campaignCounts } = useOrganizationQuery(api.delivery.outgoing.outgoingSummary, {
	source: 'campaign',
});
const { data: singleCounts } = useOrganizationQuery(api.delivery.outgoing.outgoingSummary, {
	source: 'single',
});
type Counts = FunctionReturnType<typeof api.delivery.outgoing.outgoingSummary>;
const counts = computed<Counts | undefined>(() =>
	source.value === 'campaign' ? campaignCounts.value : singleCounts.value
);

const { formatNumber } = useFormat();
function counted(label: string, value: Counts['queued'] | undefined): string {
	if (!value) return label;
	return `${label} ${formatNumber(value.count)}${value.isCapped ? '+' : ''}`;
}
const statusOptions = computed(() => [
	{ value: 'queued', label: counted(t(`${K}.status.queued`), counts.value?.queued) },
	{ value: 'failed', label: counted(t(`${K}.status.failed`), counts.value?.failed) },
	{ value: 'bounced', label: counted(t(`${K}.status.bounced`), counts.value?.bounced) },
	{ value: 'all', label: t(`${K}.status.all`) },
]);
const sourceOptions = computed(() => [
	{ value: 'campaign', label: t(`${K}.source.campaign`) },
	{ value: 'single', label: t(`${K}.source.single`) },
]);
</script>

<template>
	<div>
		<UiPageHeader class="mb-8" :title="t(`${K}.title`)" :description="t(`${K}.lede`)" />

		<div class="mb-4 flex flex-wrap items-center gap-3">
			<UiSegmentedControl
				v-model="source"
				:options="sourceOptions"
				size="sm"
				fit="content"
				:aria-label="t(`${K}.sourceLabel`)"
			/>
			<UiSegmentedControl
				v-model="status"
				:options="statusOptions"
				size="sm"
				fit="content"
				:aria-label="t(`${K}.statusLabel`)"
			/>
		</div>

		<UiQueryBoundary
			:loading="isLoading"
			:error="error"
			:empty="rows.length === 0 && pageStatus === 'Exhausted'"
			:error-title="t(`${K}.errorTitle`)"
			:loading-label="t(`${K}.loading`)"
			@retry="refetch"
		>
			<template #empty>
				<UiEmptyState
					:tone="status === 'all' ? undefined : 'clear'"
					:icon="status === 'all' ? MailIcon : CircleCheckIcon"
					:title="t(`${K}.empty.${status}.title`)"
					:description="t(`${K}.empty.${status}.body`)"
				/>
			</template>

			<UiCard padding="none">
				<ul class="divide-y divide-border-subtle">
					<DeliveryOutgoingMailRow v-for="row in rows" :key="row.id" :row="row" />
				</ul>
			</UiCard>
			<div v-if="pageStatus !== 'Exhausted'" class="mt-4 text-center">
				<UiButton
					variant="secondary"
					size="sm"
					:disabled="pageStatus === 'LoadingMore'"
					@click="loadMore(PAGE_SIZE)"
				>
					{{ t(`${K}.loadMore`) }}
				</UiButton>
			</div>
		</UiQueryBoundary>
	</div>
</template>
