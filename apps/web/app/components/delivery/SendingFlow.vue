<script setup lang="ts">
/**
 * The path of an email from left to right: our own server first, and below it what
 * takes over when that one has no room or cannot send. One message type at a time.
 *
 * Hidden from assistive technology: the sentences that always come with it
 * (`flowSteps`) say the same. Every state has a word, never only a colour.
 */
import { ClockIcon, CloudIcon, MailIcon, ServerIcon, UsersIcon } from '@coolicons/vue';
import {
	fallbackState,
	flowBranch,
	flowTrigger,
	ownServerMeter,
	ownServerState,
	relayOf,
	relayUsage,
	type FlowStream,
	type SendingFlow,
} from '~/lib/sendingFlow';
import { useLocalized } from '~/composables/useLocalized';
import { meterFillStyle } from '@owlat/ui/utils/meterFill';

const props = defineProps<{ flow: SendingFlow; stream: FlowStream }>();

const { t } = useI18n();
const localized = useLocalized();
const { formatNumber } = useFormat();

const usesOwnServer = computed(() => props.stream.path === 'own' || props.stream.path === 'split');
const meter = computed(() => ownServerMeter(props.flow, formatNumber));
const isOwnClosed = computed(() => props.flow.ownServer.state === 'blocked');
const providers = computed(() => props.stream.providers.join(', '));
const ownNote = computed(() => {
	if (props.stream.path === 'split') {
		return t('components.delivery.sendingFlow.own.shares', { providers: providers.value });
	}
	if (meter.value) return null;
	const count = props.flow.ownServer.sentToday;
	return t('components.delivery.sendingFlow.own.sent', { count: formatNumber(count) }, count);
});

const branch = computed(() => (usesOwnServer.value ? flowBranch(props.flow, props.stream) : null));
const isBranchOpen = computed(() => branch.value === 'overflow' || branch.value === 'outages');
const branchLine = computed(() =>
	isBranchOpen.value ? 'border-solid border-success/60' : 'border-dashed border-warning/60'
);
const relay = computed(() =>
	props.stream.fallback ? relayOf(props.flow, props.stream.fallback) : undefined
);
</script>

<template>
	<div
		aria-hidden="true"
		data-testid="sending-flow"
		class="grid grid-cols-1 md:grid-cols-[auto_2.5rem_minmax(0,1fr)_2.5rem_auto]"
	>
		<DeliverySendingFlowNode
			:icon="MailIcon"
			:title="t('components.delivery.sendingFlow.source')"
			is-end
			class="md:row-start-1"
		/>
		<DeliverySendingFlowArrow
			class="md:row-start-1"
			:state="stream.path === 'none' ? 'idle' : 'active'"
		/>

		<DeliverySendingFlowNode
			v-if="usesOwnServer"
			class="md:row-start-1"
			data-testid="flow-own-server"
			:icon="ServerIcon"
			:title="t('components.delivery.sendingFlow.own.name')"
			:note="ownNote"
			:tone="isOwnClosed ? 'error' : 'success'"
			:state="ownServerState(flow)"
		>
			<div v-if="meter" class="space-y-1.5">
				<div class="h-2 overflow-hidden rounded-full bg-bg-surface">
					<div
						class="ui-meter-fill h-full rounded-full transition-transform duration-(--motion-slow)"
						:class="meter.percent >= 100 ? 'bg-warning' : 'bg-success'"
						:style="meterFillStyle(meter.percent)"
					/>
				</div>
				<div class="flex flex-wrap justify-between gap-x-4 gap-y-0.5 text-xs">
					<span class="font-medium tabular-nums text-text-primary">{{
						localized(meter.label)
					}}</span>
					<span class="text-text-secondary">{{ localized(meter.note) }}</span>
				</div>
			</div>
		</DeliverySendingFlowNode>
		<!-- Another provider first, or nobody -->
		<DeliverySendingFlowNode
			v-else
			class="md:row-start-1"
			data-testid="flow-provider"
			:icon="CloudIcon"
			:title="providers || t('components.delivery.sendingFlow.nobody')"
			:note="stream.path === 'relay' ? t('components.delivery.sendingFlow.relayFirst') : null"
			:tone="stream.path === 'none' ? 'error' : 'neutral'"
		/>
		<!-- On a phone the way goes on below, past the fallback. -->
		<DeliverySendingFlowArrow
			class="md:row-start-1"
			:class="branch ? 'max-md:hidden' : ''"
			:state="stream.path === 'none' || isOwnClosed ? 'idle' : 'active'"
		/>

		<template v-if="branch">
			<div class="flex flex-col items-center md:col-start-3 md:row-start-2">
				<span class="h-4 border-l-2" :class="branchLine" />
				<span
					class="rounded-full border px-3 py-1 text-center text-xs text-text-secondary"
					:class="branchLine"
					>{{ localized(flowTrigger(flow, stream)) }}</span
				>
				<span class="h-4 border-l-2" :class="branchLine" />
			</div>
			<DeliverySendingFlowNode
				v-if="stream.fallback"
				class="md:col-start-3 md:row-start-3"
				data-testid="flow-fallback"
				:icon="CloudIcon"
				:title="stream.fallback.label"
				:note="relay ? localized(relayUsage(relay, formatNumber)) : null"
				:tone="isBranchOpen ? 'success' : 'warning'"
				:state="fallbackState(flow, stream.fallback)"
				:is-waiting="!isBranchOpen"
			/>
			<DeliverySendingFlowNode
				v-else
				class="md:col-start-3 md:row-start-3"
				data-testid="flow-queue"
				:icon="ClockIcon"
				:title="t('components.delivery.sendingFlow.queue.name')"
				:note="t('components.delivery.sendingFlow.queue.detail')"
				tone="warning"
				is-waiting
			/>
			<DeliverySendingFlowArrow
				class="md:col-start-4 md:row-start-3"
				:state="isBranchOpen ? 'active' : 'waiting'"
			/>
		</template>

		<!-- Both ways end here. -->
		<DeliverySendingFlowNode
			:icon="UsersIcon"
			:title="t('components.delivery.sendingFlow.target')"
			is-end
			class="md:col-start-5 md:row-start-1"
			:class="branch ? 'md:row-span-3' : ''"
		/>
	</div>
</template>
