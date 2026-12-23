<script setup lang="ts">
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import { hasInboundFeature } from '~/utils/inboundDns';
import { computeSpfSuggestion, type SpfCoexistenceSuggestion } from '~/utils/spfCoexistence';
import { useDomainAutoRecheck } from '~/composables/useDomainAutoRecheck';
import { useSoleDomainDeepLink } from '~/composables/useSoleDomainDeepLink';
import { prefersReducedMotion } from '@owlat/ui/composables/useReducedMotion';
import { dmarcChangeToastKey, type DmarcPolicy } from '~/utils/domainStatus';
import { GlobeIcon, MailPlusIcon, PlusIcon } from '@coolicons/vue';

const { t } = useI18n();

useHead({ title: () => t('dashboard.admin.delivery.domains.pageTitle') });

definePageMeta({
	layout: 'admin',
	middleware: ['auth', 'admin'],
});

// Get the current user's organization
const { hasActiveOrganization, isLoading: teamLoading, role } = useOrganizationContext();

// Get domains with real-time updates
const {
	data: domainsData,
	isLoading: domainsLoading,
	error: domainsError,
	refetch: refetchDomains,
} = useOrganizationQuery(api.domains.domains.listByOrganization);
const { data: sendingOverview } = useOrganizationQuery(
	api.analytics.reputationQueries.getSendingOverview
);
const outboundIpDetail = computed(() => {
	const overview = sendingOverview.value;
	return overview?.warming ? { warming: overview.warming, volume: overview.volume } : null;
});

const isLoading = computed(() => teamLoading.value || domainsLoading.value);

// The list has answered and is empty — the empty state below owns the primary
// action then, so the header's copy of it steps down to a hairline.
const hasNoDomains = computed(() => !!domainsData.value && domainsData.value.length === 0);

// Offer the external-mailbox path (connect your own IMAP/SMTP) when no domain
// is verified and the feature is enabled — the "no domain to send from" wall.
const { isEnabled, flags, isLoading: flagsLoading } = useFeatureFlag();
const hasVerifiedDomain = computed(() =>
	(domainsData.value ?? []).some((d) => d.status === 'verified')
);

// Mutations
const { run: createDomain } = useBackendOperation(api.domains.domains.create, {
	label: () => t('dashboard.admin.delivery.domains.operations.add'),
});
const { run: removeDomain } = useBackendOperation(api.domains.domains.remove, {
	label: () => t('dashboard.admin.delivery.domains.operations.remove'),
});
const { run: retryRegistration } = useBackendOperation(api.domains.domains.regenerateDnsRecords, {
	label: () => t('dashboard.admin.delivery.domains.operations.retryRegistration'),
});
const { run: setDmarcPolicy } = useBackendOperation(api.domains.domains.setDmarcPolicy, {
	label: () => t('dashboard.admin.delivery.domains.operations.updateDmarc'),
});
const { run: verifyDomain } = useBackendOperation(api.domains.dnsVerification.verifyDomain, {
	label: () => t('dashboard.admin.delivery.domains.operations.verify'),
	type: 'action',
});
// Dev-only mutation: the import + binding gets tree-shaken from prod bundles
// because the only references live behind `import.meta.env.DEV`, which Vite
// replaces with a literal `false` during `nuxt build`. Backend additionally
// refuses unless `OWLAT_DEV_MODE` is enabled — see
// apps/api/convex/devShortcuts/_guard.ts.
const isDevBuild = import.meta.env.DEV;
const { run: forceVerifyDomain } = isDevBuild
	? useBackendOperation(api.devShortcuts.forceVerifyDomain.forceVerifyDomain, {
			label: () => t('dashboard.admin.delivery.domains.operations.forceVerify'),
		})
	: { run: async (_: { domainId: Id<'domains'> }) => ({ ok: false }) as const };

// Force Verify is owner/admin-only. The backend re-checks via
// `requirePermission('organization:manage')`; the client-side gate is here so
// editors don't see a button that 403s on click.
const canForceVerify = computed(
	() => isDevBuild && (role.value === 'owner' || role.value === 'admin')
);

const forcingDomainId = ref<Id<'domains'> | null>(null);

