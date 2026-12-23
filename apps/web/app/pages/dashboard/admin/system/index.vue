<script setup lang="ts">
import { api } from '@owlat/api';
import { semverCompare } from '@owlat/shared/semver';
import { formatDateTime } from '~/utils/formatters';
import { migrationNameKey } from '~/utils/systemMigrations';
import { hasReleaseNotes, OWLAT_REPO_URL, parseReleaseNotes } from '~/utils/releaseNotes';
import {
	BookOpenIcon,
	CircleCheckIcon,
	CircleCloseIcon,
	CircleInfoIcon,
	DatabaseIcon,
	DownloadIcon,
	ExternalLinkIcon,
	ReloadIcon,
	TriangleWarningIcon,
} from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';
import { prefersReducedMotion } from '@owlat/ui/composables/useReducedMotion';
import InstancePageNotice from '~/components/InstancePageNotice.vue';

const { t, te } = useI18n();
const { showToast } = useToast();

useHead({ title: () => t('dashboard.admin.system.index.pageTitle') });

definePageMeta({
	layout: 'admin',
	middleware: ['auth', 'platform-admin'],
});

// ── Current + latest version state ───────────────────────────────────────────

const config = useRuntimeConfig();
// String(): values reach runtime config through Nitro's env overlay, which
// destr's them, so a numeric-looking version would arrive as a number.
const currentVersion = computed(() => String(config.public.owlatVersion ?? '') || 'dev');

// Cached latest-release info from Convex (read-only, reactive)
const {
	data: latestRelease,
	error: latestReleaseError,
	refetch: refetchLatestRelease,
} = useConvexQuery(api.maintenance.updates.getLatestRelease, () => ({}));

// Action to force a fresh GitHub poll
const convex = useConvex();
const checking = ref(false);
async function checkNow() {
	if (!convex) {
		showToast(t('dashboard.admin.system.index.toasts.noClient'), 'error');
		return;
	}
	checking.value = true;
	try {
		await convex.action(api.maintenance.releaseCheck.checkForUpdates, { force: true });
		showToast(t('dashboard.admin.system.index.toasts.checkComplete'));
	} catch (err) {
		const msg = err instanceof Error ? err.message : t('dashboard.admin.system.index.unknownError');
		showToast(t('dashboard.admin.system.index.toasts.checkFailed', { error: msg }), 'error');
	} finally {
		checking.value = false;
	}
}

const updateAvailable = computed(() => {
	const latest = latestRelease.value?.latestVersion;
	const current = currentVersion.value;
	if (!latest || current === 'dev' || current === 'unknown') return false;
	return semverCompare(latest, current) > 0;
});

// What the release changes comes first; how to update follows it. Install
// commands in the body are dropped in favour of a link to the update guide.
const UPDATE_GUIDE_URL = 'https://docs.owlat.app/developer/self-hosting-maintenance#updating';
const releaseNotes = computed(() => parseReleaseNotes(latestRelease.value?.releaseNotes ?? ''));
const releaseUrl = computed(() =>
	latestRelease.value?.latestVersion
		? `${OWLAT_REPO_URL}/releases/tag/v${latestRelease.value.latestVersion}`
		: null
);

// Stepping stones: migrations a later release's contract needs
// completed. The update route refuses while any is open; the button says why.
const { data: updateBlockers } = useConvexQuery(api.migrations.admin.updateBlockers, () =>
	updateAvailable.value && latestRelease.value?.latestVersion
		? { targetVersion: latestRelease.value.latestVersion }
		: 'skip'
);
const blockingMigrations = computed(() => updateBlockers.value ?? []);
function migrationName(migration: string): string {
	const key = `components.system.migrationsCard.names.${migrationNameKey(migration)}`;
	return te(key) ? t(key) : migration;
}

// ── Update flow ──────────────────────────────────────────────────────────────

// The run has real control flow — it outlives its own transport — so it lives in
// a composable rather than inline among this page's read-only cards.
const {
	isDesktop,
	updateState,
	updateSteps,
	updateError,
	updateWarning,
	updateAttempt,
	updateInProgress,
	pendingTargetVersion,
	startUpdate,
	cancelConfirm,
	confirmUpdate,
	onUpdateComplete,
	onUpdateStarted,
	onUpdateFailed,
} = useSystemUpdateRun(() => latestRelease.value?.latestVersion);

