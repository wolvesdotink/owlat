<script setup lang="ts">
/**
 * What each delivery provider in use lets the account send, and how much of it
 * is used. The limits come from the provider's API where it has one for them;
 * an operator can enter them for any provider, and the lower value applies
 * (`delivery/relayPacing.ts`). Not shown without a relay: our own server paces
 * itself by its warm-up.
 */
import { api } from '@owlat/api';
import type { FunctionReturnType } from 'convex/server';
import { GaugeIcon } from '@coolicons/vue';

type Relay = FunctionReturnType<typeof api.delivery.relayLimitSettings.list>['relays'][number];
type LimitField = keyof Relay['entered'];

const FIELDS: LimitField[] = ['maxPerSecond', 'maxPer24Hours'];

const { t } = useI18n();
const { formatNumber, formatPercentage, formatRelativeTime } = useFormat();

const {
	data: settings,
	error,
	refetch,
} = useOrganizationQuery(api.delivery.relayLimitSettings.list);
const relays = computed(() => settings.value?.relays ?? []);

const { run: saveLimits, isLoading: saving } = useBackendOperation(
	api.delivery.relayLimitSettings.update,
	{ label: () => t('components.delivery.relayLimitsCard.saveOperation') }
);

const editing = ref<string | null>(null);
// An emptied number input reads as ''.
const form = reactive<Record<LimitField, number | ''>>({ maxPerSecond: '', maxPer24Hours: '' });

function startEditing(relay: Relay) {
	for (const field of FIELDS) form[field] = relay.entered[field] ?? '';
	editing.value = relay.providerType;
}

const problem = computed(() => {
	const bounds = settings.value?.bounds;
	const field = FIELDS.find((name) => {
		const value = form[name];
		if (!bounds || value === '') return false;
		return !Number.isInteger(value) || value < bounds[name].min || value > bounds[name].max;
	});
	if (!bounds || !field) return null;
	return t('components.delivery.relayLimitsCard.problem', {
		min: formatNumber(bounds[field].min),
		max: formatNumber(bounds[field].max),
	});
});

async function save(providerType: string) {
	if (problem.value) return;
	const result = await saveLimits({
		providerType,
		maxPerSecond: form.maxPerSecond === '' ? null : form.maxPerSecond,
		maxPer24Hours: form.maxPer24Hours === '' ? null : form.maxPer24Hours,
	});
	if (result.ok) editing.value = null;
}

function rateSummary(relay: Relay): string {
	return relay.maxPerSecond === null
		? t('components.delivery.relayLimitsCard.noLimit')
		: t('components.delivery.relayLimitsCard.rate', { count: formatNumber(relay.maxPerSecond) });
}

function quotaSummary(relay: Relay): string {
	const sent = formatNumber(relay.sentLast24Hours);
	return relay.maxPer24Hours === null
		? t('components.delivery.relayLimitsCard.noQuota', { sent })
		: t('components.delivery.relayLimitsCard.quota', {
				sent,
				max: formatNumber(relay.maxPer24Hours),
			});
}

/** An entered value below what the account reports: the numbers shown are not the account's. */
const isLowered = (relay: Relay) =>
	relay.readAt !== null &&
	FIELDS.some((field) => relay.entered[field] !== null && relay.entered[field] === relay[field]);

function sourceNote(relay: Relay): string {
	const provider = relay.label;
	if (!relay.isReadFromAccount) {
		return t('components.delivery.relayLimitsCard.source.manual', { provider });
	}
	if (relay.hasReadFailed) {
		return t('components.delivery.relayLimitsCard.source.failed', { provider });
	}
	return relay.readAt === null
		? t('components.delivery.relayLimitsCard.source.pending', { provider })
		: t('components.delivery.relayLimitsCard.source.read', {
				provider,
				time: formatRelativeTime(relay.readAt),
			});
}
</script>

