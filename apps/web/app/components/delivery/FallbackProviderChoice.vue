<script setup lang="ts">
/**
 * Who sends when our own server cannot: nobody, or one of the connected providers.
 * One choice for every message type; a route that is set up differently on purpose
 * keeps its own, and is named here.
 */
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import { isOwnSendProviderKind } from '@owlat/shared';
import { fallbackDomains, type FlowStream, type SendingFlow } from '~/lib/sendingFlow';
import { useLocalized } from '~/composables/useLocalized';
import { COMPOSED_SEND_PROVIDER_CATALOG_ENTRIES } from '~/utils/composedSendProviderCatalog';
import { PROVIDER_ROUTE_MESSAGE_TYPES } from '~/utils/providerRouteOptions';
import DeliveryEnvSetupSteps from '~/lib/envSetupStepsAsync';
import { CircleCheckIcon, CircleWarningIcon } from '@coolicons/vue';

const props = defineProps<{ flow: SendingFlow }>();
const emit = defineEmits<{ refresh: [] }>();

const { t } = useI18n();
const localized = useLocalized();
const { showToast } = useToast();
const groupName = useId();
const NONE = 'none';

const { run: setFallback } = useBackendOperation(
	api.delivery.fallbackProvider.setFallbackProvider,
	{ label: () => t('components.delivery.fallbackProvider.saveOperation') }
);
const { run: confirmDomain } = useBackendOperation(
	api.domains.relayConfirmation.confirmRelayDomain,
	{ label: () => t('components.delivery.fallbackProvider.domains.operation') }
);

/** What is in force; null while the message types use different ones. */
const current = computed(() => {
	const kinds = new Set(
		props.flow.streams.flatMap((stream) => (stream.fallback ? [stream.fallback.kind] : []))
	);
	if (kinds.size === 0) return NONE;
	return kinds.size === 1 ? [...kinds][0]! : null;
});
const pending = ref<string | null>(null);
const selected = computed(() => pending.value ?? current.value);

const options = computed(() => {
	const candidates = props.flow.candidates.map(({ kind, label }) => ({
		value: kind,
		label,
		hint: t('components.delivery.fallbackProvider.provider.hint'),
	}));
	// A provider whose credentials went missing stays visible while it is chosen.
	const lost = props.flow.relays
		.filter((relay) => !relay.isConnected)
		.map(({ kind, label }) => ({
			value: kind,
			label,
			hint: t('components.delivery.fallbackProvider.provider.lost'),
		}));
	return [
		{
			value: NONE,
			label: t('components.delivery.fallbackProvider.none.label'),
			hint: t('components.delivery.fallbackProvider.none.hint'),
		},
		...candidates,
		...lost,
	];
});

async function choose(value: string) {
	if (pending.value !== null) return;
	pending.value = value;
	const result = await setFallback({ providerType: value === NONE ? null : value });
	pending.value = null;
	if (result.ok) showToast(t('components.delivery.fallbackProvider.saved'));
}

const typeLabel = (stream: FlowStream) =>
	localized(
		PROVIDER_ROUTE_MESSAGE_TYPES.find((type) => type.value === stream.messageType)?.label ?? ''
	);
/** The message types the choice did not reach. */
const exceptions = computed(() => {
	if (current.value === NONE) return [];
	return props.flow.streams
		.filter((stream) => stream.fallback === null)
		.map((stream) => ({
			messageType: stream.messageType,
			line: t(`components.delivery.fallbackProvider.exception.${stream.path}`, {
				type: typeLabel(stream),
				providers: stream.providers.join(', '),
			}),
			isFitting: stream.path === 'own',
		}));
});

const domainsBusy = ref<string | null>(null);
async function setConfirmed(domainId: Id<'domains'>, providerType: string, isConfirmed: boolean) {
	domainsBusy.value = domainId;
	await confirmDomain({ domainId, providerType, isConfirmed });
	domainsBusy.value = null;
}
const listDomains = (relay: SendingFlow['relays'][number]) =>
	fallbackDomains(relay)
		.open.map(({ domain }) => domain)
		.join(', ');

// ── Connecting another provider ─────────────────────────────────────
const isConnecting = ref(false);
const connectKind = ref('');
/** Connected ones too: this is also where their credentials are replaced. */
const connectable = COMPOSED_SEND_PROVIDER_CATALOG_ENTRIES.filter(
	({ kind }) => !isOwnSendProviderKind(kind)
);
const isKindConnected = (kind: string) =>
	props.flow.candidates.some((candidate) => candidate.kind === kind);
const connectVariables = computed(
	() => connectable.find(({ kind }) => kind === connectKind.value)?.requiredEnvVars ?? []
);
</script>

