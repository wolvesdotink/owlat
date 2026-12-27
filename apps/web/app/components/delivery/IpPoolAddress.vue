<script setup lang="ts">
/** One sending address: what it sends, how warm it is, and what holds it back. */
import type { FunctionReturnType } from 'convex/server';
import type { api } from '@owlat/api';
import { isLoopbackIp } from '@owlat/shared/ipAddress';
import { OUTBOUND_IP_POOLS, type OutboundIpPool } from '@owlat/shared/outboundIpPools';
import { getWarmingCapForDay } from '@owlat/shared/warming';
import { meterFillStyle } from '@owlat/ui/utils/meterFill';
import type { PoolRow } from '~/utils/ipPools';
import { healthDotClass } from '~/utils/healthTone';
import { outboundIpPresentation } from '~/utils/outboundIpStatus';
import { useLocalized } from '~/composables/useLocalized';
import OutboundIpVerdict from './OutboundIpVerdict.vue';
import WarmupCurve from './WarmupCurve.vue';
import { CircleInfoIcon, TrashIcon, UndoIcon } from '@coolicons/vue';

type Warming = NonNullable<
	NonNullable<
		FunctionReturnType<typeof api.analytics.reputationQueries.getSendingOverview>
	>['warming']
>;

const props = defineProps<{
	row: PoolRow;
	/** What the mail server reports; absent until it runs with the address. */
	state?: Warming['ips'][number];
	canEdit: boolean;
}>();
const emit = defineEmits<{
	'update:pools': [pools: OutboundIpPool[]];
	remove: [];
	undo: [];
}>();

const { t } = useI18n();
const localized = useLocalized();
const { formatNumber } = useFormat();

const isRemoved = computed(() => props.row.change === 'removed');
const isPlaceholder = computed(() => isLoopbackIp(props.row.ip));
const presentation = computed(() => (props.state ? outboundIpPresentation(props.state) : null));
const hostname = computed(() => props.state?.fcrdns?.ptrNames[0]);
const isWarm = computed(() => props.state?.phase === 'graduated');
const usage = computed(() =>
	props.state && !isWarm.value ? (props.state.sentToday / props.state.dailyCap) * 100 : null
);

function toggle(pool: OutboundIpPool, isOn: boolean) {
	emit(
		'update:pools',
		OUTBOUND_IP_POOLS.filter((entry) => (entry === pool ? isOn : props.row.pools.includes(entry)))
	);
}
/**
 * Switching off the last kind of mail marks an address for removal, which Undo
 * takes back. An address that was never applied would just vanish instead.
 */
const isLocked = (pool: OutboundIpPool) =>
	props.row.change === 'added' && props.row.pools.length === 1 && props.row.pools[0] === pool;
</script>

