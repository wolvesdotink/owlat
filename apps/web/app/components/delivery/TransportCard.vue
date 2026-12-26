<script setup lang="ts">
/**
 * The one transport card that leads the Delivery hub.
 *
 * Sending has three first-class shapes (Owlat’s own mail server, Amazon SES, or
 * a generic SMTP relay), and an operator should not have to dig through the
 * setup sub-pages to learn which one is live and whether it’s healthy. This card
 * makes that the headline: current transport, ready/not-ready state, recent health,
 * and a single "Change transport" action. Provider-routing is demoted to an
 * "Advanced routing" link at the foot — the escape hatch, not the front door.
 *
 * Non-secret by construction: it reads `getTransportSummary` (member-safe, no
 * credentials, no env-presence map). Editing the transport lives on the
 * admin-gated config page this links to, so a member can see the state without
 * being able to change it.
 */
import { api } from '@owlat/api';
import { deriveTransportDisplay } from '~/utils/transportState';
import { healthChipClass, healthDotClass, healthTextClass } from '~/utils/healthTone';
import { formatCompactRelativeTime, formatNumber } from '~/utils/formatters';
import { useLocalized } from '~/composables/useLocalized';
import { useInstanceTransportPage } from '~/composables/useInstanceTransportPage';
import { useRelayWaitCopy } from '~/composables/useRelayWaitCopy';
import InstanceTransportNotice from './InstanceTransportNotice.vue';
import RelayWaitNotice from './RelayWaitNotice.vue';
import {
	CircleCheckIcon,
	CircleCloseIcon,
	CircleWarningIcon,
	PaperPlaneIcon,
	RouteIcon,
	Slider1Icon,
} from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';

const { t } = useI18n();

/**
 * The transport name and its one-line description come out of
 * `utils/transportState`, a module-scope definition set that carries i18n keys
 * rather than sentences (the registry convention), and a key may arrive with the
 * values its message interpolates. A plain string is still accepted so a name
 * from the catalog, the backend or an unknown `EMAIL_PROVIDER` reads as itself.
 */
const localized = useLocalized();

const {
	data: summary,
	isLoading,
	error,
	refetch,
} = useOrganizationQuery(api.delivery.status.getTransportSummary);

const display = computed(() => (summary.value ? deriveTransportDisplay(summary.value) : null));

// The desktop app cannot run the transport editor; the card says where the
// transport is changed instead of linking to controls that would fail there.
const { isDesktop } = useInstanceTransportPage();

// The readiness panel above names a missing transport as its first gate, with the
// link to set one up. The desktop app keeps the card for its notice.
const isCoveredByReadiness = computed(
	() =>
		!!display.value &&
		!display.value.isConfigured &&
		!summary.value?.advancedRoutingActive &&
		!isDesktop
);

const lastCheckedLabel = computed(() => {
	const at = summary.value?.infrastructure?.observedAt ?? summary.value?.health?.lastCheckedAt;
	return at ? formatCompactRelativeTime(at) : null;
});

const { isInForce } = useRelayWaitCopy();
/** A limit is no failure, so the health stays good; "Sending normally" above waiting mail would be wrong. */
const isHealthShown = computed(() => {
	const waits = summary.value?.relayWaits;
	const isWaiting = !!waits && [...waits.campaign, ...waits.transactional].some(isInForce);
	return !(isWaiting && display.value?.healthTone === 'success');
});

const infrastructureChecks = computed(() => {
	const health = summary.value?.infrastructure;
	if (!health) return [];
	return [
		{
			label: t('components.delivery.transportCard.checks.queueStore'),
			ok: health.isRedisConnected,
		},
		{
			label: t('components.delivery.transportCard.checks.deliveryWorker'),
			ok: health.isWorkerAlive,
		},
		{ label: t('components.delivery.transportCard.checks.dnsResolver'), ok: health.isDnsReachable },
		{
			label: t('components.delivery.transportCard.checks.outboundSmtp'),
			ok: health.smtpOutbound?.status === 'ok',
		},
	];
});
</script>