<template>
	<UiQueryBoundary v-if="error" :error="error" @retry="refetch" />
	<UiCard
		v-else-if="settings && relays.length > 0"
		padding="none"
		overflow="hidden"
		data-testid="relay-limits-card"
	>
		<template #header>
			<div class="flex items-center gap-3">
				<UiIconBox :icon="GaugeIcon" size="sm" variant="surface" rounded="lg" />
				<div>
					<h2 class="text-base font-medium text-text-primary">
						{{ t('components.delivery.relayLimitsCard.title') }}
					</h2>
					<p class="text-sm text-text-secondary">
						{{
							t('components.delivery.relayLimitsCard.subtitle', {
								share: formatPercentage(settings.campaignShare, 0),
							})
						}}
					</p>
				</div>
			</div>
		</template>

		<div class="divide-y divide-border-subtle">
			<section
				v-for="relay in relays"
				:key="relay.providerType"
				class="p-6 space-y-4"
				:aria-label="relay.label"
				:data-testid="`relay-limits-${relay.providerType}`"
			>
				<div class="flex items-center justify-between gap-4">
					<h3 class="text-sm font-medium text-text-primary">{{ relay.label }}</h3>
					<UiButton
						v-if="editing !== relay.providerType"
						variant="secondary"
						size="sm"
						:aria-label="
							t('components.delivery.relayLimitsCard.changeFor', { provider: relay.label })
						"
						data-testid="relay-limits-edit"
						@click="startEditing(relay)"
					>
						{{ t('components.delivery.relayLimitsCard.change') }}
					</UiButton>
				</div>

				<dl class="grid gap-4 sm:grid-cols-2 text-sm">
					<div>
						<dt class="text-text-tertiary">
							{{ t('components.delivery.relayLimitsCard.maxPerSecond') }}
						</dt>
						<dd class="text-text-primary mt-0.5" data-testid="relay-limits-rate">
							{{ rateSummary(relay) }}
						</dd>
					</div>
					<div>
						<dt class="text-text-tertiary">
							{{ t('components.delivery.relayLimitsCard.maxPer24Hours') }}
						</dt>
						<dd class="text-text-primary mt-0.5" data-testid="relay-limits-quota">
							{{ quotaSummary(relay) }}
						</dd>
					</div>
				</dl>
				<p
					class="text-xs"
					:class="relay.hasReadFailed ? 'text-warning' : 'text-text-tertiary'"
					data-testid="relay-limits-source"
				>
					{{ sourceNote(relay) }}
					<template v-if="isLowered(relay)">
						{{ t('components.delivery.relayLimitsCard.source.lowered') }}
					</template>
				</p>

				<form
					v-if="editing === relay.providerType"
					class="space-y-4 border-t border-border-subtle pt-4"
					novalidate
					data-testid="relay-limits-form"
					@submit.prevent="save(relay.providerType)"
				>
					<div class="grid gap-4 sm:grid-cols-2">
						<label v-for="field in FIELDS" :key="field" class="block text-sm">
							<span class="block text-text-primary mb-1">
								{{ t(`components.delivery.relayLimitsCard.${field}`) }}
							</span>
							<input
								v-model.number="form[field]"
								type="number"
								step="1"
								:min="settings.bounds[field].min"
								:max="settings.bounds[field].max"
								class="input input-sm w-full"
								:placeholder="
									relay.isReadFromAccount ? '' : t('components.delivery.relayLimitsCard.noLimit')
								"
								:data-testid="`relay-limits-${field}`"
							/>
						</label>
					</div>
					<p class="text-xs text-text-tertiary">
						{{
							relay.isReadFromAccount
								? t('components.delivery.relayLimitsCard.formHintRead', { provider: relay.label })
								: t('components.delivery.relayLimitsCard.formHint')
						}}
					</p>
					<p v-if="problem" class="text-sm text-error" role="alert">{{ problem }}</p>
					<div class="flex justify-end gap-2">
						<UiButton variant="secondary" size="sm" type="button" @click="editing = null">
							{{ t('common.cancel') }}
						</UiButton>
						<UiButton
							size="sm"
							type="submit"
							:disabled="saving || !!problem"
							data-testid="relay-limits-save"
						>
							{{ t('common.save') }}
						</UiButton>
					</div>
				</form>
			</section>
		</div>
	</UiCard>
</template>
