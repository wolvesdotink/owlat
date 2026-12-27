<script setup lang="ts">
/**
 * PER-STREAM SENDING SUBDOMAINS — the wizard panel.
 *
 * Domain reputation is evaluated PER FQDN and does NOT inherit from the
 * registrable root, so a bad campaign on one name can drag password resets down
 * with it. Separating `news.` from `mail.` is industry standard, and until this
 * panel the wizard neither offered nor encouraged it. The proposed layout is
 * therefore shown BY DEFAULT, not behind an expert toggle, and the
 * reputation-inheritance rule is said HERE rather than in the docs. Only the
 * DNS records for the proposed names sit one click down: they are work for
 * names the operator has not created yet, and open they would bury the
 * records of the domain being viewed, which the same expanded row shows.
 *
 * Every decision rendered here is DERIVED by the backend's pure core
 * (`domains/streamSubdomains.ts`, `streamSubdomainRecords.ts`, `bimi.ts`): the
 * component recomputes nothing, so the screen can never disagree with the table
 * the operator is about to publish.
 *
 * SINGLE-IP DEPLOYMENTS ARE THE COMMON CASE. With one address the two pools are
 * the same address and the panel says so plainly — the subdomain split still
 * delivers the isolation that matters, because domain reputation is what is
 * doing the work. Nothing on this screen assumes a second IP.
 *
 * NO EXTERNAL ACCOUNT IS LOAD-BEARING. With zero third-party credentials
 * the table renders in full; a relay arm simply contributes no second DKIM row.
 * BIMI is an OFFER gated on the DMARC precondition — never a nag, and absent
 * entirely when the precondition does not hold.
 */
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import { serverSettingField } from '~/utils/serverSettingFields';
import { streamLabel } from '~/utils/deliverabilityMeasurement';
import DeliveryEnvSetupSteps from '~/lib/envSetupStepsAsync';
import { useLocalized } from '~/composables/useLocalized';
import { CircleInfoIcon } from '@coolicons/vue';

const props = defineProps<{
	domainId: Id<'domains'>;
	/** Whether the current member may change domain settings. */
	canManage: boolean;
}>();

const { t, te, locale } = useI18n();

const localized = useLocalized();

const recordsOpen = ref(false);

/** The streams a name carries, as words ("Campaigns and automations"), not enums. */
const streamsCopy = (streams: readonly Parameters<typeof streamLabel>[0][]): string =>
	new Intl.ListFormat(locale.value, { type: 'conjunction' }).format(
		streams.map((stream) => localized(streamLabel(stream)))
	);

/**
 * Advice arrives keyed with its English copy. The key picks the translated
 * line; a key this catalog does not know yet keeps the backend's sentence.
 */
const adviceCopy = (line: { key: string; text: string }): string => {
	const key = `components.domains.streamSubdomainPlanPanel.advice.${line.key}`;
	return te(key) ? t(key) : line.text;
};

// Admin-gated on the backend, so a member who cannot manage domains must not
// subscribe at all (matches YahooCflPanel / MtaStsModeCard).
const { data: plan, refetch } = useConvexQuery(
	api.domains.streamSubdomainWizard.getStreamSubdomainPlan,
	() => (props.canManage ? { domainId: props.domainId } : 'skip')
);

const ready = computed(() => (plan.value?.ok === true ? plan.value : null));

type ReadyPlan = NonNullable<typeof ready.value>;
type ProposalRow = ReadyPlan['subdomains'][number];
type PlanRecord = ReadyPlan['records'][number];

// The backend keeps its unions on the wire, so both maps are TOTAL: a role or a
// record purpose the backend can emit and this screen cannot label is a type
// error here rather than a raw enum leaking into the UI at runtime.
const ROLE_LABEL_KEYS: Record<ProposalRow['role'], string> = {
	transactional: 'components.domains.streamSubdomainPlanPanel.roles.transactional',
	bulk: 'components.domains.streamSubdomainPlanPanel.roles.bulk',
	bounce: 'components.domains.streamSubdomainPlanPanel.roles.bounce',
};

const RECORD_LABELS: Record<PlanRecord['purpose'], string> = {
	spf: 'SPF',
	dkim: 'DKIM',
	dmarc: 'DMARC',
	mx: 'MX',
};

/**
 * Why a row has no value yet, in the terms of THAT row.
 *
 * Our own selector appears the moment the name is registered; the relay's key
 * lives at the ESP and adding the name will never produce it. One sentence for
 * both would be wrong for one of them.
 *
 * The relay sentence has to NAME THE SELECTOR, because the only host this row
 * can show is the bare `_domainkey.<subdomain>` parent — a TXT published there
 * is at a name no verifier queries. The record belongs at
 * `<their selector>._domainkey.<subdomain>`, and the operator learns the
 * selector from the same dashboard as the value.
 */
