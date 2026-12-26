<script setup lang="ts">
/**
 * Why a sending campaign is not sending: the workspace's sending is suspended
 * or disabled, a person paused the campaign, or it paused itself on its own
 * complaints or refused addresses. Or, afterwards, that the hold outlasted the delivery deadline, or
 * the campaign's topic or segment was lost, and the rest was never mailed. Or
 * nobody holds it, but its mail waits, for a relay or for Owlat's own server that
 * is still warming up, and goes out by itself.
 *
 * A campaign held by a suspension resumes by itself once sending is restored,
 * so the notice offers no action on the campaign; the account status lives on
 * the delivery hub, which is admin-only (`middleware/admin.ts`). A member gets
 * "ask an admin" instead of a link that would bounce them to Home. A paused
 * campaign goes on only when a person who may send campaigns resumes it here,
 * so the notice also says how many got the mail and how many wait for it. The
 * same person can cancel the rest here, and then it says for good how many did
 * not get the mail.
 */
import type { FunctionReturnType } from 'convex/server';
// TYPE-ONLY: the notice needs the query's return shape, never the client.
import type { api } from '@owlat/api';
import { CircleCloseIcon, CircleWarningIcon, ClockIcon } from '@coolicons/vue';
import type { WaitingPeople } from '~/composables/useCampaignCancel';
import { formatNumber, formatPercentage } from '~/utils/formatters';
import { useRelayWaitCopy } from '~/composables/useRelayWaitCopy';

type SendHold = NonNullable<FunctionReturnType<typeof api.campaigns.sendHold.getCampaignSendHold>>;
type PausedHold = Extract<SendHold, { kind: 'paused' }>;
type CancelledHold = Extract<SendHold, { kind: 'cancelled' }>;
type UnsentMail = FunctionReturnType<typeof api.campaigns.sendPause.getUnsentMail>;

const props = defineProps<{
	hold: SendHold | null | undefined;
	/** What of a paused campaign has left and what waits; absent while it loads. */
	unsentMail?: UnsentMail;
	isResuming?: boolean;
	isCancelling?: boolean;
}>();

/** `resume` carries the start of the pause the notice shows. */
const emit = defineEmits<{ resume: [pausedAt: number]; cancelRest: [waiting: WaitingPeople] }>();

const { t } = useI18n();
const { isAdmin, canSendCampaigns } = usePermissions();
const relayWait = useRelayWaitCopy();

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

/** Mail that is queued, plus people who have none yet; `null` until it is known. */
const waiting = computed<WaitingPeople | null>(() => {
	const { hold, unsentMail: mail } = props;
	if (hold?.kind !== 'paused' || !mail) return null;
	return {
		count: mail.queued + (hold.unreached?.count ?? 0),
		isFloor: mail.isQueuedFloor || hold.unreached?.isComplete !== true,
	};
});

/** "1,200 sent, 3,400 waiting." */
function pausedCounts(): string | null {
	const mail = props.unsentMail;
	if (!mail || !waiting.value) return null;
	const { count, isFloor } = waiting.value;
	const numbers = { sent: formatNumber(mail.sent), waiting: formatNumber(count) };
	const floorKey = count === 0 ? 'pausedCounting' : 'pausedCountsAtLeast';
	const counts = t(`${prefix}.${isFloor ? floorKey : 'pausedCounts'}`, numbers);
	return withMailInTransit(counts, mail, 'pausedInTransit');
}

function cancelledCounts(hold: CancelledHold): string {
	const { sent = 0, audienceSize, notSent } = hold;
	const { count, isComplete } = notSent;
	const numbers = { sent: formatNumber(sent), count: formatNumber(count) };
	let counts: string;
	if (!isComplete) {
		counts = t(
			`${prefix}.${count === 0 ? 'cancelledCounting' : 'cancelledCountsAtLeast'}`,
			numbers
		);
	} else if (audienceSize === undefined) {
		counts = t(`${prefix}.cancelledCountsOnly`, numbers, count);
	} else {
		const total = formatNumber(audienceSize);
		counts = t(`${prefix}.cancelledCounts`, { ...numbers, total }, count);
	}
	return withMailInTransit(counts, hold, 'cancelledInTransit');
}

function withMailInTransit(
	counts: string,
	{
		atMailServer = 0,
		isAtMailServerFloor,
	}: { atMailServer?: number; isAtMailServerFloor?: boolean },
	key: 'pausedInTransit' | 'cancelledInTransit'
): string {
	if (atMailServer === 0) return counts;
	const inTransit = t(
		`${prefix}.${isAtMailServerFloor ? `${key}AtLeast` : key}`,
		{ count: formatNumber(atMailServer) },
		atMailServer
	);
	return `${counts} ${inTransit}`;
}

const copy = computed(() => {
	const hold = props.hold;
	if (!hold) return null;
	if (hold.kind === 'cancelled') {
		const date = formatDateTime(hold.cancelledAt);
		return {
			title: t(`${prefix}.titleCancelled`),
			body: null,
			counts: cancelledCounts(hold),
			since: hold.cancelledByName
				? t(`${prefix}.cancelledBy`, { name: hold.cancelledByName, date })
				: t(`${prefix}.cancelledOn`, { date }),
		};
	}
	if (hold.kind === 'waiting') {
		if (!relayWait.isInForce(hold)) return null;
		return {
			title: relayWait.title(hold),
			body: relayWait.body(hold),
			since: relayWait.since(hold.since, 'any'),
		};
	}
	if (hold.kind === 'warming') {
		return {
			title: t(`${prefix}.warming.${hold.reason}.title`),
			body: t(`${prefix}.warming.${hold.reason}.body`),
			since: null,
		};
	}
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
			counts: pausedCounts(),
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

const isCancelled = computed(() => props.hold?.kind === 'cancelled');
/** A new server spreading its mail is how it should be, so this is no warning. */
const isWarming = computed(() => props.hold?.kind === 'warming');
/** Cancelling names a number, so it waits until there is one. */
const canCancel = computed(() => waiting.value !== null && waiting.value.count > 0);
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
		:class="[
			'mb-8 flex items-start gap-3 rounded-lg border p-4 text-sm',
			isCancelled || isWarming
				? 'border-border-subtle bg-bg-surface'
				: 'border-warning/30 bg-warning/10',
		]"
		data-testid="campaign-send-hold-notice"
	>
		<CircleCloseIcon
			v-if="isCancelled"
			class="mt-0.5 h-4 w-4 shrink-0 text-text-secondary"
			aria-hidden="true"
		/>
		<ClockIcon
			v-else-if="isWarming"
			class="mt-0.5 h-4 w-4 shrink-0 text-text-secondary"
			aria-hidden="true"
		/>
		<CircleWarningIcon v-else class="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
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
				<div v-if="canSendCampaigns" class="mt-2 flex flex-wrap gap-2">
					<UiButton
						size="sm"
						:loading="isResuming"
						:disabled="isCancelling"
						data-testid="campaign-resume"
						@click="emit('resume', pausedAt)"
					>
						{{ t('shared.campaignPause.resume') }}
					</UiButton>
					<UiButton
						size="sm"
						variant="secondary"
						:loading="isCancelling"
						:disabled="!canCancel || isResuming"
						data-testid="campaign-cancel-rest"
						@click="waiting && emit('cancelRest', waiting)"
					>
						{{ t(`${prefix}.cancelRest.action`) }}
					</UiButton>
				</div>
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