<template>
	<section :aria-label="t('components.delivery.fallbackProvider.title')" class="space-y-5">
		<fieldset :disabled="pending !== null">
			<legend class="text-sm font-medium text-text-primary">
				{{ t('components.delivery.fallbackProvider.title') }}
			</legend>
			<p class="mt-1 text-text-secondary">{{ t('components.delivery.fallbackProvider.lede') }}</p>
			<div class="mt-3 grid gap-2 sm:grid-cols-2">
				<label
					v-for="option in options"
					:key="option.value"
					class="flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors duration-(--motion-fast)"
					:class="
						selected === option.value
							? 'border-brand bg-brand/5'
							: 'border-border-subtle hover:bg-bg-surface-hover'
					"
				>
					<input
						type="radio"
						class="mt-0.5"
						:name="groupName"
						:value="option.value"
						:checked="selected === option.value"
						:data-testid="`fallback-option-${option.value}`"
						@change="choose(option.value)"
					/>
					<span class="min-w-0">
						<span class="block text-sm font-medium text-text-primary">{{ option.label }}</span>
						<span class="mt-0.5 block text-xs text-text-secondary">{{ option.hint }}</span>
					</span>
				</label>
			</div>
		</fieldset>

		<ul
			v-if="exceptions.length"
			class="space-y-1 text-text-secondary"
			data-testid="fallback-exceptions"
		>
			<li v-for="entry in exceptions" :key="entry.messageType" class="flex items-start gap-2">
				<CircleWarningIcon class="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
				{{ entry.line }}
			</li>
		</ul>
		<UiButton
			v-if="current && exceptions.some((entry) => entry.isFitting)"
			variant="secondary"
			size="sm"
			:loading="pending !== null"
			data-testid="fallback-extend"
			@click="choose(current)"
			>{{ t('components.delivery.fallbackProvider.extend') }}</UiButton
		>

		<template v-for="relay in flow.relays" :key="relay.kind">
			<div v-if="relay.isConfirmable && relay.domains.length" data-testid="fallback-domains">
				<h3 class="text-sm font-medium text-text-primary">
					{{ t('components.delivery.fallbackProvider.domains.title', { provider: relay.label }) }}
				</h3>
				<p class="mt-1 text-text-secondary">
					{{ t('components.delivery.fallbackProvider.domains.hint', { provider: relay.label }) }}
				</p>
				<ul class="mt-3 divide-y divide-border-subtle rounded-lg border border-border-subtle">
					<li
						v-for="domain in relay.domains"
						:key="domain.domainId"
						class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2"
					>
						<span class="flex min-w-0 items-center gap-2">
							<component
								:is="domain.isReady ? CircleCheckIcon : CircleWarningIcon"
								class="size-4 shrink-0"
								:class="domain.isReady ? 'text-success' : 'text-warning'"
								aria-hidden="true"
							/>
							<span class="truncate text-sm font-medium text-text-primary">{{
								domain.domain
							}}</span>
							<span class="shrink-0 text-xs text-text-secondary">{{
								domain.isReady
									? t('components.delivery.fallbackProvider.domains.confirmed')
									: t('components.delivery.fallbackProvider.domains.open')
							}}</span>
						</span>
						<UiButton
							:variant="domain.isReady ? 'ghost' : 'secondary'"
							size="sm"
							:loading="domainsBusy === domain.domainId"
							:aria-label="
								t(
									domain.isReady
										? 'components.delivery.fallbackProvider.domains.undoFor'
										: 'components.delivery.fallbackProvider.domains.confirmFor',
									{ domain: domain.domain, provider: relay.label }
								)
							"
							@click="setConfirmed(domain.domainId, relay.kind, !domain.isReady)"
						>
							{{
								domain.isReady
									? t('components.delivery.fallbackProvider.domains.undo')
									: t('components.delivery.fallbackProvider.domains.confirm')
							}}
						</UiButton>
					</li>
				</ul>
			</div>
			<p
				v-else-if="relay.isConnected && fallbackDomains(relay).open.length"
				class="flex items-start gap-2 text-text-secondary"
				data-testid="fallback-domains-unproven"
			>
				<CircleWarningIcon class="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
				{{
					t('components.delivery.fallbackProvider.domains.unproven', {
						provider: relay.label,
						domains: listDomains(relay),
					})
				}}
			</p>
			<p
				v-if="relay.isConnected && relay.maxPer24Hours === null"
				class="flex items-start gap-2 text-text-secondary"
				data-testid="fallback-limit-unknown"
			>
				<CircleWarningIcon class="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
				<span>
					{{ t('components.delivery.fallbackProvider.limitUnknown', { provider: relay.label }) }}
					<NuxtLink to="/dashboard/admin/delivery/transport" class="link font-medium">{{
						t('components.delivery.fallbackProvider.enterLimit')
					}}</NuxtLink>
				</span>
			</p>
		</template>

		<UiDisclosure
			v-if="connectable.length"
			v-model="isConnecting"
			:label="t('components.delivery.fallbackProvider.connect.label')"
		>
			<div class="space-y-4">
				<div class="max-w-sm">
					<label :for="`${groupName}-connect`" class="label">{{
						t('components.delivery.fallbackProvider.connect.provider')
					}}</label>
					<select :id="`${groupName}-connect`" v-model="connectKind" class="input">
						<option value="" disabled>
							{{ t('components.delivery.fallbackProvider.connect.placeholder') }}
						</option>
						<option v-for="entry in connectable" :key="entry.kind" :value="entry.kind">
							{{
								isKindConnected(entry.kind)
									? t('components.delivery.fallbackProvider.connect.connectedOption', {
											provider: entry.label,
										})
									: entry.label
							}}
						</option>
					</select>
				</div>
				<DeliveryEnvSetupSteps
					v-if="connectKind"
					:key="connectKind"
					:kind="connectKind"
					:variables="connectVariables"
					:connected="isKindConnected(connectKind)"
					replaceable
					@refresh="emit('refresh')"
				/>
			</div>
		</UiDisclosure>
	</section>
</template>