// Toast notifications
const { showToast } = useToast();

// Add domain modal. The form body lives in DomainsAddDomainForm, which owns its
// own field state and re-initializes each time the modal opens (UiModal v-if's
// its slot), so there is nothing to reset here.
const addModal = useModal();

// Delete confirmation modal
const deleteModal = useConfirmModal<{ _id: Id<'domains'>; domain: string }>();

// Verification state
const verifyingDomainId = ref<Id<'domains'> | null>(null);

// Expanded domain (showing DNS records)
const expandedDomainId = ref<Id<'domains'> | null>(null);

// Deep link from the Delivery health page's "Fix →": `?domain=<name>` opens
// that domain's setup panel straight away and scrolls it into view, so the user
// lands on the exact record they came to fix rather than a generic list. Runs
// once the (real-time) domain list resolves, then clears the query so a manual
// collapse isn't fought by the watcher.
const route = useRoute();
const router = useRouter();
watch(
	() => [route.query['domain'], domainsData.value] as const,
	([queryDomain]) => {
		if (typeof queryDomain !== 'string' || !queryDomain) return;
		const match = (domainsData.value ?? []).find((d) => d.domain === queryDomain);
		if (!match) return;
		expandedDomainId.value = match._id;
		const { domain: _handled, ...rest } = route.query;
		void router.replace({ query: rest });
		void nextTick(() => {
			document.getElementById(`domain-${match._id}`)?.scrollIntoView({
				behavior: prefersReducedMotion() ? 'auto' : 'smooth',
				block: 'start',
			});
		});
	},
	{ immediate: true }
);

// Add-domain orchestration (register with an optional custom return-path host,
// set atomically in one write) lives in a plain, directly-testable flow composable.
const { handleAddDomain } = useAddDomain({
	hasActiveOrganization: () => hasActiveOrganization.value,
	createDomain,
	setLoading: (loading) => addModal.setLoading(loading),
	close: () => addModal.close(),
	showToast,
});

// Handle delete domain
const handleDeleteDomain = async () => {
	if (!deleteModal.data.value) return;

	deleteModal.setLoading(true);
	const result = await removeDomain({ domainId: deleteModal.data.value._id });
	deleteModal.setLoading(false);

	if (!result.ok) return;

	deleteModal.close();
	showToast(t('dashboard.admin.delivery.domains.toasts.removed'));
};

// Handle verify domain — routed through useBackendOperation (shared error
// vocabulary + telemetry); verifyingDomainId drives the per-row spinner.
const handleVerifyDomain = async (domainId: Id<'domains'>) => {
	verifyingDomainId.value = domainId;
	try {
		const result = await verifyDomain({ domainId });
		if (!result.ok) return; // run() already surfaced the failure
		if (result.result.allVerified) {
			showToast(t('dashboard.admin.delivery.domains.toasts.verified'));
		} else if (result.result.inconclusive) {
			showToast(t('dashboard.admin.delivery.domains.toasts.checkInconclusive'), 'error');
		} else {
			showToast(t('dashboard.admin.delivery.domains.toasts.verificationIncomplete'), 'error');
		}
	} finally {
		verifyingDomainId.value = null;
	}
};

// Handle retry registration (for failed registration)
const handleRetryRegistration = async (domainId: Id<'domains'>) => {
	const result = await retryRegistration({ domainId });
	if (!result.ok) return;
	showToast(t('dashboard.admin.delivery.domains.toasts.regenerating'));
};

// DMARC enforcement policy. Owners/admins only (backend gates on
// `organization:manage`); editors see the generated record read-only.
const canManageDomains = computed(() => role.value === 'owner' || role.value === 'admin');

