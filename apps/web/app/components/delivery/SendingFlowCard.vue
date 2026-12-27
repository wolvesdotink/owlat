<script setup lang="ts">
/**
 * "How your email goes out": the picture, the same in sentences, and the choice of
 * a fallback provider that changes both. The delivery hub shows the picture alone
 * (`compact`), with a link to the page that has the choice.
 *
 * One picture stands for every message type while they all go the same way.
 */
import { api } from '@owlat/api';
import { flowGroups, flowSteps, waitNote } from '~/lib/sendingFlow';
import { useLocalized } from '~/composables/useLocalized';
import { PROVIDER_ROUTE_MESSAGE_TYPES } from '~/utils/providerRouteOptions';

defineProps<{ compact?: boolean }>();

const { t } = useI18n();
const localized = useLocalized();
const { formatNumber } = useFormat();

const {
	data: flow,
	error,
	refetch,
} = useOrganizationQuery(api.delivery.sendingFlow.getSendingFlow);

const streams = computed(() => (flow.value ? flowGroups(flow.value) : []));
const selected = ref<string>('campaign');
const stream = computed(
	() => streams.value.find(({ messageType }) => messageType === selected.value) ?? streams.value[0]
);
const tabs = computed(() =>
	streams.value.map(({ messageType }) => ({
		value: messageType,
		label: localized(
			PROVIDER_ROUTE_MESSAGE_TYPES.find((type) => type.value === messageType)?.label ?? messageType
		),
	}))
);
const steps = computed(() =>
	flow.value && stream.value ? flowSteps(flow.value, stream.value, formatNumber) : []
);
/** The compact card shows no sentences, except why the fallback does not take over. */
const held = computed(() =>
	flow.value && stream.value ? waitNote(flow.value, stream.value) : null
);
</script>

<template>
	<UiQueryBoundary v-if="error" :error="error" @retry="refetch" />
	<UiCard v-else data-testid="sending-flow-card">
		<div class="mb-5 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
			<div class="min-w-0 max-w-2xl">
				<h2 class="text-base font-medium text-text-primary">
					{{ t('components.delivery.sendingFlow.title') }}
				</h2>
				<p class="mt-1 text-text-secondary">
					{{ t('components.delivery.sendingFlow.lede') }}
				</p>
			</div>
			<NuxtLink
				v-if="compact"
				to="/dashboard/admin/delivery/provider-routing"
				class="link text-sm font-medium"
				>{{
					stream?.fallback
						? t('components.delivery.sendingFlow.change')
						: t('components.delivery.sendingFlow.choose')
				}}</NuxtLink
			>
			<UiSegmentedControl
				v-if="tabs.length > 1"
				v-model="selected"
				:options="tabs"
				size="sm"
				fit="content"
				:aria-label="t('components.delivery.sendingFlow.messageType')"
			/>
		</div>

		<UiSkeleton v-if="!flow || !stream" class="h-52 w-full rounded-lg" />
		<template v-else>
			<DeliverySendingFlow :flow="flow" :stream="stream" />

			<p
				v-if="compact && held"
				aria-hidden="true"
				class="mt-4 text-text-secondary"
				data-testid="flow-held"
			>
				{{ localized(held) }}
			</p>
			<div :class="compact ? 'sr-only' : 'mt-6'">
				<h3 class="text-sm font-medium text-text-primary">
					{{ t('components.delivery.sendingFlow.stepsTitle') }}
				</h3>
				<ol class="mt-2 list-decimal space-y-1 pl-5 text-text-secondary" data-testid="flow-steps">
					<li v-for="(step, index) in steps" :key="index">{{ localized(step) }}</li>
				</ol>
				<NuxtLink
					v-if="!compact"
					to="/dashboard/admin/delivery/outgoing"
					class="link mt-3 inline-block text-sm font-medium"
					>{{ t('components.delivery.sendingFlow.outgoingLink') }}</NuxtLink
				>
			</div>

			<LazyDeliveryFallbackProviderChoice
				v-if="!compact"
				class="mt-6 border-t border-border-subtle pt-6"
				:flow="flow"
				@refresh="refetch"
			/>
		</template>
	</UiCard>
</template>
