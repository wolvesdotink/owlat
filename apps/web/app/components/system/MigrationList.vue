<script setup lang="ts">
/**
 * Migration rows under the release that introduced them, for the "Data
 * migrations" card: name, state, progress, and what a row waits for or how to
 * recover it.
 */
import { formatDateTime } from '~/utils/formatters';
import { useMigrationName } from '~/composables/useMigrationName';
import { workerServiceKey } from '~/utils/workerServices';
import {
	displayState,
	type MigrationDisplayState,
	type MigrationRow,
	type MigrationWorkerWait,
} from '~/utils/systemMigrations';
import { TriangleWarningIcon } from '@coolicons/vue';

defineProps<{
	releases: readonly { version: string; rows: MigrationRow[] }[];
	/** The card's clock: a running pass that stops moving reads as interrupted. */
	now: number;
}>();

const { t, locale } = useI18n();
const nameOf = useMigrationName();

/** What a contract step waits for on one worker service. */
function workerWaitText(wait: MigrationWorkerWait): string {
	const params = {
		service: t(`components.system.workerVersionsCard.services.${workerServiceKey(wait.service)}`),
		version: wait.requiredWireVersion,
		oldest: wait.oldestLiveWireVersion ?? 0,
	};
	return wait.reason === 'lagging'
		? t('components.system.migrationsCard.waitsForWorkersLagging', params)
		: t('components.system.migrationsCard.waitsForWorkersMissing', params);
}

const STATE_CLASS: Record<MigrationDisplayState, { pill: string; dot: string }> = {
	pending: { pill: 'bg-bg-surface text-text-secondary', dot: 'bg-text-tertiary' },
	waiting: { pill: 'bg-bg-surface text-text-secondary', dot: 'bg-text-tertiary' },
	running: {
		pill: 'bg-brand/10 text-brand',
		dot: 'bg-brand animate-pulse motion-reduce:animate-none',
	},
	completed: { pill: 'bg-success/10 text-success', dot: 'bg-success' },
	failed: { pill: 'bg-error/10 text-error', dot: 'bg-error' },
	interrupted: { pill: 'bg-warning/10 text-warning', dot: 'bg-warning' },
};
</script>

<template>
	<div>
		<div v-for="release in releases" :key="release.version" class="mt-4 first:mt-0">
			<h3 class="text-2xs font-medium uppercase tracking-wider text-text-tertiary mb-1">
				{{ t('components.system.migrationsCard.introducedIn', { version: release.version }) }}
			</h3>
			<ul class="divide-y divide-border-subtle">
				<li
					v-for="row in release.rows"
					:key="row.migration"
					class="py-3"
					:data-test="`migration-${row.migration}`"
				>
					<div class="flex items-start justify-between gap-3 flex-wrap">
						<div class="min-w-0">
							<p class="text-sm font-medium text-text-primary">{{ nameOf(row.migration) }}</p>
							<p class="font-mono text-xs text-text-tertiary break-all">{{ row.migration }}</p>
						</div>
						<span
							class="inline-flex items-center gap-1.5 text-xs font-medium px-2 py-0.5 rounded-full shrink-0"
							:class="STATE_CLASS[displayState(row, now)].pill"
						>
							<span
								class="w-1.5 h-1.5 rounded-full"
								:class="STATE_CLASS[displayState(row, now)].dot"
							/>
							{{ t(`components.system.migrationsCard.state.${displayState(row, now)}`) }}
						</span>
					</div>

					<div class="mt-1 space-y-1 text-caption text-text-secondary">
						<p v-if="row.progress">
							{{
								t('components.system.migrationsCard.progress', {
									scanned: row.progress.scannedCount.toLocaleString(locale),
									changed: row.progress.changedCount.toLocaleString(locale),
								})
							}}
							<template v-if="row.progress.completedAt">
								·
								{{
									t('components.system.migrationsCard.completedAt', {
										date: formatDateTime(row.progress.completedAt),
									})
								}}
							</template>
							<template v-else>
								·
								{{
									t('components.system.migrationsCard.lastProgress', {
										date: formatDateTime(row.progress.updatedAt),
									})
								}}
							</template>
						</p>
						<p v-if="displayState(row, now) === 'waiting' && row.waitingFor.length > 0">
							{{
								t('components.system.migrationsCard.waitsFor', {
									names: row.waitingFor.map(nameOf).join(', '),
								})
							}}
						</p>
						<!-- A contract step: it starts once every worker has moved. -->
						<p
							v-for="wait in row.waitingForWorkers ?? []"
							:key="wait.service"
							:data-test="`worker-wait-${wait.service}`"
						>
							{{ workerWaitText(wait) }}
						</p>
						<p v-if="displayState(row, now) === 'interrupted'" class="text-warning">
							{{ t('components.system.migrationsCard.interruptedHint') }}
						</p>
						<template v-if="displayState(row, now) === 'failed'">
							<p class="font-mono text-xs text-error break-words">{{ row.error }}</p>
							<p>{{ t('components.system.migrationsCard.failedHint') }}</p>
						</template>
						<!-- A recorded failure stops the cron's resumes (0054's ensure), so
					     that row must not promise that it starts by itself. -->
						<p v-if="row.startsItself && row.state !== 'completed'">
							{{
								row.hasRecordedFailure
									? t('components.system.migrationsCard.startsItselfStopped')
									: t('components.system.migrationsCard.startsItself')
							}}
						</p>
						<p
							v-if="row.isSteppingStone && row.state !== 'completed'"
							class="flex items-start gap-1.5 text-warning"
						>
							<TriangleWarningIcon class="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
							{{
								row.requiredBefore
									? t('components.system.migrationsCard.steppingStoneBefore', {
											version: row.requiredBefore,
										})
									: t('components.system.migrationsCard.steppingStone', {
											version: row.introducedIn,
										})
							}}
						</p>
					</div>
				</li>
			</ul>
		</div>
	</div>
</template>
