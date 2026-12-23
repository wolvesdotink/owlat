<script setup lang="ts">
/**
 * The contacts in an automation (its runs), newest first, ten at a time.
 *
 * The filter lives in the URL (`?runs=`), so the automations list can link
 * straight to the runs behind a health count: `?runs=failed` lists the runs a
 * failed step ended and `?runs=stalled` the runs the stalled-run sweep ended,
 * both over the list's last 7 days, and `?runs=waiting` the runs whose email
 * waits for the sending setup now. The other values filter by run status.
 */
import { api } from '@owlat/api';
import type { Doc, Id } from '@owlat/api/dataModel';
import { formatCompactRelativeTime } from '~/utils/formatters';
import {
	ChevronRightIcon,
	CircleCheckIcon,
	CircleCloseIcon,
	CirclePauseIcon,
	CircleWarningIcon,
	UsersIcon,
	type IconComponent,
} from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';

const props = defineProps<{ automationId: Id<'automations'> }>();

// Shown only under a failed or waiting run, so its reasons map and the campaign
// fix-link catalog it reuses load with the first such run, not with every visit.
const AutomationsRunFailureNote = defineAsyncComponent(
	() => import('~/components/automations/RunFailureNote.vue')
);

const { t } = useI18n();
const route = useRoute();
const router = useRouter();

const RUN_FILTERS = [
	'all',
	'running',
	'waiting',
	'completed',
	'cancelled',
	'failed',
	'stalled',
] as const;
type RunFilter = (typeof RUN_FILTERS)[number];

const isRunFilter = (value: unknown): value is RunFilter =>
	typeof value === 'string' && (RUN_FILTERS as readonly string[]).includes(value);

const selectedFilter = computed<RunFilter>({
	get: () => (isRunFilter(route.query['runs']) ? route.query['runs'] : 'all'),
	set: (value) =>
		void router.replace({
			query: { ...route.query, runs: value === 'all' ? undefined : value },
			// Dropping `#runs` would scroll the page back to the top.
			hash: route.hash,
		}),
});

// A link from the list or the health notice names `#runs`. The panel loads
// after the page, too late for the router's own scroll to the hash, so it
// scrolls itself into view once it is there.
const panel = ref<HTMLElement | null>(null);
onMounted(() => {
	if (route.hash === '#runs') panel.value?.scrollIntoView({ block: 'start' });
});

const pageSize = 10;
const runsOffset = ref(0);

// A new filter starts from the first page.
watch(selectedFilter, () => {
	runsOffset.value = 0;
});

const {
	data: runs,
	isLoading: runsLoading,
	error: runsError,
	refetch: refetchRuns,
} = useConvexQuery(api.automations.analytics.getAutomationRuns, () => {
	const filter = selectedFilter.value;
	return {
		automationId: props.automationId,
		...(filter === 'failed'
			? { endReason: 'step_failed' as const }
			: filter === 'stalled'
				? { endReason: 'stalled' as const }
				: filter === 'waiting'
					? { waiting: true }
					: filter === 'all'
						? {}
						: { status: filter }),
		limit: pageSize,
		offset: runsOffset.value,
	};
});

const runFilters = computed(() => [
	{ value: 'all' as const, label: t('common.all') },
	{ value: 'running' as const, label: t('dashboard.automations.detail.index.runs.inProgress') },
	{ value: 'waiting' as const, label: t('dashboard.automations.detail.index.runs.waitingBadge') },
	{ value: 'completed' as const, label: t('dashboard.automations.detail.index.runs.completed') },
	{ value: 'cancelled' as const, label: t('dashboard.automations.detail.index.runs.cancelled') },
	{ value: 'failed' as const, label: t('dashboard.automations.detail.index.runs.failed') },
	{ value: 'stalled' as const, label: t('dashboard.automations.detail.index.runs.stalled') },
]);

/** What a health filter lists, said under the header. */
const filterNote = computed(() => {
	switch (selectedFilter.value) {
		case 'failed':
			return t('dashboard.automations.detail.index.runs.failedNote');
		case 'stalled':
			return t('dashboard.automations.detail.index.runs.stalledNote');
		case 'waiting':
			return t('dashboard.automations.detail.index.runs.waitingNote');
		default:
			return null;
	}
});

