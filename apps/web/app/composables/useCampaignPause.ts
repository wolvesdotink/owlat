/**
 * Pause and resume of a sending campaign, for the report and the campaign list.
 * Both queries behind those pages are live, so neither call returns a state to
 * apply; each only says what happened.
 */
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';

export function useCampaignPause() {
	const { t } = useI18n();
	const { showToast } = useToast();
	const prefix = 'shared.campaignPause';

	const { run: runPause, isLoading: isPausing } = useBackendOperation(
		api.campaigns.sendPause.pause,
		{ label: () => t(`${prefix}.pauseOperation`) }
	);
	const { run: runResume, isLoading: isResuming } = useBackendOperation(
		api.campaigns.sendPause.resume,
		{ label: () => t(`${prefix}.resumeOperation`) }
	);

	async function pause(campaignId: Id<'campaigns'>): Promise<void> {
		if (isPausing.value) return;
		const paused = await runPause({ campaignId });
		if (!paused.ok) return;
		// The last mail can leave while the button is still on screen.
		if (paused.result.isPaused) showToast(t(`${prefix}.paused`));
		else showToast(t(`${prefix}.nothingLeft`), 'info');
	}

	/** `pausedAt` is the pause on screen: one that replaced it is not resumed unseen. */
	async function resume(campaignId: Id<'campaigns'>, pausedAt: number): Promise<void> {
		if (isResuming.value) return;
		const resumed = await runResume({ campaignId, pausedAt });
		if (!resumed.ok) return;
		if (resumed.result.isResumed) showToast(t(`${prefix}.resumed`));
		else showToast(t(`${prefix}.pausedAgain`), 'warning');
	}

	return { pause, resume, isPausing, isResuming };
}
