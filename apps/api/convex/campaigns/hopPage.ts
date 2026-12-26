import type { DestinationProviderKey } from '@owlat/shared/deliverabilityRouting';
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
import { lookUpProviders } from './providerLookup';
import { addProviderMail, domainOf, type ProviderMail } from './providerRoom';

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
	/** The day's mail per provider with this page, while a provider is narrowed. */
	providerMail?: ProviderMail;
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
	let heldBack = job.heldBack;
	let pageCandidates = 0;
	for (let reads = 1; ; reads += 1) {
		const page = await ctx.runQuery(internal.campaigns.audienceResolution.resolveRecipientPage, {
			audience,
			cursor,
			numItems: ENGAGEMENT_PASS_PAGE_SIZE,
			engagement: { campaignId: job.campaignId, pass, walkStartedAt: job.startedAt },
		});
		// A contact of the other A/B phase never gets a row from this walk.
		const offered = page.recipients.filter((recipient) => input.isInPhase(recipient._id));
		const providers = hop.providers && {
			room: hop.providers.room,
			of: await providerLookup(ctx, offered),
		};
		const { recipients, advance } = takeOrderedPage({
			pass,
			cursor,
			recipients: offered,
			page,
			limit: hop.pageSize ?? SEND_PAGE_SIZE,
			...(providers ? { providers } : {}),
			heldBack,
		});
		pageCandidates += advance.pageCandidates;
		if (
			recipients.length > 0 ||
			advance.nextCursor === null ||
			advance.heldBack === 'pass_over' ||
			reads === ENGAGEMENT_PASS_READS_PER_HOP
		) {
			return {
				recipients,
				advance: { ...advance, pageCandidates },
				isAudienceLost: page.isAudienceLost,
				...(hop.providers && providers
					? { providerMail: addProviderMail(hop.providers.mail, recipients.map(providers.of)) }
					: {}),
			};
		}
		pass = advance.engagementPass;
		cursor = advance.nextCursor;
		heldBack = advance.heldBack;
	}
}

async function providerLookup(ctx: ActionCtx, recipients: readonly CampaignRecipient[]) {
	const providers = await lookUpProviders(
		ctx,
		recipients.map(({ email }) => domainOf(email))
	);
	return ({ email }: CampaignRecipient): DestinationProviderKey =>
		providers.get(domainOf(email)) ?? 'other';
}