<template>
	<UiCard padding="none" overflow="hidden" :data-testid="`ip-pool-${row.ip}`">
		<div class="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 py-4">
			<span
				class="h-2.5 w-2.5 shrink-0 rounded-full"
				:class="healthDotClass[isRemoved ? 'neutral' : (presentation?.tone ?? 'neutral')]"
				aria-hidden="true"
			/>
			<h3
				class="min-w-0 break-all font-mono text-base text-text-primary"
				:class="isRemoved ? 'text-text-tertiary line-through' : ''"
			>
				{{ row.ip }}
			</h3>
			<span
				v-if="hostname && !isRemoved && !isPlaceholder"
				class="min-w-0 break-all text-sm text-text-secondary"
				>{{ hostname }}</span
			>
			<UiBadge
				v-if="presentation && !isRemoved && !isPlaceholder"
				:variant="presentation.tone"
				pill
				size="md"
				>{{ localized(presentation.label) }}</UiBadge
			>
			<UiBadge v-if="row.change !== 'none'" variant="neutral" pill size="md">{{
				t(`components.delivery.ipPools.change.${row.change}`)
			}}</UiBadge>
			<div v-if="canEdit" class="ml-auto flex items-center gap-1">
				<UiButton
					v-if="row.change !== 'none'"
					variant="ghost"
					size="sm"
					:aria-label="t('components.delivery.ipPools.undoFor', { ip: row.ip })"
					@click="emit('undo')"
				>
					<UndoIcon class="h-4 w-4" />
					{{ t('common.undo') }}
				</UiButton>
				<UiButton
					v-if="!isRemoved && row.change !== 'added'"
					variant="danger-ghost"
					size="sm"
					:aria-label="t('components.delivery.ipPools.removeFor', { ip: row.ip })"
					data-testid="ip-pool-remove"
					@click="emit('remove')"
				>
					<TrashIcon class="h-4 w-4" />
					{{ t('common.remove') }}
				</UiButton>
			</div>
		</div>

		<p v-if="isRemoved" class="border-t border-border-subtle px-5 py-4 text-sm text-text-secondary">
			{{ t('components.delivery.ipPools.removedNote') }}
		</p>
		<template v-else>
			<div
				class="grid grid-cols-1 gap-x-8 gap-y-6 border-t border-border-subtle px-5 py-5 sm:grid-cols-3"
			>
				<fieldset class="min-w-0">
					<legend class="mb-3 text-xs text-text-tertiary">
						{{ t('components.delivery.ipPools.sends') }}
					</legend>
					<div class="space-y-3">
						<div
							v-for="pool in OUTBOUND_IP_POOLS"
							:key="pool"
							class="flex items-center justify-between gap-3"
						>
							<span class="text-sm text-text-primary">{{
								t(`components.delivery.ipPools.stream.${pool}.name`)
							}}</span>
							<UiSwitch
								:model-value="row.pools.includes(pool)"
								:disabled="!canEdit || isLocked(pool)"
								:label="
									t('components.delivery.ipPools.switchLabel', {
										ip: row.ip,
										stream: t(`components.delivery.ipPools.stream.${pool}.name`),
									})
								"
								:data-testid="`ip-pool-switch-${pool}`"
								@update:model-value="toggle(pool, $event)"
							/>
						</div>
					</div>
				</fieldset>

				<div class="min-w-0">
					<p class="mb-3 text-xs text-text-tertiary">
						{{ t('components.delivery.ipPools.today') }}
					</p>
					<template v-if="state">
						<p class="text-2xl font-medium tabular-nums tracking-[-0.02em] text-text-primary">
							{{ formatNumber(state.sentToday) }}
						</p>
						<div
							v-if="usage !== null"
							class="mt-2 h-1.5 overflow-hidden rounded-full bg-bg-surface"
							aria-hidden="true"
						>
							<div
								class="ui-meter-fill h-full rounded-full transition-transform duration-(--motion-slow)"
								:class="usage >= 100 ? 'bg-warning' : 'bg-success'"
								:style="meterFillStyle(usage)"
							/>
						</div>
						<p class="mt-1.5 text-xs tabular-nums text-text-secondary">
							{{
								usage === null
									? t('components.delivery.ipPools.noLimit')
									: t('components.delivery.ipPools.ofLimit', { cap: formatNumber(state.dailyCap) })
							}}
						</p>
					</template>
					<p v-else class="text-sm text-text-secondary">
						{{ t('components.delivery.ipPools.notSending') }}
					</p>
				</div>

				<div class="min-w-0">
					<p class="mb-3 text-xs text-text-tertiary">
						{{ t('components.delivery.ipPools.warmup.title') }}
					</p>
					<WarmupCurve
						:day="state?.currentDay ?? 1"
						:daily-cap="state?.dailyCap ?? getWarmingCapForDay(1)"
						:is-warm="isWarm"
						:is-planned="!state"
					/>
				</div>
			</div>

			<div
				v-if="isPlaceholder"
				class="flex items-start gap-2 border-t border-border-subtle px-5 py-4 text-sm text-text-secondary"
			>
				<CircleInfoIcon class="mt-0.5 h-4 w-4 shrink-0 text-info" />
				<p>{{ t('components.delivery.ipPools.placeholder') }}</p>
			</div>
			<div
				v-else-if="state && presentation?.tone !== 'success'"
				class="border-t border-border-subtle px-5 py-4"
			>
				<OutboundIpVerdict :ip="state" />
			</div>
		</template>
	</UiCard>
</template>
