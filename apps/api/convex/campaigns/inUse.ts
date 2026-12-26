/**
 * Refuse to delete what a campaign that is going out still needs: its email
 * template, the topic or segment it is sent to, what that segment filters on,
 * or its sending domain.
 *
 * A send reads all of these again for every page it walks, over days when the
 * campaign is paced, so losing one mid-way would leave the recipients still
 * waiting without the email. A scheduled campaign needs them at its start.
 *
 * Call it in the mutation a person's delete goes through, in the same
 * transaction as the delete. Not in the workspace deletion's steps: a running
 * campaign must never block that.
 */

import type { Doc } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { throwInvalidState } from '../_utils/errors';

type GoingOut = 'sending' | 'scheduled';

/** The refusal for one status: the English sentence and its catalog key, which takes `{name}`. */
interface InUseCopy {
	readonly message: (campaign: string) => string;
	readonly messageKey: string;
}

/** Throw, naming the campaign, while a sending or scheduled one `needs` the object. */
export async function refuseWhileCampaignNeeds(
	ctx: MutationCtx,
	args: {
		readonly needs: (campaign: Doc<'campaigns'>) => boolean | Promise<boolean>;
		/** The machine-readable reason in the error's data. */
		readonly reason: string;
		readonly copy: Readonly<Record<GoingOut, InUseCopy>>;
	}
): Promise<void> {
	for (const status of ['sending', 'scheduled'] as const) {
		// bounded: campaigns going out or waiting for their start. Read to the end,
		// because a campaign past a cap would lose the object unnoticed.
		const campaigns = ctx.db
			.query('campaigns')
			.withIndex('by_deleted_at_and_status_and_updated_at', (q) =>
				q.eq('deletedAt', undefined).eq('status', status)
			);
		for await (const campaign of campaigns) {
			if (!(await args.needs(campaign))) continue;
			const copy = args.copy[status];
			throwInvalidState(copy.message(campaign.name), {
				reason: args.reason,
				campaignId: campaign._id,
				messageKey: copy.messageKey,
				messageParams: { name: campaign.name },
			});
		}
	}
}

/** The copy for a topic, segment, contact field or sending domain; `noun` starts mid-sentence. */
export function inUseCopy(
	key: 'topic' | 'segment' | 'property' | 'domain',
	noun: string
): Readonly<Record<GoingOut, InUseCopy>> {
	return {
		sending: {
			message: (campaign) =>
				`The campaign "${campaign}" is still sending and needs ${noun}. You can delete it once the campaign has finished.`,
			messageKey: `shared.campaignInUse.${key}.sending`,
		},
		scheduled: {
			message: (campaign) =>
				`The campaign "${campaign}" is scheduled and needs ${noun}. Unschedule the campaign first, then try again.`,
			messageKey: `shared.campaignInUse.${key}.scheduled`,
		},
	};
}
