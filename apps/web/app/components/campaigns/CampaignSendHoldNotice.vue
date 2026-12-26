<script setup lang="ts">
/**
 * Why a sending campaign is not sending: the workspace's sending is suspended
 * or disabled, or the campaign paused itself on its own complaints or refused
 * addresses. Or, afterwards, that the hold outlasted the delivery deadline, or
 * the campaign's topic or segment was lost, and the rest was never mailed.
 *
 * A campaign held by a suspension resumes by itself once sending is restored,
 * so the notice offers no action on the campaign; the account status lives on
 * the delivery hub, which is admin-only (`middleware/admin.ts`). A member gets
 * "ask an admin" instead of a link that would bounce them to Home. A paused
 * campaign goes on only when a person who may send campaigns resumes it here.
 */
import type { FunctionReturnType } from 'convex/server';
// TYPE-ONLY: the notice needs the query's return shape, never the client.
import type { api } from '@owlat/api';
import { CircleWarningIcon } from '@coolicons/vue';
import { formatNumber, formatPercentage } from '~/utils/formatters';

type SendHold = NonNullable<FunctionReturnType<typeof api.campaigns.sendHold.getCampaignSendHold>>;

const props = defineProps<{
	hold: SendHold | null | undefined;
	isResuming?: boolean;
}>();

const emit = defineEmits<{ resume: [] }>();

const { t } = useI18n();
const { isAdmin, canSendCampaigns } = usePermissions();

const prefix = 'components.campaigns.campaignSendHoldNotice';

const STOPPED_KEYS = {
	suspended: 'stopped',
	paused: 'stoppedPaused',
	audience: 'stoppedAudience',
} as const;

const copy = computed(() => {
	const hold = props.hold;
	if (!hold) return null;
	if (hold.kind === 'stopped') {
		return {
			title: t(`${prefix}.titleStopped`),
			body: t(`${prefix}.${STOPPED_KEYS[hold.cause]}`, {
				date: formatDateTime(hold.at),
				days: hold.holdDays,
			}),
			since: null,
		};
	}
	if (hold.kind === 'paused') {
		const numbers = {
			count: formatNumber(hold.count),
			sent: formatNumber(hold.sent),
			rate: formatPercentage(hold.count / hold.sent, 2),
		};
		return {
			title: t(`${prefix}.titlePaused`),
			body:
				hold.reason === 'complaints'
					? t(`${prefix}.pausedComplaints`, numbers)
					: t(`${prefix}.pausedRefusals`, numbers),
			next: t(`${prefix}.pausedNext`, { days: hold.holdDays }),
			since: t(`${prefix}.pausedSince`, { date: formatDateTime(hold.pausedAt) }),
		};
	}
	return {
		title: t(`${prefix}.title`),
		body: t(hold.status === 'banned' ? `${prefix}.heldBanned` : `${prefix}.heldSuspended`, {
			days: hold.holdDays,
		}),
		since:
			hold.since === undefined
				? null
				: t(`${prefix}.heldSince`, { date: formatDateTime(hold.since) }),
	};
});

const isPaused = computed(() => props.hold?.kind === 'paused');
/** Whether the workspace's account status is the cause, which the delivery hub shows. */
const isSuspension = computed(
	() =>
		props.hold?.kind === 'held' ||
		(props.hold?.kind === 'stopped' && props.hold.cause === 'suspended')
);
</script>

<template>
	<div
		v-if="copy"
		role="status"
		class="mb-8 flex items-start gap-3 rounded-lg border border-warning/30 bg-warning/10 p-4 text-sm"
		data-testid="campaign-send-hold-notice"
	>
		<CircleWarningIcon class="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
		<div class="min-w-0 space-y-1">
			<p class="font-medium text-text-primary">{{ copy.title }}</p>
			<p class="text-text-secondary">{{ copy.body }}</p>
			<p v-if="copy.next" class="text-text-secondary">{{ copy.next }}</p>
			<p v-if="copy.since" class="text-text-tertiary">{{ copy.since }}</p>
			<template v-if="isPaused">
				<UiButton
					v-if="canSendCampaigns"
					size="sm"
					class="mt-2"
					:loading="isResuming"
					data-testid="campaign-resume"
					@click="emit('resume')"
				>
					{{ t(`${prefix}.resume`) }}
				</UiButton>
				<p v-else class="text-text-secondary">{{ t(`${prefix}.askSender`) }}</p>
			</template>
			<NuxtLink
				v-else-if="isSuspension && isAdmin"
				to="/dashboard/admin/delivery"
				class="link font-medium"
				data-testid="campaign-send-hold-fix"
			>
				{{ t('shared.campaignRefusal.fix.deliveryHub') }}
			</NuxtLink>
			<p v-else-if="isSuspension" class="text-text-secondary">
				{{ t('shared.campaignRefusal.askAdmin') }}
			</p>
		</div>
	</div>
</template>
