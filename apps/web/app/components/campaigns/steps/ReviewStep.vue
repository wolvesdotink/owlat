<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import { api } from '@owlat/api';
import { isValidEmail } from '@owlat/shared';
import { needsSendConfirmation, SEND_UNDO_WINDOW_MS } from '~/lib/campaignSend';
import type { ReviewCampaignData, ReviewSchedule } from '~/lib/campaignCompose';
import { readStoredBlocks } from '~/lib/presendChecks/blockLocator';
import type { SendBlocker } from '~/lib/campaignRefusal';
import { parseScheduledStart } from '~/lib/campaignSchedule';
import { useCampaignSendBlocker } from '~/composables/campaigns/useCampaignSendBlocker';
import { useLocalized } from '~/composables/useLocalized';
import { sendTimingFromCampaign, sendTimingScheduleArgs, type SendTiming } from '~/lib/sendTiming';
import ReviewSendOptions from '~/components/campaigns/steps/review/ReviewSendOptions.vue';
import ReviewSummary from '~/components/campaigns/steps/review/ReviewSummary.vue';
import { ArrowLeftIcon, PaperPlaneIcon } from '@coolicons/vue';

type SendOption = 'now' | 'later';

interface Props {
	data: ReviewCampaignData;
	/** A "Schedule for later" choice made before a trip to the email editor. */
	initialSchedule?: ReviewSchedule | null;
	/** The attached email's languages (default first), for the test send's language picker. */
	templateLanguages?: string[];
	templateDefaultLanguage?: string;
}

const props = defineProps<Props>();

const emit = defineEmits<{
	back: [];
	editStep: [step: string];
	complete: [];
	retryTemplates: [];
	/**
	 * Open the email editor; the schedule comes back with the return link. With
	 * a Block id the editor opens with that Block selected (pre-send "Show me").
	 */
	editEmail: [schedule: ReviewSchedule | null, blockId?: string];
}>();

// Loads after the step, whose route is close to its bundle budget.
const GmailPromotionCard = defineAsyncComponent({
	loader: () => import('~/components/campaigns/GmailPromotionCard.vue'),
	suspensible: false,
});

const router = useRouter();
const { showToast } = useToast();
const { t, locale } = useI18n();

// Send options
const sendOption = ref<SendOption>(props.initialSchedule ? 'later' : 'now');
const scheduledDate = ref(props.initialSchedule?.date ?? '');
const scheduledTime = ref(props.initialSchedule?.time ?? '');
// How each recipient's delivery time is picked: one instant, their local
// time, or optimized per contact (`~/lib/sendTiming`).
const timing = ref<SendTiming>(
	sendTimingFromCampaign({
		useRecipientTimezone: props.initialSchedule?.recipientTimezone,
		sendTimeOptimization: props.initialSchedule?.optimization,
	})
);

/** The planned start, or null for a send right away. */
const plannedStart = computed(() =>
	sendOption.value === 'later'
		? parseScheduledStart(scheduledDate.value, scheduledTime.value, Date.now())
		: null
);

const handleEditEmail = (blockId?: string) => {
	const schedule =
		sendOption.value === 'later'
			? {
					date: scheduledDate.value,
					time: scheduledTime.value,
					recipientTimezone: timing.value.mode === 'local',
					...(timing.value.mode === 'optimized'
						? {
								optimization: {
									windowHours: timing.value.windowHours,
									holdoutPercent: timing.value.holdoutPercent,
								},
							}
						: {}),
				}
			: null;
	if (blockId) emit('editEmail', schedule, blockId);
	else emit('editEmail', schedule);
};

// Test email modal
const isTestEmailModalOpen = ref(false);

// Send confirmation, scaled to blast radius: a small list sends on one click,
// a real audience has to be confirmed by name and by number first.
const isSendConfirmOpen = ref(false);
const numberFormat = computed(() => new Intl.NumberFormat(locale.value));
const audienceCountLabel = computed(
	() =>
		`${numberFormat.value.format(props.data.audienceCount ?? 0)}${props.data.audienceCountAtLeast ? '+' : ''}`
);
/** The size a decision may be taken on: `null` (unknown) for a lower bound. */
const decisionAudienceCount = computed(() =>
	props.data.audienceCountAtLeast ? null : props.data.audienceCount
);
const undoWindowSeconds = Math.round(SEND_UNDO_WINDOW_MS / 1000);

