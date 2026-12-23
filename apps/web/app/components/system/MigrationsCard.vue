<script setup lang="ts">
/**
 * Data migrations (Settings → System & updates): every migration this
 * release can run, with its state and progress from the migration ledger, and
 * the action that runs the pending ones (`migrations/admin:runPending`).
 *
 * Only migrations that still have something to do are listed. The completed
 * ones never need an operator again, and an instance collects more of them with
 * every release, so they sit behind a disclosure.
 *
 * Migrations run in the background as their own page chains and record their
 * progress, so this card only ever reports what the ledger says: a click
 * starts them, it does not finish them, and leaving the page loses nothing.
 * A migration started from the CLI or by a cron shows up here the same way.
 */
import { api } from '@owlat/api';
import { useMigrationName } from '~/composables/useMigrationName';
import { semverCompare } from '@owlat/shared/semver';
import {
	countByState,
	displayState,
	groupByRelease,
	isRunnable,
	isRunnerActive,
	type MigrationRow,
} from '~/utils/systemMigrations';
import { CircleCheckIcon, CircleCloseIcon, PlayIcon } from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';

const { t } = useI18n();
const nameOf = useMigrationName();
const { showToast } = useToast();

const { data, error, refetch } = useConvexQuery(api.migrations.admin.list, () => ({}));

// A running pass that stops moving turns interrupted without a new answer.
const now = useNow({ intervalMs: 30_000 });

const rows = computed<MigrationRow[]>(() => data.value?.migrations ?? []);
const runner = computed(() => data.value?.runner ?? null);
const counts = computed(() => countByState(rows.value, now.value));
const outstandingReleases = computed(() =>
	groupByRelease(
		rows.value.filter((row) => row.state !== 'completed'),
		semverCompare
	)
);
const completedReleases = computed(() =>
	groupByRelease(
		rows.value.filter((row) => row.state === 'completed'),
		semverCompare
	)
);
const isCompletedShown = ref(false);
const runnerActive = computed(() => isRunnerActive(runner.value, now.value));
const hasRunnable = computed(() =>
	rows.value.some((row) => isRunnable(displayState(row, now.value)))
);
const isEverythingCompleted = computed(
	() => rows.value.length > 0 && counts.value.completed === rows.value.length
);

const convex = useConvex();
const submitting = ref(false);

async function runPending() {
	if (!convex) {
		showToast(t('components.system.migrationsCard.toasts.noClient'), 'error');
		return;
	}
	submitting.value = true;
	try {
		const result = await convex.mutation(api.migrations.admin.runPending, {});
		if (result.outcome === 'started') {
			showToast(
				t('components.system.migrationsCard.toasts.started', {
					count: result.started.length + result.waiting.length,
				})
			);
		} else if (result.outcome === 'alreadyRunning') {
			showToast(t('components.system.migrationsCard.toasts.alreadyRunning'));
		} else if (result.outcome === 'nothingToRun') {
			showToast(t('components.system.migrationsCard.toasts.nothingToRun'));
		} else {
			showToast(
				t('components.system.migrationsCard.toasts.startFailed', {
					name: nameOf(result.failedMigration),
					error: result.error,
				}),
				'error'
			);
		}
	} catch (err) {
		const message =
			err instanceof Error ? err.message : t('components.system.migrationsCard.unknownError');
		showToast(t('components.system.migrationsCard.toasts.runFailed', { error: message }), 'error');
	} finally {
		submitting.value = false;
	}
}
</script>

<template>
	<div class="card">
		<div class="flex items-start justify-between gap-4 flex-wrap mb-4">
			<div class="min-w-0">
				<h2 class="text-base font-medium text-text-primary mb-1">
					{{ t('components.system.migrationsCard.title') }}
				</h2>
				<p v-if="!isEverythingCompleted" class="text-caption text-text-tertiary max-w-2xl">
					{{ t('components.system.migrationsCard.intro') }}
				</p>
			</div>
			<UiButton
				v-if="data && !isEverythingCompleted"
				variant="primary"
				size="sm"
				:disabled="submitting || runnerActive || !hasRunnable"
				data-test="run-pending"
				@click="runPending"
			>
				<SpinnerIcon v-if="submitting || runnerActive" class="w-4 h-4" />
				<PlayIcon v-else class="w-4 h-4" />
				{{ t('components.system.migrationsCard.runPending') }}
			</UiButton>
		</div>

		<!-- A failed read is not "nothing to run": show the error. -->
		<UiQueryBoundary v-if="error" :error="error" @retry="refetch" />

		<div v-else-if="!data" class="text-caption text-text-tertiary">
			{{ t('components.system.migrationsCard.loading') }}
		</div>

		<template v-else>
			<div class="mb-4 space-y-2">
				<p
					v-if="runnerActive"
					class="flex items-start gap-2 rounded-lg border border-brand/30 bg-brand/5 p-3 text-caption text-text-primary"
					role="status"
				>
					<SpinnerIcon class="w-4 h-4 text-brand shrink-0 mt-0.5" aria-hidden="true" />
					{{ t('components.system.migrationsCard.runnerActive') }}
				</p>
				<div
					v-else-if="runner?.status === 'stopped' && !isEverythingCompleted"
					class="flex items-start gap-2 rounded-lg border border-error/40 bg-error/5 p-3 text-caption text-text-primary"
					role="alert"
				>
					<CircleCloseIcon class="w-4 h-4 text-error shrink-0 mt-0.5" aria-hidden="true" />
					<div class="min-w-0">
						<p>
							{{
								t('components.system.migrationsCard.runnerStopped', {
									name: nameOf(runner.stoppedMigration ?? ''),
								})
							}}
						</p>
						<p v-if="runner.stoppedError" class="mt-1 font-mono text-xs text-error break-words">
							{{ runner.stoppedError }}
						</p>
					</div>
				</div>
				<p
					v-if="isEverythingCompleted"
					class="flex items-center gap-2 text-caption text-text-secondary"
				>
					<CircleCheckIcon class="w-4 h-4 text-success" aria-hidden="true" />
					{{ t('components.system.migrationsCard.allCompleted') }}
				</p>
				<p v-else class="text-caption text-text-secondary" data-test="summary">
					{{
						t('components.system.migrationsCard.summary', {
							pending: counts.pending + counts.waiting,
							running: counts.running,
							stopped: counts.failed + counts.interrupted,
							completed: counts.completed,
						})
					}}
				</p>
			</div>

			<SystemMigrationList :releases="outstandingReleases" :now="now" />
			<UiDisclosure
				v-if="counts.completed > 0"
				v-model="isCompletedShown"
				:class="{ 'mt-4': outstandingReleases.length > 0 }"
				:label="
					t(
						'components.system.migrationsCard.showCompleted',
						{ count: counts.completed },
						counts.completed
					)
				"
				data-test="completed-migrations"
			>
				<SystemMigrationList :releases="completedReleases" :now="now" />
			</UiDisclosure>
		</template>
	</div>
</template>
