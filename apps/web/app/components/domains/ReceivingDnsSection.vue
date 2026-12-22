<script setup lang="ts">
/**
 * Inbound ("Receiving") DNS guidance for one sending domain — the inbound
 * mirror of the SPF/DKIM/DMARC/MAIL FROM panels. Shows the MX record the domain
 * must publish to receive mail through this deployment's MTA, plus the inbound
 * SMTP port + firewall note.
 *
 * The MX derivation is the pure `buildInboundMxRecords` helper (unit-tested);
 * the copyable host/value reuse the same `DomainsDNSRecordPanel` the sending
 * side uses. Renders nothing when there is no mail host to point at (send-only
 * install with no MTA).
 *
 * The section renders whether or not inbound is turned on, to break the
 * chicken-and-egg where an admin setting inbound up couldn't find the MX
 * instructions because they were hidden behind the very flag they were trying
 * to enable. When `inboundEnabled` is false we show an honest "receiving isn't
 * turned on yet — here's how" banner with the enable path (Settings → Features)
 * plus the MX record to add, and skip the live reverse-DNS preflight (there is
 * nothing to accept mail yet, so the port/PTR verdict would be misleading).
 *
 * Reverse DNS (PTR) is checked, not just advised: a live FCrDNS preflight
 * (`checkReceivingReverseDns`) runs once against this deployment's own mail
 * host and shows a green (confirmed) / amber (missing or mismatched) line. The action is admin-gated and fail-soft — a DNS hiccup
 * resolves to "not confirmed" and never breaks the panel. Port-25 egress
 * reachability isn't testable from the backend, so that stays advisory text.
 */
import { api } from '@owlat/api';
import { trySplitZone } from '@owlat/shared';
import { buildInboundMxRecords, buildMtaStsDnsRecords } from '~/utils/inboundDns';
import { ArrowRightIcon } from '@coolicons/vue';

const props = defineProps<{
	/** The sending domain whose inbound MX records to derive. */
	domain: string;
	/** This deployment's mail host (MTA EHLO hostname), or null when unset. */
	mailHost: string | null | undefined;
	/** The inbound SMTP port other mail servers deliver to. */
	inboundPort: number;
	/**
	 * Whether an inbound feature is turned on for this deployment. When false the
	 * MX guidance still renders (so setup isn't a chicken-and-egg), but framed as
	 * a "not turned on yet — here's how" state and the reverse-DNS preflight is
	 * skipped.
	 */
	inboundEnabled: boolean;
}>();

const { t } = useI18n();

const mxRecords = computed(() => buildInboundMxRecords(props.domain, props.mailHost));

// The registrable zone the records actually go in — the DNS provider that
// manages this (e.g. `example.com` for a sending domain `mail.example.com`).
// Fail-soft to the raw domain when there is no registrable zone (self-host dev).
const registrableZone = computed(() => trySplitZone(props.domain)?.registrable ?? props.domain);

// MTA-STS publishing (RFC 8461): when the operator has turned on a policy
// (`mtaStsMode` testing/enforce) the admin-gated guidance carries the current
// policy id, from which we derive the `_mta-sts` TXT + `mta-sts` CNAME records
// the domain must publish. The CNAME target is this Owlat instance's own web
// host (where the policy file is served). No policy → no id → no rows.
const { data: mtaStsGuidance } = useConvexQuery(api.domains.mtaSts.getMtaStsGuidance, {});

const runtimeConfig = useRuntimeConfig();
const webHost = computed<string | null>(() => {
	const siteUrl = runtimeConfig.public.siteUrl || '';
	try {
		return siteUrl ? new URL(siteUrl).host : null;
	} catch {
		return null;
	}
});

const mtaStsRecords = computed(() =>
	buildMtaStsDnsRecords(mtaStsGuidance.value?.policyId ?? null, webHost.value)
);

// Live verification that the operator's published MTA-STS records + served
// policy actually match what this deployment generates (the same fail-soft
// pattern as the reverse-DNS preflight). Admin-gated + never throws: a lookup
// or fetch hiccup resolves to "not verified yet", never an error. The shared
// composable runs it once the domain is publishing a policy (records present),
// so a deployment with no policy makes no backend call.
const { verification: mtaStsVerification, checked: mtaStsChecked } = useMtaStsVerification(() =>
	mtaStsRecords.value.length > 0 ? props.domain : null
);