/** The 60s undo window only covers an immediate send; a date is its own undo. */
const requiresSendConfirmation = computed(
	() => sendOption.value === 'now' && needsSendConfirmation(decisionAudienceCount.value)
);

// The undo window the send is held for, armed here and counted down by the
// toast on the report page this step navigates to.
const { arm: armUndoSend } = useCampaignUndoSend();

/**
 * Pre-flight refused the send. A capacity refusal hands back the multi-day
 * schedule it would take instead, rendered as a calm panel (capacity is a
 * schedule, not a failure); any other reason renders beside the send button
 * with a link to where it is fixed. Neither is left to the generic toast.
 */
const {
	capacitySchedule,
	sendRefusal,
	claimSendRefusal,
	dismissCapacitySchedule,
	dismissSendRefusal,
} = useCampaignSendRefusal();
// The refused plan answers for the start it was asked about. Once that changes
// it is an answer to another question, and must not be there to accept.
watch([sendOption, scheduledDate, scheduledTime], dismissCapacitySchedule);
const { presend: presendBlocker, refusal: refusalBlocker } = useCampaignSendBlocker({
	fromEmail: () => props.data.fromEmail,
	sendRefusal,
});

// Mutations. There is deliberately no `sendNow` here: "send now" schedules the
// campaign one undo window out instead, so the send is a real, cancellable
// scheduled campaign rather than a fire-and-forget the operator cannot recall.
const { run: scheduleCampaign } = useBackendOperation(api.campaigns.scheduling.schedule, {
	label: () => t('components.campaigns.steps.reviewStep.scheduleOperation'),
	onError: claimSendRefusal,
});

// Modal state — `error`/`setError` carry the send-blocked reason and local
// schedule validation; `isLoading` gates the button. Backend errors are
// surfaced by the operation module.
const { isLoading, error, setError, setLoading } = useModal();

// TODAY'S HEADROOM, shown with the send options rather than after the send is
// attempted. Same paced projection the binding gate meters against
// (`campaigns/sendingReadiness.ts`), so this line and a capacity refusal can
// never quote different numbers.
const { data: sendingReadiness } = useOrganizationQuery(
	api.campaigns.sendingReadiness.getSendingReadiness,
	() => {
		const from = props.data.fromEmail.trim();
		return isValidEmail(from) ? { fromEmail: from } : {};
	}
);

const sendBlocker = computed<SendBlocker | null>(() => {
	// The send pipeline refuses an email without HTML; say so here, not after
	// the click.
	if (props.data.emailBodyHtml === null) {
		return {
			message: { key: 'components.campaigns.steps.reviewStep.blocked.emptyBody' },
			fix: null,
		};
	}
	return presendBlocker.value;
});

/** The same blocker as one sentence, for the pre-send checks' summary row. */
const localized = useLocalized();
const sendBlockedReason = computed(() =>
	sendBlocker.value ? localized(sendBlocker.value.message) : null
);

// PRE-SEND CHECKS on the email as it will go out: size, links, images,
// contrast, the MTA's content screening, the unsubscribe and postal-address
// rules. They run on arrival and again whenever the HTML, subject or sender
// changes. Only the refusal above blocks; every check warns, and the send
// button says "Send anyway" until the current warnings are marked as reviewed.
const presendSource = computed(() => {
	const html = props.data.emailBodyHtml;
	if (!html) return null;
	return {
		html,
		blocks: readStoredBlocks(props.data.emailContent),
		subject: props.data.campaignSubject,
		fromEmail: props.data.fromEmail.trim(),
		blockedReason: sendBlockedReason.value,
		promotionLink: props.data.promotionLink,
	};
});
const {
	checks: presendChecks,
	summary: presendSummary,
	isChecking: isPresendChecking,
	run: runPresendChecks,
} = usePresendChecks(() => presendSource.value);
watch(
	() => presendSource.value !== null,
	(ready) => {
		if (ready) void runPresendChecks();
	},
	{ immediate: true }
);
/** The warnings the sender marked as reviewed; a new warning un-reviews them. */
const reviewedWarnings = ref<string | null>(null);
const warningsReviewed = computed(
	() =>
		presendSummary.value.warnings === 0 || reviewedWarnings.value === presendSummary.value.signature
);

