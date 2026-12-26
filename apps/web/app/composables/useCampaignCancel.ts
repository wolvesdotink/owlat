/**
 * Cancel the rest of a paused campaign from its report. It asks first and names
 * how many people will not get the mail: nothing brings them back afterwards.
 */
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import { formatNumber } from '~/utils/formatters';

/** The people who still wait for a paused campaign's mail. */
export interface WaitingPeople {
	count: number;
	/** Not everyone is counted yet. */
	isFloor: boolean;
}

export function useCampaignCancel() {
	const { t } = useI18n();
	const { showToast } = useToast();
	const confirm = useConfirm();
	const prefix = 'components.campaigns.campaignSendHoldNotice.cancelRest';

	const { run, isLoading: isCancelling } = useBackendOperation(
		api.campaigns.sendCancel.cancelRest,
		{ label: () => t(`${prefix}.operation`) }
	);

	async function cancelRest(campaignId: Id<'campaigns'>, waiting: WaitingPeople): Promise<void> {
		if (isCancelling.value) return;
		const numbers = { count: formatNumber(waiting.count) };
		const isConfirmed = await confirm({
			title: t(`${prefix}.title`),
			body: waiting.isFloor
				? t(`${prefix}.bodyAtLeast`, numbers)
				: t(`${prefix}.body`, numbers, waiting.count),
			confirmText: t(`${prefix}.action`),
			cancelText: t(`${prefix}.keep`),
			variant: 'danger',
		});
		if (!isConfirmed) return;
		const cancelled = await run({ campaignId });
		if (!cancelled.ok) return;
		if (cancelled.result.isCancelled) showToast(t(`${prefix}.done`));
		else showToast(t(`${prefix}.notPaused`), 'warning');
	}

	return { cancelRest, isCancelling };
}