// Live reverse-DNS (PTR / FCrDNS) preflight for the deployment's mail host. The
// backend reads the host authoritatively from env and never throws; `run()`
// surfaces the structured verdict (or undefined on the off chance it faults),
// so the panel simply omits the status line rather than erroring.
const { run: runReverseDnsCheck } = useBackendOperation(
	api.domains.dnsVerification.checkReceivingReverseDns,
	{ label: () => t('components.domains.receivingDnsSection.reverseDnsOperation'), type: 'action' }
);

type ReverseDnsVerdict = BackendOperationValue<ReturnType<typeof runReverseDnsCheck>>;
const reverseDns = ref<ReverseDnsVerdict | undefined>(undefined);
const reverseDnsChecked = ref(false);

// Run the PTR preflight once both a mail host and inbound-enabled are true. A
// `watch` (not `onMounted`) is required because the app is `ssr: false`: on a
// cold boot / deep link `inboundEnabled` is false from the flag defaults until
// the live subscription resolves, so a one-shot mount check would early-return
// and never run the preflight when flags flip on. The `hasRun` guard keeps it a
// single check; skipping while inbound is off avoids a misleading verdict and a
// backend call for a deployment that isn't accepting mail yet.
const hasRun = ref(false);
watch(
	() => Boolean(props.mailHost) && props.inboundEnabled,
	async (ready) => {
		if (!ready || hasRun.value) return;
		hasRun.value = true;
		const verdict = await runReverseDnsCheck({});
		reverseDns.value = verdict.ok ? verdict.result : undefined;
		reverseDnsChecked.value = true;
	},
	{ immediate: true }
);
</script>