<template>
	<UiCard v-if="!isCoveredByReadiness" padding="none" overflow="hidden">
		<!-- Loading -->
		<div v-if="isLoading" class="p-6 flex items-center gap-3 text-text-tertiary">
			<SpinnerIcon class="w-5 h-5" />
			<span class="text-sm">{{ t('components.delivery.transportCard.loading') }}</span>
		</div>

		<!-- Error (e.g. transiently unavailable) -->
		<UiQueryBoundary
			v-else-if="error"
			:error="error"
			:error-message="t('components.delivery.transportCard.error')"
			@retry="refetch"
		/>

		<div v-else-if="display && summary" class="p-6 space-y-5">
			<!-- Headline: transport + state chips -->
			<div class="flex items-start justify-between gap-4">
				<div class="flex items-start gap-3 min-w-0">
					<UiIconBox :icon="PaperPlaneIcon" size="md" variant="brand" rounded="lg" />
					<div class="min-w-0">
						<p class="text-xs font-medium uppercase tracking-wide text-text-tertiary">
							{{ t('components.delivery.transportCard.eyebrow') }}
						</p>
						<h2 class="text-base font-medium text-text-primary truncate">
							{{ localized(display.label) }}
						</h2>
						<p class="text-sm text-text-secondary mt-0.5">{{ localized(display.description) }}</p>
					</div>
				</div>
				<span
					class="px-2.5 py-1 rounded-full text-xs font-medium shrink-0"
					:class="healthChipClass[display.configuredTone]"
				>
					{{ t(display.configuredLabel) }}
				</span>
			</div>

			<!-- Health + last-checked line -->
			<div v-if="isHealthShown" class="flex flex-wrap items-center gap-x-4 gap-y-2">
				<span
					class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium"
					:class="healthChipClass[display.healthTone]"
				>
					<span class="w-1.5 h-1.5 rounded-full" :class="healthDotClass[display.healthTone]" />
					{{ t(display.healthLabel) }}
				</span>
				<span v-if="lastCheckedLabel" class="text-xs text-text-tertiary">
					{{ t('components.delivery.transportCard.lastChecked', { when: lastCheckedLabel }) }}
				</span>
			</div>

			<!-- Built-in MTA infrastructure signals come from the periodic /health
				 snapshot, independently of whether a recent message happened to send. -->
			<div
				v-if="infrastructureChecks.length"
				class="grid grid-cols-2 lg:grid-cols-4 gap-2 rounded-lg bg-bg-surface p-3"
			>
				<!-- The glyph and the hidden word carry the state, not the colour alone. -->
				<div
					v-for="check in infrastructureChecks"
					:key="check.label"
					class="flex items-center gap-2 text-xs text-text-secondary"
				>
					<component
						:is="check.ok ? CircleCheckIcon : CircleCloseIcon"
						aria-hidden="true"
						class="w-3.5 h-3.5 shrink-0"
						:class="healthTextClass[check.ok ? 'success' : 'error']"
					/>
					<span>
						{{ check.label
						}}<span class="sr-only"
							>:
							{{
								check.ok
									? t('components.delivery.transportCard.checks.up')
									: t('components.delivery.transportCard.checks.down')
							}}</span
						>
					</span>
					<span v-if="!check.ok" class="text-error" aria-hidden="true">{{
						t('components.delivery.transportCard.checks.down')
					}}</span>
				</div>
			</div>

			<!-- Shown whatever the page header names: a cause such as a held IP comes first
			     there, and the queue it fills would not be mentioned anywhere else. -->
			<div
				v-if="summary.fullQueue"
				data-testid="full-queue"
				class="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/8 p-3 text-sm text-text-primary"
			>
				<CircleWarningIcon class="mt-0.5 h-4 w-4 shrink-0 text-warning" />
				<div class="space-y-1">
					<p class="font-medium">
						{{
							t('components.delivery.transportCard.fullQueue.title', {
								waiting: formatNumber(summary.fullQueue.waiting),
								limit: formatNumber(summary.fullQueue.limit),
							})
						}}
					</p>
					<p v-if="summary.fullQueue.refuses === 'all'" class="text-text-secondary">
						{{ t('components.delivery.transportCard.fullQueue.allRefused') }}
					</p>
					<p class="text-text-secondary">
						{{ t('components.delivery.transportCard.fullQueue.body') }}
						<NuxtLink
							to="/dashboard/admin/delivery/deliverability"
							class="font-medium text-text-primary underline"
							>{{ t('components.delivery.transportCard.fullQueue.action') }}</NuxtLink
						>
					</p>
				</div>
			</div>

			<!-- An instance older than this desktop app does not report waits. -->
			<RelayWaitNotice v-if="summary.relayWaits" :waits="summary.relayWaits" />

			<!-- Advanced-routing-in-use note. A missing transport gets no nudge here:
			     the readiness panel directly above already names it as the first
			     gate, with its action. -->
			<p
				v-if="display.isConfigured && summary.advancedRoutingActive"
				class="flex items-start gap-2 text-sm text-text-secondary rounded-lg bg-bg-surface px-3 py-2"
			>
				<RouteIcon class="w-4 h-4 text-text-tertiary mt-0.5 shrink-0" />
				<span>{{ t('components.delivery.transportCard.advancedRoutingActive') }}</span>
			</p>

			<InstanceTransportNotice v-if="isDesktop" compact />

			<!-- Actions -->
			<div class="flex flex-wrap items-center gap-3 pt-1">
				<UiButton v-if="!isDesktop" to="/dashboard/admin/delivery/transport">
					<Slider1Icon class="w-4 h-4" />
					{{
						display.isConfigured
							? t('components.delivery.transportCard.changeTransport')
							: t('components.delivery.transportCard.setUpSending')
					}}
				</UiButton>
				<NuxtLink
					to="/dashboard/admin/delivery/provider-routing"
					class="inline-flex items-center gap-1.5 text-sm font-medium text-text-secondary hover:text-brand transition-colors duration-(--motion-fast)"
				>
					<RouteIcon class="w-4 h-4" />
					{{ t('components.delivery.transportCard.advancedRouting') }}
				</NuxtLink>
			</div>
		</div>
	</UiCard>
</template>