const relayPendingExplanation = (subdomain: string): string =>
	t('components.domains.streamSubdomainPlanPanel.relayPendingExplanation', {
		name: `<selector>._domainkey.${subdomain}`,
	});

/**
 * Flatten the generated rows into what DNSRecordPanel renders.
 *
 * `value` arrives ALREADY RESOLVED from the backend (`streamSubdomainRecordValue`
 * is the one place that decides what is copyable for a row), so nothing here
 * branches on the record's purpose to build a DNS value. Two renderers of one
 * DNS value drift; this component is not the second one.
 *
 * ROWS FOR THE DOMAIN BEING VIEWED ARE DROPPED. This panel is mounted inside the
 * SAME expanded record row as that domain's shipped SPF/DKIM/DMARC panels, and
 * `mail.`/`news.` are exactly the names the Add-Domain form suggests — so the
 * host is normally one of the three proposed ones. The values are identical
 * either way (the backend builds them from the same source the provider adapter
 * does), but showing the operator the same record twice under two headings is
 * not information, it is doubt.
 */
const recordPanels = computed(() =>
	(ready.value?.records ?? [])
		.filter((record) => record.subdomain !== ready.value?.domain)
		.map((record, index) => ({
			key: `${record.host}-${record.purpose}-${index}`,
			label:
				record.purpose === 'dkim'
					? t('components.domains.streamSubdomainPlanPanel.dkimLabel', {
							arm: t(
								record.arm === 'own'
									? 'components.domains.streamSubdomainPlanPanel.arms.own'
									: 'components.domains.streamSubdomainPlanPanel.arms.relay'
							),
						})
					: RECORD_LABELS[record.purpose],
			record: {
				type: record.type,
				host: record.host,
				hostIsFqdn: true,
				value: record.value,
				...(record.purpose === 'mx' ? { priority: record.priority } : {}),
			},
			pendingExplanation:
				record.purpose === 'dkim' && record.arm === 'reference'
					? relayPendingExplanation(record.subdomain)
					: undefined,
			// No selector yet ⇒ no name yet. The row still has to exist (it is
			// work the operator owes DNS), but the parent is context, not a paste
			// target — see DNSRecordPanel's `hostNotYetKnown`.
			hostNotYetKnown: record.purpose === 'dkim' && record.value === null,
		}))
);

type RejectedInput = ReadyPlan['bimiOffers'][number]['offer']['rejectedInputs'][number];

const BIMI_VARIABLES: Record<RejectedInput, string> = {
	logoUrl: 'MTA_BIMI_LOGO_URL',
	vmcUrl: 'MTA_BIMI_VMC_URL',
};
const REJECTED_INPUT_LABELS: Record<RejectedInput, string> = {
	logoUrl: 'shared.serverSettings.fields.bimiLogo',
	vmcUrl: 'shared.serverSettings.fields.bimiVmc',
};

/** Name the value to fix rather than silently rendering nothing. */
const rejectedInputCopy = (keys: readonly RejectedInput[]): string =>
	t('components.domains.streamSubdomainPlanPanel.bimiRejected', {
		inputs: new Intl.ListFormat(locale.value, { type: 'conjunction' }).format(
			keys.map((key) => t(REJECTED_INPUT_LABELS[key]))
		),
	});

/** Offers only — an ineligible domain shows nothing about BIMI at all. */
const bimiOffers = computed(() =>
	(ready.value?.bimiOffers ?? []).filter((entry) => entry.offer.offered)
);

/** One logo and one certificate for every domain, so one input each. */
const bimiInputs = computed(() => {
	const offers = bimiOffers.value.map(({ offer }) => offer);
	const isRejected = (key: RejectedInput) =>
		offers.some((offer) => offer.rejectedInputs.includes(key));
	const record = offers.find((offer) => offer.record)?.record;
	return [
		{ key: 'logoUrl' as const, isInUse: record !== undefined },
		{ key: 'vmcUrl' as const, isInUse: record?.value.includes('; a=') === true },
	].map(({ key, isInUse }) => ({
		variable: BIMI_VARIABLES[key],
		isInUse,
		isRejected: isRejected(key),
	}));
});
</script>

