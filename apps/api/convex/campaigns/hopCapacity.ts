import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import type { ActionCtx } from '../_generated/server';
import { needsProviderCount, shouldCountAudience, startsPlanDay } from './planDay';
import { lookUpProviders } from './providerLookup';
import type { ProviderMail } from './providerRoom';
import type { WaitingPage } from './sendPlanQueries';

/**
 * What the hop plans its slice of the day with. The first hop of a day also
 * counts the mail that is still waiting, and makes sure that the limits of a
 * relay are known: a campaign that starts without them is queued in full.
 *
 * A mailbox provider can also be narrowed later in the day. What waits is then
 * counted once more, for the providers only: the day's own counter runs already.
 */
export async function loadHopCapacity(
	ctx: ActionCtx,
	{
		job,
		fromEmail,
		now,
	}: {
		readonly job: Doc<'campaignSendJobs'>;
		readonly fromEmail: string | undefined;
		readonly now: number;
	}
) {
	const isFirstOfDay = startsPlanDay(job, now);
	if (isFirstOfDay) await readRelayAccounts(ctx, { now, fromEmail });
	const capacity = await ctx.runQuery(internal.campaigns.sendPlanQueries.getSendPlanCapacity, {
		audience: job.audience,
		fromEmail,
		now,
		countAudienceSize: shouldCountAudience(job),
	});
	const today = capacity.capacityByDay[0];
	if (today === undefined || !(isFirstOfDay || needsProviderCount(job, capacity, now))) {
		return capacity;
	}
	const waiting = await countWaitingMail(ctx, {
		campaignId: job.campaignId,
		today,
		walks: capacity.walks,
		now,
		isByProvider: capacity.providerShares !== undefined,
	});
	return {
		...capacity,
		...(isFirstOfDay ? waiting : { carriedOverByProvider: waiting.carriedOverByProvider }),
	};
}

async function readRelayAccounts(
	ctx: ActionCtx,
	args: { readonly now: number; readonly fromEmail: string | undefined }
): Promise<void> {
	const relays = await ctx.runQuery(internal.campaigns.sendPlanQueries.listCampaignRelays, args);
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
 * leaves the day just as spent. Per mailbox provider as well, by the same rule,
 * while one is narrowed.
 */
async function countWaitingMail(
	ctx: ActionCtx,
	day: {
		readonly campaignId: Id<'campaigns'>;
		readonly today: number;
		readonly walks: number;
		readonly now: number;
		readonly isByProvider: boolean;
	}
): Promise<{ carriedOver: number; carriedOverByProvider?: ProviderMail }> {
	const countUpTo = async (limit: number, campaignId?: Id<'campaigns'>) => {
		let count = 0;
		let cursor: string | null = null;
		const domains = new Map<string, number>();
		while (count < limit) {
			const page: WaitingPage = await ctx.runQuery(
				internal.campaigns.sendPlanQueries.countWaitingPage,
				{
					cursor,
					limit: limit - count,
					now: day.now,
					isByDomain: day.isByProvider,
					...(campaignId === undefined ? {} : { campaignId }),
				}
			);
			count += page.count;
			for (const entry of page.domains) {
				domains.set(entry.domain, (domains.get(entry.domain) ?? 0) + entry.count);
			}
			if (page.nextCursor === null) break;
			cursor = page.nextCursor;
		}
		return { count, domains };
	};
	const [own, all] = await Promise.all([
		countUpTo(day.today, day.campaignId),
		countUpTo(day.today * day.walks),
	]);
	const claim = (ownCount: number, allCount: number) =>
		Math.max(ownCount, Math.ceil(allCount / day.walks));
	const carriedOver = claim(own.count, all.count);
	if (!day.isByProvider) return { carriedOver };

	const providers = await lookUpProviders(ctx, [...own.domains.keys(), ...all.domains.keys()]);
	const perProvider = (domains: ReadonlyMap<string, number>) => {
		const mail = new Map<string, number>();
		for (const [domain, count] of domains) {
			const provider = providers.get(domain) ?? 'other';
			mail.set(provider, (mail.get(provider) ?? 0) + count);
		}
		return mail;
	};
	const ownMail = perProvider(own.domains);
	const allMail = perProvider(all.domains);
	return {
		carriedOver,
		carriedOverByProvider: Object.fromEntries(
			[...new Set([...ownMail.keys(), ...allMail.keys()])].map((provider) => [
				provider,
				claim(ownMail.get(provider) ?? 0, allMail.get(provider) ?? 0),
			])
		),
	};
}
