<script setup lang="ts">
import { api } from '@owlat/api';
import type { FunctionReturnType } from 'convex/server';
import { formatDateTime } from '~/utils/formatters';
import type { SpfCoexistenceSuggestion } from '~/utils/spfCoexistence';
import {
	getStatusBadgeClass,
	getStatusIcon,
	hasDnsRecords,
	type DmarcPolicy,
} from '~/utils/domainStatus';
import { buildSendingChecklist, waitingDkimKey } from '~/utils/dnsRecordChecklist';
import { EXTERNAL_RECEIVING_PROVIDER_KEYS } from '~/utils/externalReceivingLabels';
// Explicit import (rather than the Nuxt auto-import) so the section resolves in
// the row's own component tests, which stub only the leaf panels.
import SendingDnsSection from './SendingDnsSection.vue';
import { ChevronDownIcon, GlobeIcon, MagicWandIcon, ReloadIcon, TrashIcon } from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';

type DomainRow = FunctionReturnType<typeof api.domains.domains.listByOrganization>[number];

const props = defineProps<{
	domain: DomainRow;
	isExpanded: boolean;
	canForceVerify: boolean;
	canManageDomains: boolean;
	isForcing: boolean;
	isVerifying: boolean;
	isUpdatingDmarc: boolean;
	autoRecheckActive: boolean;
	spfCoexistence: SpfCoexistenceSuggestion | null;
	dmarcPolicyOptions: { value: DmarcPolicy; label: string; hint: string }[];
	showReceivingDns: boolean;
	inboundMailHost: string | null;
	inboundPort: number;
	inboundEnabled: boolean;
}>();

const emit = defineEmits<{
	toggle: [];
	forceVerify: [];
	verify: [];
	retryRegistration: [];
	delete: [];
	dmarcChange: [policy: DmarcPolicy];
}>();

const { t } = useI18n();

/** Status pill copy. An unmapped status falls back to the raw value, capitalized. */
const STATUS_KEYS: Record<string, string> = {
	pending: 'components.domains.recordRow.status.pending',
	verified: 'components.domains.recordRow.status.verified',
	failed: 'components.domains.recordRow.status.failed',
	registering: 'components.domains.recordRow.status.registering',
};
const statusLabel = computed(() => {
	const status = props.domain.status;
	const key = STATUS_KEYS[status];
	return key ? t(key) : status.charAt(0).toUpperCase() + status.slice(1);
});
// The return-path (bounce / MAIL FROM) host as the backend actually keyed it.
// This mirrors the verifier's host rule (dnsVerification.ts): a `hostname` is
// an absolute FQDN (the MTA return-path SPF lives on a sibling domain, e.g.
// `bounce.example.com`), whereas a `host` is relative to the From-domain — the
// SES provider emits `host: 'mail'`, which resolves to `mail.<domain>`; `@`
// means the domain apex itself. Both the collapsed "bounces via …" hint and
// the expanded MAIL FROM heading read from here so the label can never drift
// from the record — and never renders a bare relative label like "mail".
const mailFromHost = computed<string | null>(() => {
	for (const record of props.domain.dnsRecords.mailFrom ?? []) {
		if (record.hostname) return record.hostname;
		if (record.host) {
			return record.host === '@' ? props.domain.domain : `${record.host}.${props.domain.domain}`;
		}
	}
	return null;
});

// Concrete example sender address — resolves the "what is this name for?"
// ambiguity at a glance. The sending identity IS the domain string itself.
const sendsAsAddress = computed(() => `anyone@${props.domain.domain}`);

// WHO RECEIVES MAIL for this domain. Absent means `'owlat'` — every row written
// before the send-only mode existed, and every row where the operator took the
// default — so the branch below is a pure addition: an unmarked domain renders
// byte-identically to how it always has.
//
// This decides which receiving section the expanded panel shows, and the two are
// opposites: one hands over an apex MX record pointing here, the other says not
// to touch the apex MX at all. Getting it wrong in the `'external'` direction is
// the destructive one — it silently takes inbound mail away from Google/Microsoft
// — so the branch reads the stored mode and never infers it.
const isExternalReceiving = computed(() => props.domain.receivingMode === 'external');
// Named in the COLLAPSED row too: the whole point of the mode is that an
// operator can tell at a glance that this domain only sends, without expanding
// anything and without having to remember what they chose.
const receivingProviderLabel = computed(() =>
	t(EXTERNAL_RECEIVING_PROVIDER_KEYS[props.domain.externalReceivingProvider ?? 'other'])
);

