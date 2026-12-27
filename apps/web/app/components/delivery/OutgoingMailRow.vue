<script setup lang="ts">
/** One outgoing email: who gets it, where it is, and what keeps it when it waits. */
import type { FunctionReturnType } from 'convex/server';
// TYPE-ONLY: this needs the query's return shape, never the client.
import type { api } from '@owlat/api';
import { ChevronRightIcon } from '@coolicons/vue';
import { failureClassOfSend, failureLabelKey } from '~/lib/sendFailureReasons';
import { useSendStateCopy } from '~/composables/useSendStateCopy';

type Row = FunctionReturnType<typeof api.delivery.outgoing.listOutgoing>['page'][number];

const props = defineProps<{ row: Row }>();

const { t } = useI18n();
const { formatDateTime } = useFormat();
const copy = useSendStateCopy();
const K = 'dashboard.admin.delivery.outgoing';

const why = computed(() => {
	const { status, errorCode, bounceType, state } = props.row;
	return status === 'failed' || status === 'bounced'
		? t(failureLabelKey(failureClassOfSend({ status, errorCode, bounceType })))
		: copy.reason(state);
});
const nextTry = computed(() => {
	const at = props.row.state.waiting?.nextAttemptAt;
	return at ? t('shared.sendState.nextTry', { date: formatDateTime(at) }) : null;
});
/** What a queued email waits for names the provider already. */
const route = computed(() => (props.row.status === 'queued' ? null : copy.route(props.row.state)));
const details = computed(() =>
	[why.value, nextTry.value, route.value].filter((line) => line !== null)
);

const to = computed(() => {
	const { target, id } = props.row;
	switch (target?.kind) {
		case 'campaign':
			return `/dashboard/campaigns/${target.campaignId}/sends/${id}`;
		case 'transactional':
			return `/dashboard/send/transactional/${target.transactionalEmailId}/sends/${id}`;
		case 'automation':
			return `/dashboard/automations/${target.automationId}`;
		case 'inbox':
			return `/dashboard/inbox/${target.threadId}`;
		default:
			return null;
	}
});
</script>

<template>
	<li class="flex items-center gap-4 px-4 py-4 sm:px-6" data-testid="outgoing-row">
		<div class="min-w-0 flex-1">
			<div class="flex flex-wrap items-center gap-x-3 gap-y-1">
				<p class="min-w-0 truncate font-medium text-text-primary">{{ row.recipient }}</p>
				<DashboardSendStatusBadge :status="row.status" :stage="row.state.stage" />
			</div>
			<p class="truncate text-sm text-text-secondary">
				{{ row.subject || t(`${K}.noSubject`) }}
				<span class="text-text-tertiary">· {{ t(`${K}.kind.${row.kind}`) }}</span>
			</p>
			<p v-for="line in details" :key="line" class="mt-0.5 text-xs text-text-secondary">
				{{ line }}
			</p>
		</div>
		<p class="hidden shrink-0 text-xs text-text-tertiary sm:block">
			{{ formatDateTime(row.queuedAt) }}
		</p>
		<NuxtLink
			v-if="to"
			:to="to"
			class="shrink-0 rounded-lg p-2 text-text-tertiary transition-colors duration-(--motion-fast) hover:bg-bg-surface hover:text-text-primary"
			:aria-label="t(`${K}.open`, { recipient: row.recipient })"
		>
			<ChevronRightIcon class="size-4" aria-hidden="true" />
		</NuxtLink>
	</li>
</template>
