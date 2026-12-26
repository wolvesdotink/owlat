<script setup lang="ts">
import { api } from '@owlat/api';
import { unknownIpPoolWarning } from '~/utils/ipPool';
import { useProviderRoutingReads } from '~/composables/useProviderRoutingReads';
import {
	fallbackRelayIssue,
	isTransportAvailable,
	routeProvidersForWrite,
	seedRouteProviders,
	transportLabel,
} from '~/utils/providerRouting';
import {
	isControllerOwnedStrategy,
	PROVIDER_ROUTE_MESSAGE_TYPES as MESSAGE_TYPES,
	PROVIDER_ROUTE_STRATEGIES as STRATEGIES,
	strategyLabelFor as strategyLabel,
	type ProviderRouteMessageType as MessageType,
	type ProviderRouteStrategy as Strategy,
} from '~/utils/providerRouteOptions';
import { composedSendProviderCatalogEntry } from '~/utils/composedSendProviderCatalog';
import { transportKindLabel } from '~/utils/transportState';
import { useLocalized } from '~/composables/useLocalized';
import { CircleInfoIcon, RouteIcon, TriangleWarningIcon } from '@coolicons/vue';

const { t } = useI18n();

/**
 * `utils/providerRouteOptions`, `utils/providerRouting` and `utils/ipPool` are
 * module-scope definition sets whose labels and refusal sentences carry i18n keys
 * rather than sentences (the registry convention); a plain string is still
 * accepted so a value with nothing to translate reads as itself.
 */
const localized = useLocalized();

useHead({ title: () => t('dashboard.admin.delivery.providerRouting.pageTitle') });

definePageMeta({
	layout: 'admin',
	middleware: ['auth', 'admin'],
});

const { hasActiveOrganization, isLoading: organizationLoading } = useOrganizationContext();

// ── Static option sets (mirror the backend literal unions) ──────────
// messageType: schema/delivery.ts providerRoutes; strategy: strategyValidator
// in delivery/providerRoutes.ts; providerType: SEND_PROVIDERS registry in
// lib/sendProviders/index.ts.
interface ProviderEntry {
	providerType: string;
	weight?: number;
	isEnabled: boolean;
}

// ── Data ────────────────────────────────────────────────────────────
// The routes and the transport catalog; Edit and Reset wait on `routesReady`.
const {
	routes: routesData,
	isLoading: routesLoading,
	error: readError,
	ready: routesReady,
	retry: retryReads,
	refetchCatalog,
	routeByType,
	transportOptions,
} = useProviderRoutingReads();

// The default provider BY NAME — what a message type without a route uses. The
// page used to name the environment variable instead of the provider.
const { data: sendStatus } = useOrganizationQuery(api.delivery.status.getStatus);
const defaultProviderName = computed(() => {
	const kind = sendStatus.value?.provider;
	return kind ? t(transportKindLabel(kind)) : t('dashboard.admin.delivery.providerRouting.notSet');
});

/** The variables a transport needs on the server — the setup it offers when not connected. */
const setupVariablesFor = (providerType: string): readonly string[] =>
	composedSendProviderCatalogEntry(providerType)?.requiredEnvVars ?? [];

// The IP-pool names the built-in MTA routes through — used to autocomplete the
// per-route override and warn on an unknown pool name (silently ignored by the
// MTA otherwise).
const { data: ipPools } = useOrganizationQuery(api.delivery.providerRoutes.listIpPools);

const isLoading = computed(() => organizationLoading.value || routesLoading.value);

const providerLabel = (providerType: string): string =>
	localized(transportLabel(transportOptions.value, providerType));
const strategyLabelFor = (strategy: string): string =>
	localized(strategyLabel(strategy as Strategy));
const providerAvailable = (providerType: string): boolean =>
	isTransportAvailable(transportOptions.value, providerType);

// ── Mutations ───────────────────────────────────────────────────────
const { run: setRoute } = useBackendOperation(api.delivery.providerRoutes.setRoute, {
	label: () => t('dashboard.admin.delivery.providerRouting.operations.save'),
});
const { run: removeRoute } = useBackendOperation(api.delivery.providerRoutes.removeRoute, {
	label: () => t('dashboard.admin.delivery.providerRouting.operations.reset'),
});
const { showToast: showNotification } = useToast();

