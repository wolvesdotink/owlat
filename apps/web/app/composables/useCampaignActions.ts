import { computed, ref, type Ref, type ComputedRef } from 'vue';
import { api } from '@owlat/api';
import type { Id, Doc } from '@owlat/api/dataModel';
import { parseScheduledStart } from '~/lib/campaignSchedule';
import { SEND_UNDO_WINDOW_MS } from '~/lib/campaignSend';
import {
	defaultSendTiming,
	sendTimingFromCampaign,
	sendTimingScheduleArgs,
	type SendTiming,
} from '~/lib/sendTiming';
import { useCampaignSendRefusal } from './useCampaignSendRefusal';
import type { useCampaignABTest } from './useCampaignABTest';

type ABTest = ReturnType<typeof useCampaignABTest>;

export interface CampaignActionsOptions {
	campaignId: Ref<Id<'campaigns'>>;
	abTest: ABTest;
	campaignData: Ref<Doc<'campaigns'> | null | undefined>;
	isDraft: ComputedRef<boolean>;
	isScheduled: ComputedRef<boolean>;
	validateForm: () => boolean;
	/** Saves the form fields; resolves to whether all field-save mutations succeeded. */
	handleSaveFields: () => Promise<boolean>;
	/**
	 * Called once a successful save/schedule/send has persisted the form, right
	 * before any navigation away. Lets the caller clear its unsaved-changes flag
	 * so the route guard doesn't prompt after a successful action. `'form'`
	 * after Save, which stores no send-time choice; `'all'` after Send,
	 * Schedule or Cancel.
	 */
	onSaved?: (scope: 'form' | 'all') => void;
	/**
	 * Run Send or Schedule (`perform`, resolving whether it completed).
	 * `current()` says whether the form still shows what the action began
	 * with; it is asked right before the final mutation, with no await between.
	 */
	final?: (
		kind: 'send' | 'schedule',
		perform: (current: () => boolean) => Promise<boolean>
	) => Promise<boolean>;
}

/**
 * Composable for campaign action handlers: save, send, schedule, unschedule, cancel.
 */
