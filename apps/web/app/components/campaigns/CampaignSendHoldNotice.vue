<script setup lang="ts">
/**
 * Why a sending campaign is not sending: the workspace's sending is suspended
 * or disabled, a person paused the campaign, or it paused itself on its own
 * complaints or refused addresses. Or, afterwards, that the hold outlasted the delivery deadline, or
 * the campaign's topic or segment was lost, and the rest was never mailed.
 *
 * A campaign held by a suspension resumes by itself once sending is restored,
 * so the notice offers no action on the campaign; the account status lives on
 * the delivery hub, which is admin-only (`middleware/admin.ts`). A member gets
 * "ask an admin" instead of a link that would bounce them to Home. A paused
 * campaign goes on only when a person who may send campaigns resumes it here,
 * so the notice also says how many got the mail and how many wait for it.
 */
import type { FunctionReturnType } from 'convex/server';
// TYPE-ONLY: the notice needs the query's return shape, never the client.
import type { api } from '@owlat/api';
import { CircleWarningIcon } from '@coolicons/vue';
import { formatNumber, formatPercentage } from '~/utils/formatters';

type SendHold = NonNullable<FunctionReturnType<typeof api.campaigns.sendHold.getCampaignSendHold>>;
type PausedHold = Extract<SendHold, { kind: 'paused' }>;
type UnsentMail = FunctionReturnType<typeof api.campaigns.sendPause.getUnsentMail>;

const props = defineProps<{
	hold: SendHold | null | undefined;
	/** What of a paused campaign has left and what waits; absent while it loads. */
	unsentMail?: UnsentMail;
	isResuming?: boolean;
}>();

/** `resume` carries the start of the pause the notice shows. */
const emit = defineEmits<{ resume: [pausedAt: number] }>();

const { t } = useI18n();
const { isAdmin, canSendCampaigns } = usePermissions();

const prefix = 'components.campaigns.campaignSendHoldNotice';

const STOPPED_KEYS = {
	suspended: 'stopped',
	paused: 'stoppedPaused',
	audience: 'stoppedAudience',
} as const;

function pausedReason(hold: PausedHold): string | null {
	if (hold.reason === 'manual') return null;
	const numbers = {
		count: formatNumber(hold.count),
		sent: formatNumber(hold.sent),
		rate: formatPercentage(hold.count / hold.sent, 2),
	};
	return hold.reason === 'complaints'
		? t(`${prefix}.pausedComplaints`, numbers)
		: t(`${prefix}.pausedRefusals`, numbers);
}

/** "1,200 sent, 3,400 waiting": mail that is queued, plus people who have none yet. */
function pausedCounts(hold: PausedHold): string | null {
	const mail = props.unsentMail;
	if (!mail) return null;
	const waiting = mail.queued + (hold.unreached?.count ?? 0);
	const isFloor = mail.isQueuedFloor || hold.unreached?.isComplete !== true;
	const numbers = { sent: formatNumber(mail.sent), waiting: formatNumber(waiting) };
	const counts = !isFloor
		? t(`${prefix}.pausedCounts`, numbers)
		: waiting === 0
			? t(`${prefix}.pausedCounting`, numbers)
			: t(`${prefix}.pausedCountsAtLeast`, numbers);
	if (mail.atMailServer === 0) return counts;
	const atMailServer = t(
		mail.isAtMailServerFloor ? `${prefix}.pausedInTransitAtLeast` : `${prefix}.pausedInTransit`,
		{ count: formatNumber(mail.atMailServer) },
		mail.atMailServer
	);
	return `${counts} ${atMailServer}`;
}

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
		const date = formatDateTime(hold.pausedAt);
		return {
			title: t(hold.reason === 'manual' ? `${prefix}.titleManualPause` : `${prefix}.titlePaused`),
			body: pausedReason(hold),
			counts: pausedCounts(hold),
			next: t(`${prefix}.pausedNext`, { days: hold.holdDays }),
			since: hold.pausedByName
				? t(`${prefix}.pausedBy`, { name: hold.pausedByName, date })
				: t(`${prefix}.pausedSince`, { date }),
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

const pausedAt = computed(() => (props.hold?.kind === 'paused' ? props.hold.pausedAt : null));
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
			<p v-if="copy.body" class="text-text-secondary">{{ copy.body }}</p>
			<p
				v-if="copy.counts"
				class="text-text-primary tabular-nums"
				data-testid="campaign-pause-counts"
			>
				{{ copy.counts }}
			</p>
			<p v-if="copy.next" class="text-text-secondary">{{ copy.next }}</p>
			<p v-if="copy.since" class="text-text-tertiary">{{ copy.since }}</p>
			<template v-if="pausedAt !== null">
				<UiButton
					v-if="canSendCampaigns"
					size="sm"
					class="mt-2"
					:loading="isResuming"
					data-testid="campaign-resume"
					@click="emit('resume', pausedAt)"
				>
					{{ t('shared.campaignPause.resume') }}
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