<template>
	<div v-if="mxRecords.length > 0" class="pt-2">
		<h4 class="text-2xs font-medium text-text-tertiary uppercase tracking-wider mb-2">
			{{ t('components.domains.receivingDnsSection.heading') }}
		</h4>

		<!-- Honest "not turned on yet" state — receiving is off, but we still show
		     the enable path + MX record so setup isn't a chicken-and-egg. -->
		<div
			v-if="!inboundEnabled"
			data-testid="receiving-not-enabled"
			class="mb-3 p-4 bg-bg-surface rounded-xl border border-border-subtle"
		>
			<I18nT
				keypath="components.domains.receivingDnsSection.notEnabled.body"
				tag="p"
				scope="global"
				class="text-sm text-text-secondary"
			>
				<template #headline>
					<strong class="text-text-primary">
						{{ t('components.domains.receivingDnsSection.notEnabled.headline') }}
					</strong>
				</template>
			</I18nT>
			<NuxtLink
				to="/dashboard/admin/instance/features"
				class="inline-flex items-center gap-1 text-sm text-brand hover:underline mt-2"
			>
				{{ t('components.domains.receivingDnsSection.notEnabled.enableLink') }}
				<ArrowRightIcon class="w-3.5 h-3.5" />
			</NuxtLink>
		</div>

		<I18nT
			keypath="components.domains.receivingDnsSection.intro"
			tag="p"
			scope="global"
			class="text-sm text-text-secondary mb-3"
		>
			<template #domain>
				<strong class="text-text-primary">{{ domain }}</strong>
			</template>
			<template #zone>
				<strong class="text-text-primary" data-testid="receiving-zone">{{
					registrableZone
				}}</strong>
			</template>
			<template #mailHost>
				<code class="bg-bg-surface px-1.5 py-0.5 rounded text-xs">{{ mailHost }}</code>
			</template>
		</I18nT>

		<div class="space-y-3">
			<div v-for="(mx, i) in mxRecords" :key="`mx-${i}`">
				<p class="text-xs text-text-tertiary mb-1">
					{{ t('components.domains.receivingDnsSection.priorityLabel') }}
					<code class="bg-bg-surface px-1.5 py-0.5 rounded">{{ mx.priority }}</code>
				</p>
				<DomainsDNSRecordPanel
					:record="{ type: mx.type, host: mx.host, value: mx.value }"
					label="MX"
					:domain="domain"
				/>
			</div>
		</div>

		<!-- MTA-STS (RFC 8461) records — shown only once the operator turns on a
		     policy (Delivery → provider config). These let senders REQUIRE
		     encrypted delivery to your mail server. -->
		<div v-if="mtaStsRecords.length > 0" class="mt-5">
			<p class="text-xs font-medium text-text-tertiary uppercase tracking-wider mb-2">
				{{ t('components.domains.receivingDnsSection.mtaSts.heading') }}
			</p>
			<I18nT
				keypath="components.domains.receivingDnsSection.mtaSts.intro"
				tag="p"
				scope="global"
				class="text-sm text-text-secondary mb-3"
			>
				<template #domain>
					<strong class="text-text-primary">{{ domain }}</strong>
				</template>
				<template #zone>
					<strong class="text-text-primary">{{ registrableZone }}</strong>
				</template>
			</I18nT>
			<div class="space-y-3">
				<DomainsDNSRecordPanel
					v-for="(rec, i) in mtaStsRecords"
					:key="`mta-sts-${i}`"
					:record="{ type: rec.type, host: rec.host, value: rec.value }"
					:label="rec.type"
					:domain="domain"
				/>
			</div>

			<!-- Live verify verdict: does the published policy match what we serve? -->
			<p
				v-if="mtaStsChecked && mtaStsVerification && mtaStsVerification.verified"
				class="text-sm text-success mt-3"
			>
				{{ t('components.domains.receivingDnsSection.mtaSts.verified') }}
			</p>
			<p
				v-else-if="mtaStsChecked && mtaStsVerification && !mtaStsVerification.verified"
				class="text-sm text-warning mt-3"
			>
				{{ t('components.domains.receivingDnsSection.mtaSts.notVerified') }}
			</p>
		</div>

		<!-- Operational detail (firewall + live PTR verdict) only matters once
		     receiving is actually turned on. -->
		<div
			v-if="inboundEnabled"
			class="mt-4 p-4 bg-bg-surface rounded-xl border border-border-subtle"
		>
			<I18nT
				keypath="components.domains.receivingDnsSection.firewall.body"
				tag="p"
				scope="global"
				class="text-sm text-text-secondary"
			>
				<template #headline>
					<strong class="text-text-primary">
						{{ t('components.domains.receivingDnsSection.firewall.headline') }}
					</strong>
				</template>
				<template #mailHost>
					<code class="bg-bg-deep px-1.5 py-0.5 rounded text-xs">{{ mailHost }}</code>
				</template>
				<template #portCode>
					<code class="bg-bg-deep px-1.5 py-0.5 rounded text-xs">{{ inboundPort }}</code>
				</template>
				<template #port>{{ inboundPort }}</template>
			</I18nT>

			<!-- Live reverse-DNS (PTR) verdict — replaces the old static advice. -->
			<I18nT
				v-if="reverseDnsChecked && reverseDns && reverseDns.matchesHost"
				keypath="components.domains.receivingDnsSection.reverseDns.confirmed"
				tag="p"
				scope="global"
				class="text-sm text-success mt-2"
			>
				<template #ptr>
					<code class="bg-bg-deep px-1.5 py-0.5 rounded text-xs">{{ reverseDns.ptrValue }}</code>
				</template>
			</I18nT>
			<I18nT
				v-else-if="reverseDnsChecked && reverseDns && reverseDns.hasPtr"
				keypath="components.domains.receivingDnsSection.reverseDns.mismatch"
				tag="p"
				scope="global"
				class="text-sm text-warning mt-2"
			>
				<template #ptr>
					<code class="bg-bg-deep px-1.5 py-0.5 rounded text-xs">{{ reverseDns.ptrValue }}</code>
				</template>
				<template #host>
					<code class="bg-bg-deep px-1.5 py-0.5 rounded text-xs">{{ reverseDns.checkedHost }}</code>
				</template>
			</I18nT>
			<I18nT
				v-else-if="reverseDnsChecked && reverseDns && !reverseDns.hasPtr"
				keypath="components.domains.receivingDnsSection.reverseDns.missing"
				tag="p"
				scope="global"
				class="text-sm text-warning mt-2"
			>
				<template #host>
					<code class="bg-bg-deep px-1.5 py-0.5 rounded text-xs">{{ reverseDns.checkedHost }}</code>
				</template>
			</I18nT>
		</div>
	</div>
</template>