export function useCampaignActions(options: CampaignActionsOptions) {
	const {
		campaignId,
		abTest,
		campaignData,
		isDraft,
		isScheduled,
		validateForm,
		handleSaveFields,
		onSaved,
	} = options;
	const final = options.final ?? ((_kind, perform) => perform(() => true));
	const router = useRouter();
	const { t } = useI18n();
	const { showToast } = useToast();

	/**
	 * What pre-flight refused with. `capacitySchedule` is the multi-day schedule
	 * it handed back instead of starting the campaign (NOT an error state:
	 * capacity is a schedule, and the caller renders it as one); `sendRefusal`
	 * is any other reason, which the page renders beside the send buttons.
	 */
	const {
		capacitySchedule,
		sendRefusal,
		claimSendRefusal,
		dismissCapacitySchedule,
		dismissSendRefusal,
	} = useCampaignSendRefusal();

	// The undo window a "send now" is held for, armed here and counted down by
	// the toast on the report page.
	const { arm: armUndoSend } = useCampaignUndoSend();

	// Mutations. No `sendNow`: see `executeSendNow` — an immediate send is a
	// schedule one undo window out, which is the same mutation as any other
	// schedule.
	const { run: scheduleCampaign } = useBackendOperation(api.campaigns.scheduling.schedule, {
		label: () => t('shared.useCampaignActions.operations.schedule'),
		onError: claimSendRefusal,
	});
	// `reschedule` runs the same pre-flight as `schedule`, anchored at the new
	// start, so moving a scheduled campaign earlier can be refused for capacity.
	// The refusal renders as the same multi-day schedule panel, not a toast.
	const { run: rescheduleCampaign } = useBackendOperation(api.campaigns.scheduling.reschedule, {
		label: () => t('shared.useCampaignActions.operations.reschedule'),
		onError: claimSendRefusal,
	});
	const { run: unscheduleCampaign } = useBackendOperation(api.campaigns.scheduling.unschedule, {
		label: () => t('shared.useCampaignActions.operations.unschedule'),
	});
	const { run: cancelCampaign } = useBackendOperation(api.campaigns.scheduling.cancel, {
		label: () => t('shared.useCampaignActions.operations.cancel'),
	});
	const { run: enableABTest } = useBackendOperation(api.campaigns.abTest.enableABTest, {
		label: () => t('shared.useCampaignActions.operations.enableABTest'),
	});
	const { run: disableABTest } = useBackendOperation(api.campaigns.abTest.disableABTest, {
		label: () => t('shared.useCampaignActions.operations.disableABTest'),
	});

	// Which action a refusal answers, so accepting its plan repeats that one.
	let lastAttempt: 'send' | 'schedule' = 'send';

	// State
	const isSaving = ref(false);
	const saveError = ref('');

	// Schedule state
	const scheduledDate = ref('');
	const scheduledTime = ref('');
	// How each recipient's delivery time is picked: one instant, the chosen
	// wall-clock time in their own timezone, or optimized per contact (mirrors
	// the wizard Review step). Honored by both `schedule` and `reschedule`.
	const sendTiming = ref<SendTiming>(defaultSendTiming());

	/**
	 * The chosen send start as epoch ms for the capacity PREVIEW, or `null` when
	 * it is unset, unparseable or already past.
	 *
	 * Reactive on the two form controls only: `Date.now()` is not a tracked
	 * dependency, so this value is the parse as of the last edit of the date or
	 * time, not as of the moment it is read. That is exactly right for a preview
	 * (it must stay a `computed` so `useOrganizationQuery` re-runs when the
	 * controls change, and a few minutes of clock staleness changes no answer it
	 * gives), and exactly wrong for a submit-time past-check — an editor left
	 * open past the chosen instant would still see a cached non-null. The submit
	 * path therefore calls {@link parseScheduledStart} itself with a live clock;
	 * the derivation is still the one in `campaignSchedule.ts`.
	 */
	const scheduledStartAt = computed<number | null>(() =>
		parseScheduledStart(scheduledDate.value, scheduledTime.value, Date.now())
	);

	const initializeSchedule = (
		scheduledAt: number | undefined,
		timing: Parameters<typeof sendTimingFromCampaign>[0] = {}
	) => {
		if (scheduledAt) {
			const date = new Date(scheduledAt);
			scheduledDate.value = date.toISOString().slice(0, 10);
			scheduledTime.value = date.toTimeString().slice(0, 5);
		}
		// Seed the choice from the campaign so rescheduling keeps the delivery
		// time it was scheduled with (and lets the user change it).
		sendTiming.value = sendTimingFromCampaign(timing);
	};

	// The validated form (fields + A/B test) in its writes. Returns whether
	// they all landed so multi-step callers can abort the rest of their
	// sequence. Not `onSaved`: Send and Schedule report that only once they
	// completed, so a step that fails after this keeps the form's edits.
	const saveForm = async (): Promise<boolean> => {
		if (!(await handleSaveFields())) return false;

		// Update A/B test settings
		if (abTest.abTestEnabled.value) {
			return (await enableABTest(abTest.buildEnablePayload(campaignId.value))).ok;
		}
		if (campaignData.value?.isABTest) {
			return (await disableABTest({ campaignId: campaignId.value })).ok;
		}
		return true;
	};

	// Send and Schedule act on what the server holds once their saves landed.
	// The form stays editable meanwhile: an edit made after those saves would
	// not be part of what goes out, so the action stops instead.
	const changedMeanwhile = (current: () => boolean) => {
		if (current()) return false;
		saveError.value = t('shared.draftAutosave.changedDuringAction');
		return true;
	};

	// Save campaign. Returns whether the save (fields + A/B test) fully succeeded.
	const handleSave = async (): Promise<boolean> => {
		if (!validateForm() || !campaignId.value) return false;

		isSaving.value = true;
		saveError.value = '';

		try {
			if (!(await saveForm())) return false;
			showToast(t('shared.useCampaignActions.toasts.saved'));
			onSaved?.('form');
			return true;
		} finally {
			isSaving.value = false;
		}
	};

	// Send now. Each step aborts the sequence on failure; the failing `run`
	// (or saveForm) has already surfaced the categorized error.
	//
	// "Now" means one undo window from now: the campaign is SCHEDULED at
	// `Date.now() + SEND_UNDO_WINDOW_MS` rather than handed to `sendNow`, so the
	// one irreversible action in the product has a minute in which it is still a
	// scheduled campaign anybody can call back (CampaignsUndoSendToast, mounted
	// on the report this lands on). The server contract is untouched — the same
	// `schedule` mutation, the same pre-flight, the same cancel path.
	const executeSendNow = async (sendOverDays: boolean) => {
		if (!campaignId.value) return;
		lastAttempt = 'send';

		isSaving.value = true;
		saveError.value = '';
		dismissSendRefusal();

		try {
			const sent = await final('send', async (current) => {
				if (isDraft.value && !(await saveForm())) return false;

				// `schedule` only accepts a draft, so a campaign that is already
				// scheduled goes back to draft first — the same step the immediate
				// send took, for the same reason.
				if (isScheduled.value) {
					if (!(await unscheduleCampaign({ campaignId: campaignId.value })).ok) return false;
				}

				if (changedMeanwhile(current)) return false;
				const sendAt = Date.now() + SEND_UNDO_WINDOW_MS;
				const scheduled = await scheduleCampaign({
					campaignId: campaignId.value,
					scheduledAt: sendAt,
					// Staggering by recipient timezone is a scheduling choice; an
					// immediate send is not one, whatever the form's toggle says.
					useRecipientTimezone: false,
					...(sendOverDays ? { sendOverDays } : {}),
				});
				if (!scheduled.ok) return false;

				armUndoSend({
					campaignId: campaignId.value,
					campaignName: campaignData.value?.name ?? '',
					sendAt,
				});
				return true;
			});
			if (!sent) return;

			onSaved?.('all');
			// Straight to the report: it is where the undo toast lives and where the
			// numbers start climbing, which is the point of having pressed send.
			router.push(`/dashboard/campaigns/${campaignId.value}/report`);
		} finally {
			isSaving.value = false;
		}
	};

	const submitSendNow = async (sendOverDays: boolean) => {
		if (!validateForm() || !campaignId.value) return;
		await executeSendNow(sendOverDays);
	};
	const handleSendNow = () => submitSendNow(false);

	// Schedule
	// `startsAt` is passed in rather than read off `scheduledStartAt` so the
	// persisted instant is the one `handleSchedule` validated against a LIVE
	// clock at click time.
	const executeSchedule = async (startsAt: number, sendOverDays: boolean) => {
		if (!campaignId.value) return;
		lastAttempt = 'schedule';

		// Only the wall-clock hour/minute is read off this Date; the persisted
		// instant is `startsAt` itself.
		const scheduledDateTime = new Date(startsAt);
		const startArgs = {
			...sendTimingScheduleArgs(sendTiming.value, scheduledDateTime),
			...(sendOverDays ? { sendOverDays } : {}),
		};

		isSaving.value = true;
		saveError.value = '';
		dismissSendRefusal();

		try {
			const scheduled = await final('schedule', async (current) => {
				if (isDraft.value) {
					if (!(await saveForm())) return false;
					if (changedMeanwhile(current)) return false;
					const result = await scheduleCampaign({
						campaignId: campaignId.value,
						scheduledAt: scheduledDateTime.getTime(),
						...startArgs,
					});
					return result.ok;
				}
				if (isScheduled.value) {
					if (changedMeanwhile(current)) return false;
					const result = await rescheduleCampaign({
						campaignId: campaignId.value,
						scheduledAt: scheduledDateTime.getTime(),
						...startArgs,
					});
					return result.ok;
				}
				return true;
			});
			if (!scheduled) return;

			showToast(
				sendTiming.value.mode === 'local'
					? t('shared.useCampaignActions.toasts.scheduledRecipientTimezone', {
							time: scheduledTime.value,
						})
					: sendTiming.value.mode === 'optimized'
						? t('shared.useCampaignActions.toasts.scheduledOptimized')
						: t('shared.useCampaignActions.toasts.scheduled')
			);

			onSaved?.('all');
			setTimeout(() => {
				router.push('/dashboard/campaigns');
			}, 1500);
		} finally {
			isSaving.value = false;
		}
	};

	const submitSchedule = async (sendOverDays: boolean) => {
		if (!validateForm() || !campaignId.value) return;

		if (!scheduledDate.value || !scheduledTime.value) {
			saveError.value = t('shared.useCampaignActions.errors.scheduleDateTimeRequired');
			return;
		}

		// Derived here with a live clock, not read off the preview computed: a
		// start that was future when the controls were last touched may be past
		// by the time the operator presses the button.
		const startsAt = parseScheduledStart(scheduledDate.value, scheduledTime.value, Date.now());
		if (startsAt === null) {
			saveError.value = t('shared.useCampaignActions.errors.scheduleInFuture');
			return;
		}

		await executeSchedule(startsAt, sendOverDays);
	};
	const handleSchedule = () => submitSchedule(false);

	/**
	 * Take the multi-day plan a capacity refusal offered: the refused action
	 * again, with the operator's agreement to spread it over several days. The
	 * agreement holds for this one attempt and is not stored.
	 */
	const acceptCapacityPlan = () =>
		lastAttempt === 'send' ? submitSendNow(true) : submitSchedule(true);

	// Unschedule
	const handleUnschedule = async () => {
		if (!campaignId.value || !isScheduled.value) return;

		isSaving.value = true;
		saveError.value = '';

		try {
			const result = await unscheduleCampaign({ campaignId: campaignId.value });
			if (!result.ok) return;
			showToast(t('shared.useCampaignActions.toasts.unscheduled'));
		} finally {
			isSaving.value = false;
		}
	};

	// Cancel
	const handleCancel = async () => {
		if (!campaignId.value || !isScheduled.value) return;

		isSaving.value = true;
		saveError.value = '';

		try {
			if (!(await cancelCampaign({ campaignId: campaignId.value })).ok) return;

			showToast(t('shared.useCampaignActions.toasts.cancelled'));

			onSaved?.('all');
			setTimeout(() => {
				router.push('/dashboard/campaigns');
			}, 1500);
		} finally {
			isSaving.value = false;
		}
	};

	// Navigation
	const handleBack = () => {
		router.push('/dashboard/campaigns');
	};

	return {
		isSaving,
		saveError,
		scheduledDate,
		scheduledTime,
		scheduledStartAt,
		sendTiming,
		initializeSchedule,
		handleSave,
		handleSendNow,
		handleSchedule,
		handleUnschedule,
		handleCancel,
		handleBack,
		capacitySchedule,
		dismissCapacitySchedule,
		acceptCapacityPlan,
		sendRefusal,
	};
}