/** Why a run skipped an email step; the topic is named when it still exists. */
const emailSkipNote = (reason: string, topicName: string | null): string => {
	if (reason === 'contact_unsubscribed') {
		return t('dashboard.automations.detail.index.runs.emailSkip.unsubscribed');
	}
	if (reason === 'automation_paused') {
		return t('dashboard.automations.detail.index.runs.emailSkip.automationPaused');
	}
	return topicName
		? t('dashboard.automations.detail.index.runs.emailSkip.leftTopic', { name: topicName })
		: t('dashboard.automations.detail.index.runs.emailSkip.leftDeletedTopic');
};

type RunBadge = { color: string; icon: IconComponent; label: string; animated: boolean };

const getRunStatusBadge = (
	run: Pick<Doc<'automationRuns'>, 'status' | 'endReason'> & { waiting: object | null }
): RunBadge => {
	switch (run.status) {
		case 'running':
			if (run.waiting) {
				return {
					color: 'bg-warning/10 text-warning',
					icon: CirclePauseIcon,
					label: t('dashboard.automations.detail.index.runs.waitingBadge'),
					animated: false,
				};
			}
			return {
				color: 'bg-brand/10 text-brand',
				icon: SpinnerIcon,
				label: t('dashboard.automations.detail.index.runs.inProgress'),
				animated: true,
			};
		case 'completed':
			return {
				color: 'bg-success/10 text-success',
				icon: CircleCheckIcon,
				label: t('dashboard.automations.detail.index.runs.completed'),
				animated: false,
			};
		case 'cancelled':
			if (run.endReason === 'step_failed') {
				return {
					color: 'bg-error/10 text-error',
					icon: CircleWarningIcon,
					label: t('dashboard.automations.detail.index.runs.failed'),
					animated: false,
				};
			}
			if (run.endReason === 'stalled') {
				return {
					color: 'bg-warning/10 text-warning',
					icon: CirclePauseIcon,
					label: t('dashboard.automations.detail.index.runs.stalled'),
					animated: false,
				};
			}
			return {
				color: 'bg-error/10 text-error',
				icon: CircleCloseIcon,
				label: t('dashboard.automations.detail.index.runs.cancelled'),
				animated: false,
			};
	}
};

const loadMoreRuns = () => {
	if (runs.value?.hasMore) runsOffset.value += pageSize;
};

const loadPrevRuns = () => {
	if (runsOffset.value > 0) runsOffset.value = Math.max(0, runsOffset.value - pageSize);
};
</script>