// Named on the collapsed row: the domain stays verified while the key waits, so
// nothing else asks the operator to open it.
const hasWaitingDkimKey = computed(
	() => waitingDkimKey(buildSendingChecklist(props.domain)) !== undefined
);

const disclosureRef = ref<HTMLButtonElement | null>(null);

/**
 * A click on the header text toggles the row like the rest of the header, but
 * not when it ends a text selection: the text stays copyable. Focus moves to the
 * disclosure, as a click anywhere else on the row does, so the keyboard picks
 * up from there.
 */
function toggleFromText() {
	if (window.getSelection()?.isCollapsed === false) return;
	disclosureRef.value?.focus({ preventScroll: true });
	emit('toggle');
}

// Registration has SETTLED: the domain is no longer mid-registration and is not
// sitting on a registration failure. The registering placeholder and the
// failure notice REPLACE the setup sections rather than sitting alongside them,
// so this gates everything that only makes sense once the domain exists —
// the DNS guidance, the propagation note, and the Yahoo CFL enrollment flow
// (which is a feedback-loop wizard, not DNS guidance).
const registrationSettled = computed(
	() =>
		props.domain.status !== 'registering' &&
		!(props.domain.status === 'failed' && props.domain.lastRegistrationError)
);
</script>

<template>
	<div class="card p-0 overflow-hidden">
		<!-- Domain Header. A plain layout row: ONE disclosure button and, beside
		     it, the operation buttons, so no interactive control is nested inside
		     another and a key pressed on an action can never reach the toggle. The
		     disclosure is an overlay over the whole row (the full-row click target)
		     and holds no visible content of its own. The identity text and the
		     actions are positioned above it: the text stays selectable and a plain
		     click on it toggles too (`toggleFromText`); everything else in the row
		     either sits below the overlay or ignores the pointer. Below `sm` the
		     actions drop under the identity so the domain name keeps its width. -->
		<div
			class="relative px-4 py-4 sm:px-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between hover:bg-bg-surface/50 transition-colors"
		>
			<button
				ref="disclosureRef"
				type="button"
				class="absolute inset-0 w-full h-full cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-inset"
				:aria-expanded="isExpanded"
				:aria-controls="`domain-records-${domain._id}`"
				:aria-label="t('components.domains.recordRow.rowLabel', { domain: domain.domain })"
				data-testid="domain-disclosure"
				@click="emit('toggle')"
			/>
			<div class="flex items-center gap-4 min-w-0">
				<UiIconBox :icon="GlobeIcon" size="sm" variant="surface" rounded="lg" />
				<!-- Mouse-only by design: the disclosure above is the keyboard route. -->
				<div class="relative min-w-0 cursor-pointer" @click="toggleFromText">
					<div class="flex flex-wrap items-center gap-x-3 gap-y-1">
						<h3 class="text-sm font-medium text-text-primary break-all">{{ domain.domain }}</h3>
						<span
							:class="[
								'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium border',
								getStatusBadgeClass(domain.status),
							]"
						>
							<component
								:is="getStatusIcon(domain.status)"
								:class="[
									'w-3 h-3',
									domain.status === 'registering' && 'animate-spin motion-reduce:animate-none',
								]"
								size="1em"
							/>
							{{ statusLabel }}
						</span>
					</div>
					<!-- Single identity + status hint line (§3.1 mock). Says what the
					     domain is FOR — a concrete example sender address resolves the
					     "what's this name?" ambiguity — plus the bounce host named from
					     the actual return-path record so it can't drift, then the
					     existing status / added-date info. -->
					<p class="text-sm text-text-tertiary mt-0.5" data-testid="sends-as-line">
						{{ t('components.domains.recordRow.sendsAs', { address: sendsAsAddress })
						}}<template v-if="isExternalReceiving">
							·
							<span data-testid="receiving-via-hint">{{
								t('components.domains.recordRow.receivingVia', {
									provider: receivingProviderLabel,
								})
							}}</span></template
						><template v-if="mailFromHost">
							·
							{{ t('components.domains.recordRow.bouncesVia', { host: mailFromHost }) }}</template
						>
						·
						<span v-if="domain.status === 'registering'">
							{{ t('components.domains.recordRow.hint.registering') }}
						</span>
						<span v-else-if="domain.status === 'failed' && domain.lastRegistrationError">
							{{ t('components.domains.recordRow.hint.registrationFailed') }}
						</span>
						<span v-else-if="domain.status === 'verified'">
							{{
								t('components.domains.recordRow.hint.verified', {
									date: formatDateTime(domain.verifiedAt),
								})
							}}
						</span>
						<span v-else-if="domain.lastVerifiedAt">
							{{
								t('components.domains.recordRow.hint.lastChecked', {
									date: formatDateTime(domain.lastVerifiedAt),
								})
							}}
						</span>
						<span v-else>
							{{
								t('components.domains.recordRow.hint.added', {
									date: formatDateTime(domain.createdAt),
								})
							}}
						</span>
					</p>
					<p
						v-if="hasWaitingDkimKey"
						class="text-sm text-warning mt-0.5"
						data-testid="dkim-rotation-hint"
					>
						{{ t('components.domains.dkimRotation.hint') }}
					</p>
				</div>
			</div>

			<div class="flex items-center justify-end gap-2 shrink-0">
				<UiTooltip
					v-if="canForceVerify && domain.status !== 'verified'"
					:text="t('components.domains.recordRow.forceVerifyTitle')"
				>
					<UiButton
						size="sm"
						class="relative gap-1.5 border border-warning/40 bg-warning/10 text-warning hover:bg-warning/20"
						:disabled="isForcing"
						@click="emit('forceVerify')"
					>
						<SpinnerIcon v-if="isForcing" class="w-4 h-4" />
						<MagicWandIcon v-else class="w-4 h-4" />
						{{ t('components.domains.recordRow.forceVerify') }}
						<span
							class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-warning/20 uppercase tracking-wide"
						>
							{{ t('components.domains.recordRow.devBadge') }}
						</span>
					</UiButton>
				</UiTooltip>
				<UiTooltip
					:text="
						domain.status === 'registering'
							? t('components.domains.recordRow.waitingForRegistration')
							: t('components.domains.recordRow.verifyTitle')
					"
				>
					<UiButton
						variant="secondary"
						size="sm"
						class="relative gap-1.5"
						:disabled="isVerifying || domain.status === 'registering'"
						@click="
							domain.status === 'failed' && domain.lastRegistrationError
								? emit('retryRegistration')
								: emit('verify')
						"
					>
						<SpinnerIcon v-if="isVerifying || domain.status === 'registering'" class="w-4 h-4" />
						<ReloadIcon v-else class="w-4 h-4" />
						<template v-if="domain.status === 'registering'">{{
							t('components.domains.recordRow.registering')
						}}</template>
						<template v-else-if="domain.status === 'failed' && domain.lastRegistrationError">{{
							t('common.retry')
						}}</template>
						<template v-else>{{
							isVerifying
								? t('components.domains.recordRow.verifying')
								: t('components.domains.recordRow.verify')
						}}</template>
					</UiButton>
				</UiTooltip>
				<UiTooltip :text="t('components.domains.recordRow.removeDomain')">
					<UiButton
						variant="danger-ghost"
						size="sm"
						class="relative px-2"
						:aria-label="t('components.domains.recordRow.removeDomain')"
						@click="emit('delete')"
					>
						<TrashIcon class="w-4 h-4" />
					</UiButton>
				</UiTooltip>
				<!-- Decorative. Its rotation makes it a stacking context painted above
				     the overlay, so it lets the pointer through to the disclosure. -->
				<div
					aria-hidden="true"
					:class="[
						'w-5 h-5 flex items-center justify-center transition-transform pointer-events-none',
						isExpanded ? 'rotate-180' : '',
					]"
				>
					<ChevronDownIcon class="w-4 h-4 text-text-tertiary" />
				</div>
			</div>
		</div>

		<!-- DNS Records (Expanded) -->
		<Transition name="expand">
			<div
				v-if="isExpanded"
				:id="`domain-records-${domain._id}`"
				class="expand-panel border-t border-border-subtle"
			>
				<div class="expand-panel-inner">
					<div class="px-4 py-4 sm:px-6 bg-bg-surface/30">
						<!-- Registering state -->
						<div
							v-if="domain.status === 'registering'"
							class="flex items-center gap-3 py-8 justify-center"
						>
							<SpinnerIcon class="w-5 h-5 text-info" />
							<p class="text-sm text-text-secondary">
								{{ t('components.domains.recordRow.settingUp') }}
							</p>
						</div>

						<!-- Registration error -->
						<div
							v-else-if="domain.status === 'failed' && domain.lastRegistrationError"
							class="py-4"
						>
							<div class="p-4 bg-error/5 border border-error/20 rounded-xl mb-4">
								<p class="text-sm text-error font-medium mb-1">
									{{ t('components.domains.recordRow.registrationFailed') }}
								</p>
								<p class="text-sm text-text-secondary">
									{{ domain.lastRegistrationError }}
								</p>
							</div>
							<UiButton class="gap-2" @click="emit('retryRegistration')">
								<ReloadIcon class="w-4 h-4" />
								{{ t('components.domains.recordRow.retryRegistration') }}
							</UiButton>
						</div>

						<!-- DNS records (normal state): everything the operator publishes to
					     SEND from this domain. -->
						<SendingDnsSection
							v-else-if="hasDnsRecords(domain.dnsRecords)"
							:domain="domain"
							:is-expanded="isExpanded"
							:can-manage-domains="canManageDomains"
							:is-updating-dmarc="isUpdatingDmarc"
							:auto-recheck-active="autoRecheckActive"
							:spf-coexistence="spfCoexistence"
							:dmarc-policy-options="dmarcPolicyOptions"
							:mail-from-host="mailFromHost"
							@dmarc-change="emit('dmarcChange', $event)"
						/>

						<!-- Per-STREAM sending subdomains: the proposed layout, the
					     reputation-inheritance advice and every record for it in one pass. -->
						<DomainsStreamSubdomainPlanPanel
							v-if="registrationSettled"
							:domain-id="domain._id"
							:can-manage="canManageDomains"
						/>

						<!-- Yahoo's CFL is enrolled against the DKIM DOMAIN, so its guided flow
					     belongs here. Never enrolling is supported; the panel owns its
					     own divider so nothing renders when it has nothing to show. -->
						<DomainsYahooCflPanel
							v-if="registrationSettled"
							:domain-id="domain._id"
							:can-manage="canManageDomains"
						/>

						<!-- Receiving. TWO mutually exclusive sections, because the guidance
					     is opposite: `external` means the operator's own provider keeps
					     the MX and must not be disturbed, so the apex-MX/MTA-STS panel
					     is REPLACED rather than supplemented — showing both would hand
					     a Google Workspace operator the exact record that breaks their
					     inbound mail. The owlat arm is unchanged, including its "not
					     turned on yet" state (the guidance renders whether or not
					     inbound is enabled, so setup is not a chicken-and-egg).

					     The external arm does not depend on a deployment mail host —
					     a send-only install has nothing to point an MX at and the
					     guidance is still exactly right. -->
						<div
							v-if="registrationSettled && (isExternalReceiving || showReceivingDns)"
							class="mt-4 pt-4 border-t border-border-subtle"
						>
							<DomainsExternalReceivingSection
								v-if="isExternalReceiving"
								:domain="domain.domain"
								:provider="domain.externalReceivingProvider ?? null"
								:spf-value="domain.dnsRecords.spf?.value ?? null"
								:return-path-host="mailFromHost"
								:can-manage="canManageDomains"
							/>
							<DomainsReceivingDnsSection
								v-else
								:domain="domain.domain"
								:mail-host="inboundMailHost"
								:inbound-port="inboundPort"
								:inbound-enabled="inboundEnabled"
							/>

							<!-- Changing the answer is an admin task and a destructive-ish
						     write (it re-drops the domain to pending), so the control
						     owns its own confirmation rather than living inline here. -->
							<DomainsReceivingModeSwitch
								v-if="canManageDomains"
								:domain-id="domain._id"
								:domain="domain.domain"
								:mode="isExternalReceiving ? 'external' : 'owlat'"
								:provider="domain.externalReceivingProvider ?? null"
							/>
						</div>

						<!-- Help Text -->
						<DomainsDnsPropagationNote v-if="registrationSettled" />
					</div>
				</div>
			</div>
		</Transition>
	</div>
</template>

<style scoped>
/* Expand transition. It animates the grid row from 0fr to 1fr instead of a
   fixed max-height: an expanded domain is taller than any cap, and a cap clips
   the panel on open and snaps it on close. The padded content sits in an
   unpadded inner wrapper because a padded grid item cannot shrink below its
   padding. */
.expand-panel {
	display: grid;
	grid-template-rows: 1fr;
}

.expand-panel-inner {
	min-height: 0;
}

.expand-enter-active,
.expand-leave-active {
	transition-property: opacity, grid-template-rows;
	transition-duration: var(--motion-moderate);
	transition-timing-function: var(--ease-spring);
}

.expand-enter-active .expand-panel-inner,
.expand-leave-active .expand-panel-inner {
	overflow: hidden;
}

.expand-enter-from,
.expand-leave-to {
	opacity: 0;
	grid-template-rows: 0fr;
}
</style>
