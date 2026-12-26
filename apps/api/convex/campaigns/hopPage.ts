import { internal } from '../_generated/api';
import type { Doc } from '../_generated/dataModel';
import type { ActionCtx } from '../_generated/server';
import { SEND_PAGE_SIZE, type CampaignRecipient } from './audienceCandidates';
import {
	ENGAGEMENT_PASS_PAGE_SIZE,
	ENGAGEMENT_PASS_READS_PER_HOP,
	takeOrderedPage,
	type PageAdvance,
} from './engagementPasses';
import type { decideHopPlan } from './pageDecision';

/**
 * The recipients this hop enqueues, and where the walk goes next.
 *
 * A plain walk reads one page at its cursor, narrowed to what is left of
 * today's slice. An ordered walk reads on, past pages that offer nobody to its
 * pass, for at most `ENGAGEMENT_PASS_READS_PER_HOP` pages: each read is a query
 * of its own, so the bound is on the action's time, and on how long it takes to
 * see a pause.
 */
export async function readHopPage(
	ctx: ActionCtx,
	input: {
		readonly job: Doc<'campaignSendJobs'>;
		readonly hop: Extract<ReturnType<typeof decideHopPlan>, { kind: 'page' }>;
		readonly isInPhase: (contactId: string) => boolean;
	}
): Promise<{
	recipients: CampaignRecipient[];
	advance: PageAdvance;
	isAudienceLost: true | undefined;
}> {
	const { job, hop } = input;
	const { audience } = job;
	if (hop.engagementPass === undefined) {
		const page = await ctx.runQuery(internal.campaigns.audienceResolution.resolveRecipientPage, {
			audience,
			cursor: job.cursor,
			...(hop.pageSize === undefined ? {} : { numItems: hop.pageSize }),
		});
		const { recipients, nextCursor, pageCandidates, isAudienceLost } = page;
		return { recipients, advance: { nextCursor, pageCandidates }, isAudienceLost };
	}

	let pass = hop.engagementPass;
	let cursor = job.cursor;
	let pageCandidates = 0;
	for (let reads = 1; ; reads += 1) {
		const page = await ctx.runQuery(internal.campaigns.audienceResolution.resolveRecipientPage, {
			audience,
			cursor,
			numItems: ENGAGEMENT_PASS_PAGE_SIZE,
			engagement: { campaignId: job.campaignId, pass, walkStartedAt: job.startedAt },
		});
		const { recipients, advance } = takeOrderedPage({
			pass,
			cursor,
			// A contact of the other A/B phase never gets a row from this walk.
			recipients: page.recipients.filter((recipient) => input.isInPhase(recipient._id)),
			page,
			limit: hop.pageSize ?? SEND_PAGE_SIZE,
		});
		pageCandidates += advance.pageCandidates;
		if (
			recipients.length > 0 ||
			advance.nextCursor === null ||
			reads === ENGAGEMENT_PASS_READS_PER_HOP
		) {
			return {
				recipients,
				advance: { ...advance, pageCandidates },
				isAudienceLost: page.isAudienceLost,
			};
		}
		pass = advance.engagementPass;
		cursor = advance.nextCursor;
	}
}