// Validation
const validate = (): boolean => {
	if (sendOption.value === 'later') {
		if (!scheduledDate.value) {
			setError(t('components.campaigns.steps.reviewStep.errors.dateRequired'));
			return false;
		}

		if (!scheduledTime.value) {
			setError(t('components.campaigns.steps.reviewStep.errors.timeRequired'));
			return false;
		}

		const scheduledDateTime = new Date(`${scheduledDate.value}T${scheduledTime.value}`);
		if (scheduledDateTime.getTime() <= Date.now()) {
			setError(t('components.campaigns.steps.reviewStep.errors.timeInPast'));
			return false;
		}
	}

	return true;
};

/**
 * The send itself, past every gate. Both options end the same way: on the
 * campaign's report, which is the thing the operator actually wants to look at
 * once the scary button is pressed. `sendOverDays` is the operator's agreement
 * to the multi-day plan a refusal offered; it holds for this one attempt.
 */
const submitSend = async (sendOverDays = false) => {
	const agreement = sendOverDays ? { sendOverDays } : {};
	dismissSendRefusal();
	setLoading(true);
	try {
		if (sendOption.value === 'now') {
			// Held one undo window out rather than sent, so the toast on the report
			// has something real to cancel. Timezone staggering is meaningless for
			// an immediate send, so it is explicitly off.
			const sendAt = Date.now() + SEND_UNDO_WINDOW_MS;
			const result = await scheduleCampaign({
				campaignId: props.data.campaignId,
				scheduledAt: sendAt,
				useRecipientTimezone: false,
				...agreement,
			});
			if (!result.ok) return;

			armUndoSend({
				campaignId: props.data.campaignId,
				campaignName: props.data.campaignName,
				sendAt,
			});
		} else {
			const scheduledDateTime = new Date(`${scheduledDate.value}T${scheduledTime.value}`);

			const result = await scheduleCampaign({
				campaignId: props.data.campaignId,
				scheduledAt: scheduledDateTime.getTime(),
				...sendTimingScheduleArgs(timing.value, scheduledDateTime),
				...agreement,
			});
			if (!result.ok) return;

			showToast(
				timing.value.mode === 'local'
					? t('components.campaigns.steps.reviewStep.toast.scheduledPerTimezone', {
							time: scheduledTime.value,
						})
					: timing.value.mode === 'optimized'
						? t('components.campaigns.steps.reviewStep.toast.scheduledOptimized')
						: t('components.campaigns.steps.reviewStep.toast.scheduled')
			);
		}

		// Before navigating: the wizard clears its unsaved-changes flag on this.
		emit('complete');
		router.push(`/dashboard/campaigns/${props.data.campaignId}/report`);
	} finally {
		setLoading(false);
	}
};

const canSubmit = (): boolean => {
	if (sendBlockedReason.value) {
		setError(sendBlockedReason.value);
		return false;
	}
	return validate();
};

// Handle campaign send
const handleSendCampaign = async () => {
	if (!canSubmit()) return;

	if (requiresSendConfirmation.value) {
		isSendConfirmOpen.value = true;
		return;
	}

	await submitSend();
};

const handleConfirmSend = async () => {
	isSendConfirmOpen.value = false;
	await submitSend();
};

/** Take the multi-day plan. The button names the days, so it asks nothing more. */
const handleAcceptPlan = async () => {
	if (canSubmit()) await submitSend(true);
};
</script>