<template>
	<div ref="panel" class="card p-0 overflow-hidden">
		<div class="px-6 py-4 border-b border-border-subtle">
			<div class="flex flex-wrap items-center justify-between gap-3">
				<h3 class="text-base font-medium text-text-primary">
					{{ t('dashboard.automations.detail.index.runs.title') }}
				</h3>
				<!-- Status filter: scrolls on a phone instead of widening the page -->
				<div class="max-w-full overflow-x-auto">
					<UiSegmentedControl
						:model-value="selectedFilter"
						:options="runFilters"
						size="sm"
						:aria-label="t('dashboard.automations.detail.index.runs.statusFilterLabel')"
						class="min-w-max"
						@update:model-value="selectedFilter = $event as RunFilter"
					/>
				</div>
			</div>
			<p v-if="filterNote" class="mt-2 text-sm text-text-tertiary">{{ filterNote }}</p>
		</div>

		<!-- Loading -->
		<div v-if="runsLoading && !runs" class="p-8 flex justify-center">
			<SpinnerIcon class="w-6 h-6 text-brand" />
		</div>

		<UiQueryBoundary v-else-if="runsError" :error="runsError" @retry="refetchRuns" />

		<!-- Empty state -->
		<div v-else-if="!runs || runs.runs.length === 0" class="py-12 text-center">
			<UsersIcon class="w-10 h-10 text-text-tertiary mx-auto mb-3" :stroke-width="1.5" />
			<template v-if="selectedFilter === 'all'">
				<p class="text-text-secondary">
					{{ t('dashboard.automations.detail.index.runs.emptyTitle') }}
				</p>
				<p class="text-sm text-text-tertiary mt-1">
					{{ t('dashboard.automations.detail.index.runs.emptyDescription') }}
				</p>
			</template>
			<p v-else class="text-text-secondary">
				{{ t('dashboard.automations.detail.index.runs.emptyFiltered') }}
			</p>
		</div>

		<!-- Contacts table -->
		<div v-else>
			<div class="divide-y divide-border-subtle">
				<div
					v-for="run in runs.runs"
					:key="run._id"
					class="px-6 py-4 hover:bg-bg-surface transition-colors"
				>
					<div class="flex items-center justify-between">
						<div class="flex items-center gap-3 min-w-0">
							<UiIconBox :icon="UsersIcon" size="lg" rounded="full" />
							<div class="min-w-0">
								<div class="text-text-primary font-medium truncate">
									{{
										run.contact?.firstName ||
										run.contact?.email?.split('@')[0] ||
										t('common.unknown')
									}}
									{{ run.contact?.lastName || '' }}
								</div>
								<div class="text-sm text-text-tertiary truncate">
									{{ run.contact?.email || t('dashboard.automations.detail.index.runs.noEmail') }}
								</div>
							</div>
						</div>
						<div class="flex items-center gap-4 shrink-0">
							<div class="text-right">
								<span
									:class="[
										'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium',
										getRunStatusBadge(run).color,
									]"
								>
									<component
										:is="getRunStatusBadge(run).icon"
										:class="[
											'w-3 h-3',
											getRunStatusBadge(run).animated
												? 'animate-spin motion-reduce:animate-none'
												: '',
										]"
										size="1em"
									/>
									{{ getRunStatusBadge(run).label }}
								</span>
								<div class="text-xs text-text-tertiary mt-1">
									{{
										t('dashboard.automations.detail.index.runs.stepAndTime', {
											number: run.currentStepIndex + 1,
											time: formatCompactRelativeTime(run.startedAt, { emptyLabel: '—' }),
										})
									}}
								</div>
							</div>
							<UiTooltip
								v-if="run.contact"
								:text="t('dashboard.automations.detail.index.runs.viewContact')"
							>
								<NuxtLink
									:to="`/dashboard/audience/contacts/${run.contact._id}`"
									class="p-2 rounded-lg text-text-tertiary hover:text-text-primary hover:bg-bg-elevated transition-colors"
									:aria-label="t('dashboard.automations.detail.index.runs.viewContact')"
								>
									<ChevronRightIcon class="w-4 h-4" />
								</NuxtLink>
							</UiTooltip>
						</div>
					</div>
					<!-- Why this run skipped an email, aligned with the contact's name. A
					withdrawn email is shown beside a failure note: the run can fail on a
					later step while that email is still queued. -->
					<p
						v-if="
							run.emailSkip &&
							(run.emailSkip.reason === 'automation_paused' || !(run.failure ?? run.waiting))
						"
						class="mt-2 sm:pl-13 text-sm text-text-secondary"
						data-testid="run-email-skip"
					>
						{{ emailSkipNote(run.emailSkip.reason, run.emailSkipTopicName) }}
					</p>
					<!-- Why a run failed or what it waits for, aligned with the contact's name -->
					<AutomationsRunFailureNote
						v-if="run.failure ?? run.waiting"
						:failure="run.failure ?? run.waiting!"
						:automation-id="automationId"
						class="mt-2 sm:pl-13"
					/>
				</div>
			</div>

			<!-- Pagination -->
			<div
				v-if="runsOffset > 0 || runs.hasMore"
				class="px-6 py-4 border-t border-border-subtle flex items-center justify-between"
			>
				<UiButton
					variant="secondary"
					class="text-sm"
					:disabled="runsOffset === 0"
					@click="loadPrevRuns"
				>
					{{ t('dashboard.automations.detail.index.runs.previous') }}
				</UiButton>
				<span class="text-sm text-text-tertiary">
					{{
						t('dashboard.automations.detail.index.runs.range', {
							from: runsOffset + 1,
							to: runsOffset + (runs.runs?.length ?? 0),
						})
					}}
				</span>
				<UiButton
					variant="secondary"
					class="text-sm"
					:disabled="!runs.hasMore"
					@click="loadMoreRuns"
				>
					{{ t('dashboard.automations.detail.index.runs.next') }}
				</UiButton>
			</div>
		</div>
	</div>
</template>
