import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import type { ActionCtx } from '../_generated/server';
import { shouldCountAudience, startsPlanDay } from './pageDecision';

/**
 * What the hop plans its slice of the day with. The first hop of a day also
 * counts the mail that is still waiting, and makes sure that the limits of a
 * relay are known: a campaign that starts without them is queued in full.
 */
export async function loadHopCapacity(
	ctx: ActionCtx,
	{ job, now }: { readonly job: Doc<'campaignSendJobs'>; readonly now: number }
) {
	const isFirstOfDay = startsPlanDay(job, now);
	if (isFirstOfDay) await readRelayAccounts(ctx, now);
	const capacity = await ctx.runQuery(internal.campaigns.sendPlanQueries.getSendPlanCapacity, {
		audience: job.audience,
		now,
		countAudienceSize: shouldCountAudience(job),
	});
	const today = capacity.capacityByDay[0];
	if (!isFirstOfDay || today === undefined) return capacity;
	return {
		...capacity,
		carriedOver: await countWaitingMail(ctx, {
			campaignId: job.campaignId,
			today,
			walks: capacity.walks,
			now,
		}),
	};
}

async function readRelayAccounts(ctx: ActionCtx, now: number): Promise<void> {
	const relays = await ctx.runQuery(internal.campaigns.sendPlanQueries.listCampaignRelays, { now });
	for (const providerType of relays) {
		const isDue = await ctx.runMutation(internal.delivery.relayPacing.claimAccountRead, {
			providerType,
		});
		if (isDue) await ctx.runAction(internal.delivery.relayAccountRead.read, { providerType });
	}
}

/**
 * Mail that already has a claim on this walk's part of today: its own sends that
 * no transport has reported on yet, or its share of every campaign's, whichever
 * is more. Counted up to a full day and no further, because more than that
 * leaves the day just as spent.
 */
async function countWaitingMail(
	ctx: ActionCtx,
	day: {
		readonly campaignId: Id<'campaigns'>;
		readonly today: number;
		readonly walks: number;
		readonly now: number;
	}
): Promise<number> {
	const countUpTo = async (limit: number, campaignId?: Id<'campaigns'>) => {
		let count = 0;
		let cursor: string | null = null;
		while (count < limit) {
			const page: { count: number; nextCursor: string | null } = await ctx.runQuery(
				internal.campaigns.sendPlanQueries.countWaitingPage,
				{
					cursor,
					limit: limit - count,
					now: day.now,
					...(campaignId === undefined ? {} : { campaignId }),
				}
			);
			count += page.count;
			if (page.nextCursor === null) break;
			cursor = page.nextCursor;
		}
		return count;
	};
	const [own, all] = await Promise.all([
		countUpTo(day.today, day.campaignId),
		countUpTo(day.today * day.walks),
	]);
	return Math.max(own, Math.ceil(all / day.walks));
}