// Inbound/receiving DNS guidance. `getInboundMailConfig` is admin-gated
// (organization:manage), so skip the subscription for non-admins (the read
// would 403, and the Receiving panel is an operator task anyway). Returns the
// deployment's mail host (MX target) plus the inbound SMTP port.
const { data: inboundMailConfig } = useConvexQuery(api.domains.domains.getInboundMailConfig, () =>
	canManageDomains.value ? {} : 'skip'
);
// Show the Receiving (MX) section whenever the deployment has a mail host to
// point at — regardless of whether an inbound feature is on yet. Gating it on
// the flag hid the MX instructions from the very admin trying to enable inbound
// (chicken-and-egg); instead it renders always and shows an honest "not turned
// on yet — here's how" state when `inboundEnabled` is false.
//
// Hold the section until the feature-flag subscription has resolved: the app is
// `ssr: false`, so `flags` starts all-off and `inboundEnabled` would compute
// false during the loading window, flashing a dishonest "not turned on yet"
// banner on an inbound-enabled install. Waiting on `flagsLoading` keeps it true.
const inboundEnabled = computed(() => hasInboundFeature(flags.value));
const showReceivingDns = computed(
	() => Boolean(inboundMailConfig.value?.mailHost) && !flagsLoading.value
);
const dmarcPolicyOptions = computed<{ value: DmarcPolicy; label: string; hint: string }[]>(() => [
	{
		value: 'none',
		label: t('dashboard.admin.delivery.domains.dmarc.none.label'),
		hint: t('dashboard.admin.delivery.domains.dmarc.none.hint'),
	},
	{
		value: 'quarantine',
		label: t('dashboard.admin.delivery.domains.dmarc.quarantine.label'),
		hint: t('dashboard.admin.delivery.domains.dmarc.quarantine.hint'),
	},
	{
		value: 'reject',
		label: t('dashboard.admin.delivery.domains.dmarc.reject.label'),
		hint: t('dashboard.admin.delivery.domains.dmarc.reject.hint'),
	},
]);
const updatingDmarcDomainId = ref<Id<'domains'> | null>(null);

// The toast names the policy by the label the picker showed, not the raw enum.
function dmarcChangedToast(previous: DmarcPolicy, policy: DmarcPolicy): string {
	const label = dmarcPolicyOptions.value.find((option) => option.value === policy)?.label ?? policy;
	switch (dmarcChangeToastKey(previous, policy)) {
		case 'dmarcMonitorOnly':
			return t('dashboard.admin.delivery.domains.toasts.dmarcMonitorOnly');
		case 'dmarcLowered':
			return t('dashboard.admin.delivery.domains.toasts.dmarcLowered', { policy: label });
		case 'dmarcRaised':
			return t('dashboard.admin.delivery.domains.toasts.dmarcRaised', { policy: label });
	}
}

const handleDmarcPolicyChange = async (
	domainId: Id<'domains'>,
	policy: DmarcPolicy,
	previous: DmarcPolicy
) => {
	updatingDmarcDomainId.value = domainId;
	try {
		const result = await setDmarcPolicy({ domainId, policy });
		if (!result.ok) return; // run() already surfaced the failure
		showToast(dmarcChangedToast(previous, policy));
	} finally {
		updatingDmarcDomainId.value = null;
	}
};

// Dev-only: skip DNS verification entirely. Refused server-side on prod
// deployments (assertDevDeployment in apps/api/convex/devShortcuts/_guard.ts).
const handleForceVerify = async (domainId: Id<'domains'>) => {
	forcingDomainId.value = domainId;
	const result = await forceVerifyDomain({ domainId });
	forcingDomainId.value = null;
	if (!result.ok) return;
	showToast(t('dashboard.admin.delivery.domains.toasts.forceVerified'));
};

// SPF coexistence hint for the currently-expanded domain. When a domain that
// isn't verified yet already publishes a foreign SPF record, we proactively
// resolve it (DoH) and suggest a single merged record rather than a second
// v=spf1 (which would be a PermError, RFC 7208 §3.2).
const spfCoexistence = ref<SpfCoexistenceSuggestion | null>(null);

// Toggle domain expansion
const toggleDomainExpansion = (domainId: Id<'domains'>) => {
	const expanding = expandedDomainId.value !== domainId;
	expandedDomainId.value = expanding ? domainId : null;
	// The hint belongs to whichever panel is open — drop it on any change, then
	// recompute only when an unverified domain with an SPF record is expanded.
	spfCoexistence.value = null;
	if (!expanding) return;
	const domain = (domainsData.value ?? []).find((d) => d._id === domainId);
	const spfValue = domain?.dnsRecords?.spf?.value;
	if (!domain || domain.status === 'verified' || !spfValue) return;
	void computeSpfSuggestion(domain.domain, spfValue).then((result) => {
		// Ignore a slow DoH response if the user has since collapsed or switched.
		if (expandedDomainId.value === domainId) spfCoexistence.value = result;
	});
};