<template>
	<div class="space-y-6">
		<!-- Campaign Summary Card -->
		<div class="card p-6">
			<div class="mb-6">
				<h2 class="text-base font-medium text-text-primary">
					{{ t('components.campaigns.steps.reviewStep.title') }}
				</h2>
				<p class="text-text-secondary mt-1">
					{{ t('components.campaigns.steps.reviewStep.subtitle') }}
				</p>
			</div>

			<!-- Campaign Details Summary -->
			<ReviewSummary
				:data="data"
				:audience-count-label="audienceCountLabel"
				@edit-step="emit('editStep', $event)"
				@edit-email="handleEditEmail()"
				@retry-templates="emit('retryTemplates')"
			/>
		</div>

		<CampaignsPresendChecksPanel
			v-if="presendSource"
			:checks="presendChecks"
			:summary="presendSummary"
			:is-checking="isPresendChecking"
			acknowledgeable
			:acknowledged="warningsReviewed"
			@retry="runPresendChecks"
			@acknowledge="reviewedWarnings = presendSummary.signature"
			@show-block="handleEditEmail"
		/>

		<GmailPromotionCard :campaign-id="data.campaignId" :start-at="plannedStart" />

		<!--
			Test Email Section — ABOVE the send controls, because sending a test is
			the step before the real send, not a footnote after it.
		-->
		<div class="card p-6">
			<div class="flex flex-wrap items-center justify-between gap-3">
				<div class="min-w-0 flex-1 basis-64">
					<h3 class="text-base font-medium text-text-primary">
						{{ t('components.campaigns.steps.reviewStep.testEmailTitle') }}
					</h3>
					<p class="text-sm text-text-secondary mt-1">
						{{ t('components.campaigns.steps.reviewStep.testEmailDescription') }}
					</p>
				</div>
				<UiButton variant="secondary" @click="isTestEmailModalOpen = true">
					<template #iconLeft><PaperPlaneIcon class="w-4 h-4" /></template>
					{{ t('components.campaigns.steps.reviewStep.sendTest') }}
				</UiButton>
			</div>
		</div>

		<!-- Send Options Card -->
		<ReviewSendOptions
			v-model:send-option="sendOption"
			v-model:scheduled-date="scheduledDate"
			v-model:scheduled-time="scheduledTime"
			v-model:timing="timing"
			:campaign-id="data.campaignId"
			:is-ab-test="data.abTestEnabled"
			:send-blocker="sendBlocker"
			:readiness="sendingReadiness"
			:audience-size="decisionAudienceCount"
		/>

		<!-- A send/schedule error appears next to the button that raised it, not
		     at the top of a long page where nothing seems to change. -->
		<UiErrorAlert v-if="error" role="alert" :message="error" />
		<CampaignsSendBlockedNote v-if="refusalBlocker" role="alert" :blocker="refusalBlocker" />
		<!-- Only ever a refusal here, so it is announced like one. -->
		<CampaignsCapacitySchedulePanel
			v-if="capacitySchedule"
			role="alert"
			:plan="capacitySchedule"
			:is-ab-test="data.abTestEnabled"
			acceptable
			@accept="handleAcceptPlan"
		/>

		<!-- Actions -->
		<div class="flex items-center justify-between pt-2">
			<UiButton variant="secondary" @click="emit('back')">
				<template #iconLeft><ArrowLeftIcon class="w-4 h-4" /></template>
				{{ t('common.back') }}
			</UiButton>
			<UiButton
				:loading="isLoading"
				:disabled="
					isLoading ||
					Boolean(sendBlockedReason) ||
					(sendOption === 'later' && (!scheduledDate || !scheduledTime))
				"
				@click="handleSendCampaign"
			>
				<template v-if="!isLoading" #iconLeft><PaperPlaneIcon class="w-4 h-4" /></template>
				{{
					isLoading
						? sendOption === 'now'
							? t('components.campaigns.steps.reviewStep.sending')
							: t('components.campaigns.steps.reviewStep.scheduling')
						: !warningsReviewed
							? sendOption === 'now'
								? t('components.campaigns.steps.reviewStep.sendAnyway')
								: t('components.campaigns.steps.reviewStep.scheduleAnyway')
							: sendOption === 'now'
								? t('components.campaigns.steps.reviewStep.sendCampaign')
								: t('components.campaigns.steps.reviewStep.scheduleCampaign')
				}}
			</UiButton>
		</div>

		<!--
			Send confirmation — only for an audience big enough to earn the
			interruption. It names the campaign and the number, because "are you
			sure?" without them is a click-through, not a decision.
		-->
		<UiConfirmationDialog
			v-model:open="isSendConfirmOpen"
			variant="warning"
			:title="
				t('components.campaigns.steps.reviewStep.sendConfirm.title', {
					count: audienceCountLabel,
				})
			"
			:description="
				t('components.campaigns.steps.reviewStep.sendConfirm.description', {
					name: data.campaignName,
					seconds: undoWindowSeconds,
				})
			"
			:confirm-text="t('components.campaigns.steps.reviewStep.sendConfirm.confirm')"
			:cancel-text="t('components.campaigns.steps.reviewStep.sendConfirm.cancel')"
			:is-loading="isLoading"
			@confirm="handleConfirmSend"
		/>

		<!-- Test Email Modal -->
		<CampaignsTestEmailModal
			v-model:open="isTestEmailModalOpen"
			:campaign-id="data.campaignId"
			:subject="data.campaignSubject"
			:from-name="data.fromName"
			:from-email="data.fromEmail"
			:languages="templateLanguages"
			:default-language="templateDefaultLanguage"
		/>
	</div>
</template>