<template>
	<section
		v-if="ready"
		class="mt-4 pt-4 border-t border-border-subtle"
		data-testid="stream-subdomain-plan"
	>
		<h4 class="text-sm font-medium text-text-primary">
			{{ t('components.domains.streamSubdomainPlanPanel.heading') }}
		</h4>
		<p class="mt-1 text-xs text-text-secondary">
			{{ t('components.domains.streamSubdomainPlanPanel.intro') }}
		</p>

		<!-- The proposal — shown by default, not behind a toggle. -->
		<ul class="mt-3 space-y-2" data-testid="stream-subdomain-list">
			<li
				v-for="entry in ready.subdomains"
				:key="entry.host"
				class="rounded-lg border border-border-subtle bg-bg-surface p-3"
			>
				<div class="flex flex-wrap items-baseline gap-2">
					<code class="font-mono text-sm text-text-primary">{{ entry.host }}</code>
					<span class="text-xs text-text-tertiary">{{ t(ROLE_LABEL_KEYS[entry.role]) }}</span>
					<!-- Work already done is shown as done, never re-proposed. -->
					<span
						v-if="entry.alreadyRegistered"
						class="text-xs text-text-tertiary"
						data-testid="stream-subdomain-registered"
						>{{ t('components.domains.streamSubdomainPlanPanel.alreadyAdded') }}</span
					>
				</div>
				<p v-if="entry.streams.length > 0" class="mt-1 text-xs text-text-secondary">
					{{
						t('components.domains.streamSubdomainPlanPanel.carries', {
							streams: streamsCopy(entry.streams),
						})
					}}
				</p>
			</li>
		</ul>

		<!-- The advice belongs in the wizard, not the docs. -->
		<ul class="mt-3 space-y-1.5" data-testid="stream-subdomain-advice">
			<li
				v-for="line in ready.advice"
				:key="line.key"
				class="flex items-start gap-2 text-xs text-text-secondary"
				:data-advice-key="line.key"
			>
				<CircleInfoIcon class="mt-0.5 h-3.5 w-3.5 shrink-0 text-text-tertiary" />
				<span>{{ adviceCopy(line) }}</span>
			</li>
		</ul>

		<!-- Each new sending name warms from day one; it inherits nothing. -->
		<p
			v-if="ready.warmingPlans.length > 0"
			class="mt-3 text-xs text-text-tertiary"
			data-testid="stream-subdomain-warming"
		>
			{{
				t('components.domains.streamSubdomainPlanPanel.warming', {
					count: ready.warmingPlans.length,
				})
			}}
		</p>

		<!-- ONE PASS: every record for every subdomain, generated together. -->
		<UiDisclosure
			v-if="recordPanels.length > 0"
			v-model="recordsOpen"
			class="mt-4"
			:label="
				t('components.domains.streamSubdomainPlanPanel.recordsDisclosure', {
					count: recordPanels.length,
				})
			"
		>
			<div class="space-y-3" data-testid="stream-subdomain-records">
				<DomainsDNSRecordPanel
					v-for="panel in recordPanels"
					:key="panel.key"
					:record="panel.record"
					:label="panel.label"
					:domain="ready.domain"
					:pending-explanation="panel.pendingExplanation"
					:host-not-yet-known="panel.hostNotYetKnown"
				/>
			</div>
		</UiDisclosure>

		<!-- BIMI: offered only once DMARC is enforcing, and never a nag. -->
		<div
			v-for="entry in bimiOffers"
			:key="`bimi-${entry.host}`"
			class="mt-3 rounded-lg border border-border-subtle bg-bg-surface p-3"
			data-testid="stream-subdomain-bimi"
		>
			<p class="text-xs font-medium text-text-primary">
				{{ t('components.domains.streamSubdomainPlanPanel.bimiOffer', { host: entry.host }) }}
			</p>
			<p class="mt-1 text-xs text-text-secondary">{{ entry.offer.vmcNote }}</p>
			<!-- The record itself, once a logo URL is configured. -->
			<DomainsDNSRecordPanel
				v-if="entry.offer.record"
				class="mt-2"
				:record="{
					type: entry.offer.record.type,
					host: entry.offer.record.host,
					hostIsFqdn: true,
					value: entry.offer.record.value,
				}"
				label="BIMI"
				:domain="ready.domain"
			/>
			<!-- A value we could not publish as given: say which one, and stop.
			     Still never a blocker — BIMI is an offer. -->
			<p
				v-else-if="entry.offer.rejectedInputs.length > 0"
				class="mt-2 text-xs text-text-tertiary"
				data-testid="stream-subdomain-bimi-rejected"
			>
				{{ rejectedInputCopy(entry.offer.rejectedInputs) }}
			</p>
			<p v-else class="mt-2 text-xs text-text-tertiary" data-testid="stream-subdomain-bimi-no-logo">
				{{ t('components.domains.streamSubdomainPlanPanel.bimiNoLogo') }}
			</p>
		</div>
		<div
			v-if="bimiOffers.length > 0"
			class="mt-3 space-y-4"
			data-testid="stream-subdomain-bimi-form"
		>
			<DeliveryEnvSetupSteps
				v-for="input in bimiInputs"
				:key="input.variable"
				:variables="[input.variable]"
				:connected="input.isInUse"
				:connected-label="t(serverSettingField(input.variable).label ?? input.variable)"
				:await-connection="false"
				:is-presence-unknown="input.isRejected"
				replaceable
				removable
				@refresh="refetch"
			/>
		</div>
	</section>
</template>