useSoleDomainDeepLink({
	hash: () => route.hash,
	domains: () => domainsData.value,
	isAnyExpanded: () => expandedDomainId.value !== null,
	expand: toggleDomainExpansion,
});

// Gentle auto-recheck while a domain panel is open: the polling lifecycle (which
// domain, the mirrored "Checking DNS…" flag, teardown) lives in its own
// composable, over the framework-agnostic poller in `utils/domainAutoRecheck`.
const { autoRecheckActive } = useDomainAutoRecheck({
	expandedDomainId,
	domains: () => domainsData.value ?? [],
	isVerifying: (domainId) => verifyingDomainId.value === domainId,
	verifyDomain,
});
</script>

<template>
	<div>
		<UiPageHeader
			class="mb-6"
			:title="t('dashboard.admin.delivery.domains.title')"
			:description="t('dashboard.admin.delivery.domains.lede')"
		>
			<template #actions>
				<!-- `whitespace-nowrap`: a wrapped label turns the fully rounded pill
				     into an oval. While the list is empty the empty state carries the
				     primary "Add your first domain", so this one steps down to a
				     hairline rather than putting two black pills on one screen. -->
				<UiButton
					:variant="hasNoDomains ? 'secondary' : 'primary'"
					class="gap-2 whitespace-nowrap"
					@click="addModal.open()"
				>
					<PlusIcon class="w-4 h-4" />
					{{ t('dashboard.admin.delivery.domains.addDomain') }}
				</UiButton>
			</template>
		</UiPageHeader>

		<!-- First-load skeleton (shaped like the domain list) -->
		<div v-if="isLoading && !domainsData" class="card overflow-hidden">
			<DashboardListSkeleton variant="card" leading :rows="4" />
		</div>

		<!-- No Team State — a precondition, not an empty list, so the eyebrow
		     names the surface rather than claiming there is nothing here. -->
		<UiEmptyState
			v-else-if="!hasActiveOrganization"
			:icon="GlobeIcon"
			:eyebrow="t('dashboard.admin.delivery.domains.title')"
			:title="t('dashboard.admin.delivery.domains.noTeam.title')"
			:description="t('dashboard.admin.delivery.domains.noTeam.description')"
		/>

		<!-- Content -->
		<div v-else class="space-y-8">
			<!-- Info Card -->
			<div class="card p-6 bg-brand/5 border-brand/20">
				<div class="flex gap-4">
					<UiIconBox :icon="GlobeIcon" size="sm" variant="brand" rounded="lg" />
					<div>
						<h3 class="text-base font-medium text-text-primary mb-1">
							{{ t('dashboard.admin.delivery.domains.whyCustom.title') }}
						</h3>
						<p class="text-sm text-text-secondary">
							{{ t('dashboard.admin.delivery.domains.whyCustom.body') }}
						</p>
					</div>
				</div>
			</div>

			<!-- Per-transport DNS guidance: what to check depends on how this
				 instance sends (managed MTA records vs a relay that signs on your
				 behalf). Demoted below the "why add a domain" card so the first thing
				 under the h1 builds the mental model, not transports. The exact records
				 each configured relay wants follow it. -->
			<DeliveryDomainDnsGuidance />
			<DeliveryRelayDomainStatus />

			<!-- Outbound IP identity is DNS setup too: keep quarantine reasons and
			     exact PTR repair guidance on the day-one domains surface. -->
			<DeliverySendingDetails
				v-if="outboundIpDetail"
				:warming="outboundIpDetail.warming"
				:volume="outboundIpDetail.volume"
			/>

			<!-- No verified domain → offer connecting an external mailbox instead.
			     Only once the list has answered: a failed read proves nothing. -->
			<div
				v-if="isEnabled('mail.external') && domainsData && !hasVerifiedDomain"
				class="card p-6 bg-bg-surface flex items-start gap-4"
			>
				<UiIconBox :icon="MailPlusIcon" size="sm" variant="surface" rounded="lg" />
				<div class="flex-1">
					<h3 class="text-base font-medium text-text-primary mb-1">
						{{ t('dashboard.admin.delivery.domains.noDomain.title') }}
					</h3>
					<p class="text-sm text-text-secondary mb-3">
						{{ t('dashboard.admin.delivery.domains.noDomain.body') }}
					</p>
					<UiButton variant="secondary" size="sm" to="/dashboard/postbox/migrate" class="gap-2">
						<MailPlusIcon class="w-4 h-4" />
						{{ t('dashboard.admin.delivery.domains.noDomain.action') }}
					</UiButton>
				</div>
			</div>

			<!-- A failed read is not an empty list. -->
			<UiQueryBoundary v-if="domainsError" :error="domainsError" @retry="refetchDomains" />

			<!-- Empty State -->
			<UiEmptyState
				v-else-if="domainsData && domainsData.length === 0"
				id="sending-domain-list"
				:icon="GlobeIcon"
				:title="t('dashboard.admin.delivery.domains.empty.title')"
				:description="t('dashboard.admin.delivery.domains.empty.description')"
			>
				<template #action>
					<UiButton class="gap-2" @click="addModal.open()">
						<PlusIcon class="w-4 h-4" />
						{{ t('dashboard.admin.delivery.domains.empty.action') }}
					</UiButton>
				</template>
			</UiEmptyState>

			<!-- Domains List -->
			<div
				v-else-if="domainsData && domainsData.length > 0"
				id="sending-domain-list"
				class="space-y-4"
			>
				<DomainsRecordRow
					v-for="domain in domainsData"
					:id="`domain-${domain._id}`"
					:key="domain._id"
					:domain="domain"
					:is-expanded="expandedDomainId === domain._id"
					:can-force-verify="canForceVerify"
					:can-manage-domains="canManageDomains"
					:is-forcing="forcingDomainId === domain._id"
					:is-verifying="verifyingDomainId === domain._id"
					:is-updating-dmarc="updatingDmarcDomainId === domain._id"
					:auto-recheck-active="autoRecheckActive"
					:spf-coexistence="spfCoexistence"
					:dmarc-policy-options="dmarcPolicyOptions"
					:show-receiving-dns="showReceivingDns"
					:inbound-mail-host="inboundMailConfig?.mailHost ?? null"
					:inbound-port="inboundMailConfig?.inboundPort ?? 25"
					:inbound-enabled="inboundEnabled"
					@toggle="toggleDomainExpansion(domain._id)"
					@force-verify="handleForceVerify(domain._id)"
					@verify="handleVerifyDomain(domain._id)"
					@retry-registration="handleRetryRegistration(domain._id)"
					@delete="deleteModal.open(domain)"
					@dmarc-change="
						(policy) => handleDmarcPolicyChange(domain._id, policy, domain.dmarcPolicy ?? 'none')
					"
				/>
			</div>

			<!-- Tracking Domains (branded open/click tracking) -->
			<div class="pt-2 border-t border-border-subtle">
				<DomainsTrackingDomainsSection />
			</div>
		</div>

		<!-- Add Domain Modal — the guided two-field picker lives in the form
			 component, which composes the single domain string it emits. -->
		<UiModal
			v-model:open="addModal.isOpen.value"
			:title="t('dashboard.admin.delivery.domains.addModalTitle')"
		>
			<DomainsAddDomainForm
				:loading="addModal.isLoading.value"
				@submit="handleAddDomain"
				@cancel="addModal.close()"
			/>
		</UiModal>

		<!-- Delete Domain Confirmation Modal -->
		<UiConfirmationDialog
			v-model:open="deleteModal.isOpen.value"
			:title="t('dashboard.admin.delivery.domains.removeModal.title')"
			:description="
				t('dashboard.admin.delivery.domains.removeModal.description', {
					domain: deleteModal.data.value?.domain ?? '',
				})
			"
			:confirm-text="t('dashboard.admin.delivery.domains.removeModal.confirm')"
			variant="danger"
			:is-loading="deleteModal.isLoading.value"
			@confirm="handleDeleteDomain"
		/>
	</div>
</template>