// ── Edit modal ──────────────────────────────────────────────────────
const editOpen = ref(false);
const editMessageType = ref<MessageType>('transactional');
const editStrategy = ref<Strategy>('single');
const editIpPool = ref('');
const editProviders = ref<ProviderEntry[]>([]);
const editFallbackEnabled = ref(false);
const editFallbackRelay = ref('ses');
const editWarmupOverflow = ref(false);
const isSaving = ref(false);
const editMessageTypeMeta = computed(() =>
	MESSAGE_TYPES.find((m) => m.value === editMessageType.value)
);
const editStrategyDescription = computed(() => {
	const entry = STRATEGIES.find((s) => s.value === editStrategy.value);
	return entry ? localized(entry.description) : '';
});

// Non-blocking warning when the typed IP pool isn't one the MTA understands.
const ipPoolWarning = computed(() => {
	const warning = unknownIpPoolWarning(editIpPool.value, ipPools.value);
	return warning === null || warning === undefined ? null : localized(warning);
});

function startEdit(messageType: MessageType) {
	if (!routesReady.value) return;
	editMessageType.value = messageType;
	const existing = routeByType.value.get(messageType);

	if (existing) {
		editStrategy.value = existing.strategy as Strategy;
		editIpPool.value = existing.ipPool ?? '';
		editProviders.value = seedRouteProviders(transportOptions.value, existing.providers);
		editFallbackEnabled.value = existing.deliverabilityFallback?.isEnabled ?? false;
		editFallbackRelay.value = existing.deliverabilityFallback?.relayProviderType ?? 'ses';
		editWarmupOverflow.value = existing.deliverabilityFallback?.isWarmupOverflowEnabled ?? false;
	} else {
		// Seed every composed provider with the first available transport enabled.
		editStrategy.value = 'single';
		editIpPool.value = '';
		editProviders.value = seedRouteProviders(transportOptions.value);
		editFallbackEnabled.value = false;
		editFallbackRelay.value = 'ses';
		editWarmupOverflow.value = false;
	}
	editOpen.value = true;
	editSnapshot.value = draftFingerprint();
}

// A controller-owned strategy is displayed, never picked — and it is written
// back unchanged, so an unrelated edit cannot downgrade the route.
const isEditStrategyManaged = computed(() => isControllerOwnedStrategy(editStrategy.value));

const enabledProviderCount = computed(() => editProviders.value.filter((p) => p.isEnabled).length);

async function handleSave() {
	if (!hasActiveOrganization.value || !routesReady.value) return;

	const enabled = editProviders.value.filter((p) => p.isEnabled);
	if (enabled.length === 0) {
		showNotification(t('dashboard.admin.delivery.providerRouting.errors.noProvider'), 'error');
		return;
	}
	// The backend's own rule and the backend's own sentence, so the screen
	// refuses exactly what `setRoute` would refuse and says the same thing.
	if (editFallbackEnabled.value) {
		const issue = fallbackRelayIssue(editProviders.value, editFallbackRelay.value);
		if (issue !== null) {
			showNotification(localized(issue), 'error');
			return;
		}
	}

	isSaving.value = true;
	const result = await setRoute({
		messageType: editMessageType.value,
		strategy: editStrategy.value,
		// Preserve registered-provider order while removing retired kinds that the
		// fail-closed backend intentionally refuses to persist.
		providers: routeProvidersForWrite(
			transportOptions.value,
			editProviders.value,
			editStrategy.value
		),
		ipPool: editIpPool.value.trim() || undefined,
		deliverabilityFallback: editFallbackEnabled.value
			? {
					isEnabled: true,
					relayProviderType: editFallbackRelay.value,
					isWarmupOverflowEnabled: editWarmupOverflow.value,
				}
			: undefined,
	});
	isSaving.value = false;

	if (!result.ok) return;

	showNotification(t('dashboard.admin.delivery.providerRouting.toasts.saved'));
	editOpen.value = false;
}

// ── Reset (remove) ──────────────────────────────────────────────────
const resetMessageType = ref<MessageType | null>(null);
const isResetting = ref(false);

function askReset(messageType: MessageType) {
	if (!routesReady.value) return;
	resetMessageType.value = messageType;
}

async function handleReset() {
	if (!resetMessageType.value || !routesReady.value) return;
	isResetting.value = true;
	const result = await removeRoute({ messageType: resetMessageType.value });
	isResetting.value = false;
	if (!result.ok) return;
	showNotification(t('dashboard.admin.delivery.providerRouting.toasts.reset'));
	resetMessageType.value = null;
}

// ── Unsaved-changes guard ───────────────────────────────────────────
// The route editor is a modal, so its draft only lives as long as the modal is
// open: a command-palette jump, a browser Back or a tab close while it is up
// used to drop every edit without a word. Dirtiness is the draft measured
// against the snapshot taken when `startEdit` seeded it, so opening a route
// just to read it never prompts.
const editSnapshot = ref('');