// The confirm block renders under the long update card, often below the fold.
// Bring it into view and move focus to its heading, or "Update now" looks like
// it did nothing.
const confirmHeading = ref<HTMLElement | null>(null);
watch(updateState, (state) => {
	if (state !== 'confirming') return;
	void nextTick(() => {
		confirmHeading.value?.scrollIntoView({
			block: 'center',
			behavior: prefersReducedMotion() ? 'auto' : 'smooth',
		});
		confirmHeading.value?.focus({ preventScroll: true });
	});
});
</script>

<template>
	<div class="space-y-6">
		<UiPageHeader
			:title="t('dashboard.admin.system.index.title')"
			:description="t('dashboard.admin.system.index.intro')"
		/>

		<!-- Current version -->
		<SystemVersionCard />

		<!-- Update check card -->
		<div class="card">
			<div class="flex items-start justify-between gap-4 flex-wrap">
				<div class="min-w-0">
					<h2 class="text-base font-medium text-text-primary mb-2">
						{{ t('dashboard.admin.system.index.updates.title') }}
					</h2>

					<!-- A failed read is not "never checked": show the error. -->
					<UiQueryBoundary
						v-if="latestReleaseError"
						:error="latestReleaseError"
						@retry="refetchLatestRelease"
					/>

					<template v-else-if="updateAvailable && latestRelease?.latestVersion">
						<div class="flex items-baseline gap-3 flex-wrap">
							<span class="text-lg font-semibold text-brand">
								v{{ latestRelease.latestVersion }}
							</span>
							<span class="text-caption text-text-tertiary">
								{{
									t('dashboard.admin.system.index.updates.availableCurrent', {
										version: currentVersion,
									})
								}}
							</span>
						</div>
						<p class="mt-1 text-caption text-text-tertiary">
							{{
								t('dashboard.admin.system.index.updates.released', {
									date: formatDateTime(latestRelease.publishedAt),
								})
							}}
						</p>
					</template>

					<template v-else-if="latestRelease?.latestVersion">
						<div class="flex items-baseline gap-2">
							<CircleCheckIcon class="w-5 h-5 text-success" />
							<span class="text-text-primary font-medium">{{
								t('dashboard.admin.system.index.updates.upToDate')
							}}</span>
						</div>
						<p class="mt-1 text-caption text-text-tertiary">
							{{
								t('dashboard.admin.system.index.updates.latestChecked', {
									version: latestRelease.latestVersion,
									date: formatDateTime(latestRelease.checkedAt),
								})
							}}
						</p>
					</template>

					<template v-else>
						<p class="text-text-primary">
							{{ t('dashboard.admin.system.index.updates.neverChecked') }}
						</p>
					</template>
				</div>

				<UiButton variant="outline" size="sm" :disabled="checking" @click="checkNow">
					<SpinnerIcon v-if="checking" class="w-4 h-4" />
					<ReloadIcon v-else class="w-4 h-4" />
					{{ t('dashboard.admin.system.index.updates.checkNow') }}
				</UiButton>
			</div>

			<template v-if="updateAvailable && latestRelease?.latestVersion">
				<SystemReleaseNotes
					v-if="hasReleaseNotes(releaseNotes)"
					:notes="releaseNotes"
					:version="latestRelease.latestVersion"
					class="mt-6 pt-6 border-t border-border-subtle"
				/>

				<!-- How to update comes after what the update brings. -->
				<div class="mt-6 pt-6 border-t border-border-subtle space-y-4">
					<div
						v-if="releaseNotes.upgrading.length"
						class="rounded-lg border border-warning/40 bg-warning/5 p-4"
					>
						<div class="flex items-start gap-3">
							<CircleInfoIcon class="w-5 h-5 text-warning shrink-0 mt-0.5" aria-hidden="true" />
							<div class="min-w-0 space-y-2 text-sm leading-relaxed text-text-secondary">
								<h3 class="font-medium text-text-primary">
									{{ t('dashboard.admin.system.index.updates.beforeUpdate') }}
								</h3>
								<template v-for="(block, bi) in releaseNotes.upgrading" :key="bi">
									<p v-if="block.type === 'paragraph'" class="break-words">
										<AssistantInline :inlines="block.inlines" />
									</p>
									<ul v-else class="list-disc pl-5 space-y-1 break-words">
										<li v-for="(item, ii) in block.items" :key="ii">
											<AssistantInline :inlines="item" />
										</li>
									</ul>
								</template>
							</div>
						</div>
					</div>

					<!-- A stepping stone holds the update back until it has completed:
					     the route answers 412 until then, so the button waits too. -->
					<div
						v-if="blockingMigrations.length"
						class="flex items-start gap-3 rounded-lg border border-warning/40 bg-warning/5 p-4 text-sm text-text-secondary"
						role="status"
						data-test="migration-blockers"
					>
						<DatabaseIcon class="w-5 h-5 text-warning shrink-0 mt-0.5" aria-hidden="true" />
						<p class="min-w-0 break-words">
							{{
								t('dashboard.admin.system.index.updates.migrationsFirst', {
									version: latestRelease.latestVersion,
									names: blockingMigrations.map((b) => migrationName(b.migration)).join(', '),
								})
							}}
						</p>
					</div>

					<InstancePageNotice
						v-if="isDesktop"
						path="/dashboard/admin/system"
						:body="t('dashboard.admin.system.index.updates.onInstance')"
					/>
					<div class="flex items-center gap-x-4 gap-y-2 flex-wrap">
						<!-- Held while a run is in flight: a second run would only get the
						     updater's 409, after replacing the progress card with a confirm. -->
						<UiButton
							v-if="!isDesktop"
							variant="primary"
							size="sm"
							:disabled="updateInProgress || blockingMigrations.length > 0"
							@click="startUpdate"
						>
							<DownloadIcon class="w-4 h-4" />
							{{
								t('dashboard.admin.system.index.updates.updateNowTo', {
									version: latestRelease.latestVersion,
								})
							}}
						</UiButton>
						<a
							:href="UPDATE_GUIDE_URL"
							target="_blank"
							rel="noopener"
							class="inline-flex items-center gap-1.5 text-sm text-text-secondary hover:text-brand"
						>
							<BookOpenIcon class="w-4 h-4" aria-hidden="true" />
							{{ t('dashboard.admin.system.index.updates.updateGuide') }}
						</a>
						<a
							v-if="releaseUrl"
							:href="releaseUrl"
							target="_blank"
							rel="noopener"
							class="inline-flex items-center gap-1.5 text-sm text-text-secondary hover:text-brand"
						>
							<ExternalLinkIcon class="w-4 h-4" aria-hidden="true" />
							{{ t('dashboard.admin.system.index.updates.viewOnGithub') }}
						</a>
					</div>
					<p class="text-caption text-text-tertiary">
						{{ t('dashboard.admin.system.index.updates.otherRoutes') }}
					</p>
				</div>
			</template>

			<div v-if="latestRelease?.error" class="mt-3 text-xs text-warning">
				{{
					t('dashboard.admin.system.index.updates.lastCheckError', { error: latestRelease.error })
				}}
			</div>
		</div>

		<!-- Confirm dialog -->
		<div
			v-if="updateState === 'confirming'"
			class="rounded-(--radius-card) border border-warning/40 bg-warning/5 p-6"
		>
			<h2
				ref="confirmHeading"
				tabindex="-1"
				class="text-base font-medium text-text-primary mb-2 focus:outline-none"
			>
				{{ t('dashboard.admin.system.index.confirm.title', { version: pendingTargetVersion }) }}
			</h2>
			<p class="text-sm text-text-secondary mb-4">
				{{ t('dashboard.admin.system.index.confirm.body') }}
				<br /><br />
				<I18nT keypath="dashboard.admin.system.index.confirm.backupBody" tag="span" scope="global">
					<template #backupWarning>
						<strong>{{ t('dashboard.admin.system.index.confirm.backupWarning') }}</strong>
					</template>
				</I18nT>
			</p>
			<div class="flex gap-3">
				<UiButton variant="primary" size="sm" @click="confirmUpdate">{{
					t('dashboard.admin.system.index.confirm.submit')
				}}</UiButton>
				<UiButton variant="outline" size="sm" @click="cancelConfirm">{{
					t('common.cancel')
				}}</UiButton>
			</div>
		</div>

		<!-- In-flight progress -->
		<SystemUpdateProgress
			v-if="updateState === 'running'"
			:target-version="pendingTargetVersion"
			:steps="updateSteps ?? undefined"
			:attempt="updateAttempt"
			@complete="onUpdateComplete"
			@started="onUpdateStarted"
			@failed="onUpdateFailed"
		/>

		<!-- Success / failure banners -->
		<div
			v-if="updateState === 'success'"
			class="rounded-(--radius-card) border border-success/40 bg-success/5 p-6"
		>
			<div class="flex items-start gap-3">
				<CircleCheckIcon class="w-6 h-6 text-success shrink-0" />
				<div>
					<h2 class="text-base font-medium text-text-primary">
						{{ t('dashboard.admin.system.index.success.title') }}
					</h2>
					<p class="mt-1 text-sm text-text-secondary">
						{{ t('dashboard.admin.system.index.success.body', { version: pendingTargetVersion }) }}
					</p>
				</div>
			</div>
		</div>

		<!-- Applied and running, but the readiness check did not pass in time: a
		     warning, not a failure, so no retry is suggested. -->
		<div
			v-if="updateState === 'started'"
			class="rounded-(--radius-card) border border-warning/40 bg-warning/5 p-6"
			role="status"
		>
			<div class="flex items-start gap-3">
				<TriangleWarningIcon class="w-6 h-6 text-warning shrink-0" aria-hidden="true" />
				<div class="flex-1 min-w-0">
					<h2 class="text-base font-medium text-text-primary">
						{{ t('dashboard.admin.system.index.started.title') }}
					</h2>
					<I18nT
						keypath="dashboard.admin.system.index.started.body"
						tag="p"
						scope="global"
						class="mt-1 text-sm text-text-secondary"
					>
						<template #version>{{ pendingTargetVersion }}</template>
						<template #doctorCommand>
							<code class="font-mono text-xs bg-bg-surface px-1.5 py-0.5 rounded"
								>owlat doctor</code
							>
						</template>
					</I18nT>
					<p v-if="updateWarning" class="mt-3 text-caption text-text-secondary break-words">
						{{ updateWarning }}
					</p>
				</div>
			</div>
		</div>

		<div
			v-if="updateState === 'failed'"
			class="rounded-(--radius-card) border border-error/40 bg-error/5 p-6"
		>
			<div class="flex items-start gap-3">
				<CircleCloseIcon class="w-6 h-6 text-error shrink-0" />
				<div class="flex-1 min-w-0">
					<h2 class="text-base font-medium text-text-primary">
						{{ t('dashboard.admin.system.index.failure.title') }}
					</h2>
					<p class="mt-1 text-sm text-error break-words">{{ updateError }}</p>
					<I18nT
						keypath="dashboard.admin.system.index.failure.recovery"
						tag="p"
						scope="global"
						class="mt-3 text-caption text-text-secondary"
					>
						<template #recoveryLink>
							<a
								href="https://docs.owlat.app/developer/self-hosting-maintenance#recovering-from-a-failed-update"
								target="_blank"
								rel="noopener"
								class="text-brand underline"
								>{{ t('dashboard.admin.system.index.failure.recoveryLink') }}</a
							>
						</template>
						<template #doctorCommand>
							<code class="font-mono text-xs bg-bg-surface px-1.5 py-0.5 rounded"
								>owlat doctor</code
							>
						</template>
					</I18nT>
				</div>
			</div>
		</div>

		<!-- Health detail follows the update flow: the page exists to show the
		     version and get to the next one, so those lead. -->
		<!-- Container health -->
		<SystemContainerHealthCard />

		<!-- Worker versions: which releases of each worker (IMAP server,
		     mail-sync, MTA, code-worker) call this backend, and whether it still
		     serves them. Sits under container health: the worker containers are
		     updated after the backend, and this is where an operator sees
		     whether they were. -->
		<SystemWorkerVersionsCard />

		<!-- Network ports: which ports this instance's features need, and whether
		     the host's provider actually lets them through. Sits next to container
		     health because it answers the same question one layer down — a service
		     can be "running" and still be unreachable. -->
		<SystemPortChecksCard />

		<!-- Data migrations: what this release (and any release it skipped)
		     still has to convert, and the action that runs it. Below the update
		     flow because it is what an update leaves behind. -->
		<SystemMigrationsCard />

		<!-- Update history -->
		<SystemUpdateHistoryCard />

		<!-- LLM spend card (spend by feature + by provider + budget headroom) -->
		<SystemLlmSpendCard />
	</div>
</template>