function draftFingerprint(): string {
	return JSON.stringify({
		strategy: editStrategy.value,
		ipPool: editIpPool.value,
		providers: editProviders.value,
		fallbackEnabled: editFallbackEnabled.value,
		fallbackRelay: editFallbackRelay.value,
		warmupOverflow: editWarmupOverflow.value,
	});
}

const isEditDirty = computed(() => editOpen.value && draftFingerprint() !== editSnapshot.value);

const {
	showDialog: showUnsavedDialog,
	isSavingBeforeLeave,
	confirmDiscard,
	confirmSave,
	cancelNavigation,
	setHasChanges,
} = useUnsavedChanges({
	onSave: async () => {
		await handleSave();
		// `handleSave` closes the modal only once the write lands; a refused
		// mutation (or a local validation stop) leaves it open, and throwing is
		// what keeps the operator on this page with their edits intact.
		if (editOpen.value) throw new Error('Save failed');
	},
});

watch(isEditDirty, (dirty) => setHasChanges(dirty), { immediate: true });
</script>

<template>
	<div>
		<UiPageHeader
			class="mb-6"
			:title="t('dashboard.admin.delivery.providerRouting.title')"
			:description="t('dashboard.admin.delivery.providerRouting.lede')"
		/>

		<!-- First-load skeleton (shaped like the route list) -->
		<div v-if="isLoading && !routesData" class="card overflow-hidden">
			<DashboardListSkeleton variant="card" leading :rows="4" />
		</div>

		<!-- No workspace — a precondition, not an empty list, so the eyebrow
		     names the surface rather than claiming there is nothing here. -->
		<UiEmptyState
			v-else-if="!hasActiveOrganization"
			:icon="RouteIcon"
			:eyebrow="t('dashboard.admin.delivery.providerRouting.title')"
			:title="t('dashboard.admin.delivery.providerRouting.noWorkspace.title')"
			:description="t('dashboard.admin.delivery.providerRouting.noWorkspace.description')"
		/>

		<!-- Content -->
		<div v-else class="space-y-6">
			<DeliveryReferenceRelayNotice split-only />

			<DeliverySendingFlowCard />

			<DeliveryRelayDomainStatus />

			<div>
				<h2 class="text-base font-medium text-text-primary">
					{{ t('dashboard.admin.delivery.providerRouting.routesTitle') }}
				</h2>
				<p class="mt-1 text-text-secondary">
					{{ t('dashboard.admin.delivery.providerRouting.routesLede') }}
				</p>
			</div>

			<!-- Message-type route cards: an error in their place while a read has
			     failed, never the "uses the default" line for every type. -->
			<UiQueryBoundary v-if="readError" :error="readError" @retry="retryReads" />
			<div v-else class="grid gap-4">
				<DeliveryProviderRouteCard
					v-for="type in MESSAGE_TYPES"
					:key="type.value"
					:message-type="type"
					:route="routeByType.get(type.value)"
					:strategy-label="strategyLabelFor"
					:provider-label="providerLabel"
					:default-provider-name="defaultProviderName"
					@edit="startEdit(type.value)"
					@reset="askReset(type.value)"
				/>
			</div>

			<!-- How routing works: after the routes, which are what this page
			     manages. -->
			<div class="card p-6 bg-brand/5 border-brand/20">
				<div class="flex gap-4">
					<UiIconBox :icon="CircleInfoIcon" size="sm" variant="brand" rounded="lg" />
					<div>
						<h3 class="text-base font-medium text-text-primary mb-1">
							{{ t('dashboard.admin.delivery.providerRouting.howItWorks.title') }}
						</h3>
						<I18nT
							keypath="dashboard.admin.delivery.providerRouting.howItWorks.body"
							tag="p"
							class="text-sm text-text-secondary"
							scope="global"
						>
							<template #provider>
								<span class="font-medium text-text-primary">{{ defaultProviderName }}</span>
							</template>
							<template #link>
								<NuxtLink
									to="/dashboard/admin/delivery/transport"
									class="text-brand hover:underline"
									>{{ t('dashboard.admin.delivery.providerRouting.howItWorks.link') }}</NuxtLink
								>
							</template>
						</I18nT>
					</div>
				</div>
			</div>
		</div>

		<!-- Edit Modal -->
		<UiModal
			v-model:open="editOpen"
			:title="
				t('dashboard.admin.delivery.providerRouting.editModal.title', {
					messageType: editMessageTypeMeta ? localized(editMessageTypeMeta.label) : '',
				})
			"
		>
			<div class="space-y-5">
				<!-- Strategy -->
				<div>
					<template v-if="isEditStrategyManaged">
						<!-- Read-only: drawn as text and a badge, not a field that looks
						     editable. -->
						<p class="label">
							{{ t('dashboard.admin.delivery.providerRouting.editModal.strategy') }}
						</p>
						<p class="flex items-center gap-2 text-sm text-text-primary">
							<span>{{ strategyLabelFor(editStrategy) }}</span>
							<span
								class="rounded-full bg-bg-surface px-2 py-0.5 text-xs font-medium text-text-secondary"
								>{{ t('dashboard.admin.delivery.providerRouting.editModal.managed') }}</span
							>
						</p>
						<p class="mt-1 text-xs text-text-tertiary">
							{{ t('dashboard.admin.delivery.providerRouting.editModal.managedNote') }}
						</p>
					</template>
					<template v-else>
						<label for="route-strategy" class="label">{{
							t('dashboard.admin.delivery.providerRouting.editModal.strategy')
						}}</label>
						<select id="route-strategy" v-model="editStrategy" class="input">
							<option v-for="strategy in STRATEGIES" :key="strategy.value" :value="strategy.value">
								{{ localized(strategy.label) }}
							</option>
						</select>
						<p class="mt-1 text-xs text-text-tertiary">
							{{ editStrategyDescription }}
						</p>
					</template>
				</div>

				<!-- Providers -->
				<DeliveryProviderRouteProviderList
					v-model="editProviders"
					:strategy="editStrategy"
					:provider-label="providerLabel"
					:provider-available="providerAvailable"
					:setup-variables="setupVariablesFor"
					@refresh="refetchCatalog"
				/>

				<!-- IP pool -->
				<div>
					<label for="route-ip-pool" class="label">{{
						t('dashboard.admin.delivery.providerRouting.editModal.ipPool')
					}}</label>
					<input
						id="route-ip-pool"
						v-model="editIpPool"
						type="text"
						:placeholder="t('dashboard.admin.delivery.providerRouting.editModal.ipPoolPlaceholder')"
						class="input"
						list="route-ip-pool-options"
						autocomplete="off"
					/>
					<datalist id="route-ip-pool-options">
						<option v-for="pool in ipPools ?? []" :key="pool" :value="pool" />
					</datalist>
					<p v-if="ipPoolWarning" class="mt-1 text-xs text-warning flex items-start gap-1.5">
						<TriangleWarningIcon class="w-3.5 h-3.5 shrink-0 mt-px" />
						<span>{{ ipPoolWarning }}</span>
					</p>
					<p class="mt-1 text-xs text-text-tertiary">
						{{ t('dashboard.admin.delivery.providerRouting.editModal.ipPoolHint') }}
					</p>
				</div>

				<DeliveryDeliverabilityFallbackEditor
					v-model:enabled="editFallbackEnabled"
					v-model:relay="editFallbackRelay"
					v-model:warmup-overflow="editWarmupOverflow"
					:providers="editProviders"
					:provider-label="providerLabel"
				/>
			</div>

			<template #footer>
				<UiButton variant="secondary" :disabled="isSaving" @click="editOpen = false">
					{{ t('common.cancel') }}
				</UiButton>
				<UiButton
					:loading="isSaving"
					:disabled="enabledProviderCount === 0 || !routesReady"
					@click="handleSave"
				>
					{{
						isSaving
							? t('dashboard.admin.delivery.providerRouting.editModal.saving')
							: t('dashboard.admin.delivery.providerRouting.editModal.save')
					}}
				</UiButton>
			</template>
		</UiModal>

		<!-- Reset Confirmation -->
		<UiConfirmationDialog
			:open="!!resetMessageType"
			variant="danger"
			:title="t('dashboard.admin.delivery.providerRouting.resetModal.title')"
			:description="t('dashboard.admin.delivery.providerRouting.resetModal.description')"
			:confirm-text="t('dashboard.admin.delivery.providerRouting.resetModal.confirm')"
			:is-loading="isResetting"
			@update:open="
				(v: boolean) => {
					if (!v) resetMessageType = null;
				}
			"
			@confirm="handleReset"
		/>

		<!-- Unsaved Changes Dialog -->
		<UiUnsavedChangesDialog
			:show="showUnsavedDialog"
			:saving="isSavingBeforeLeave"
			@close="cancelNavigation"
			@discard="confirmDiscard"
			@save="confirmSave"
		/>
	</div>
</template>
