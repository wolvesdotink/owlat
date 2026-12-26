/**
 * Gmail promotion (module): the offer a campaign shows on its preview in
 * Gmail's Promotions tab, and the markup its mail carries for it.
 *
 * The stored email belongs to a template that other campaigns may use, so the
 * markup never goes into it. A send, its seed copies and a test get it when they
 * are composed (`delivery/sendComposition`), whatever language or A/B variant
 * they carry. The public archive page goes without: no browser shows it, and a
 * code meant for the inbox would stand in the source of a public page.
 *
 * Its link is not tracked. Google's pages say nothing about redirects, and a
 * tracked link differs per recipient while the markup is the same for all, so
 * that whatever Gmail fetches ahead of a reader cannot count as a click.
 */

import { v } from 'convex/values';
import { gmailAnnotationsScript } from '@owlat/email-renderer/gmail-annotations';
import {
	gmailPromotionImageProblem,
	gmailPromotionIssue,
	type GmailImageProblem,
	type GmailPromotionProblem,
} from '@owlat/shared/gmailPromotion';
import { internal } from '../_generated/api';
import { internalQuery, type ActionCtx, type QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { throwInvalidInput } from '../_utils/errors';
import { isChatAttachment } from '../chat/attachmentAccess';
import { isValidTimeZone, toOffsetDateTime } from '../lib/emailHelpers';
import { getInstanceSettings } from '../lib/instanceSettings';
import { logWarn } from '../lib/runtimeLog';
import { getLive } from '../lib/softDelete';
import { gmailPromotionValidator, type GmailPromotion } from '../lib/validators/campaigns';
import { campaignsMutation, campaignsQuery } from './_helpers';
import { requireDraftCampaign } from './guards';

const PROBLEM_MESSAGES: Record<GmailPromotionProblem, string> = {
	empty: 'Add a discount, a code or an image, or remove the Gmail promotion',
	mergeVariable:
		'A Gmail promotion is the same for every recipient, so it cannot contain {{variables}}',
	descriptionTooLong: 'The discount can be at most 45 characters',
	invalidCode: 'The discount code must be 4 to 20 characters from A-Z and 0-9',
	invalidDate: 'The start or end of the offer is not a valid date',
	endsBeforeStart: 'The offer must end after it starts',
	linkMissing: 'Add the page the image opens',
	invalidLink: 'The link must be a full https:// address',
	linkTooLong: 'The link can be at most 1000 characters',
};

const IMAGE_MESSAGES: Record<GmailImageProblem, string> = {
	notHttps: 'Gmail only loads images from an https:// address',
	format: 'The image must be a PNG or JPEG',
	unknownSize: 'The size of this image is unknown. Upload it again',
	ratio: 'The image must be about 1.91 times as wide as it is high, such as 1200 x 628',
};

/** A library picture as an email shows it, or null once it is gone. */
async function loadPicture(ctx: Pick<QueryCtx, 'db'>, assetId: Id<'mediaAssets'> | undefined) {
	const asset = assetId ? await ctx.db.get(assetId) : null;
	if (!asset || isChatAttachment(asset)) return null;
	const { url, mimeType, width, height } = asset.emailCopy ?? asset;
	return { url, problem: gmailPromotionImageProblem({ url, mimeType, width, height }) };
}

/**
 * The brand kit's logo, when Gmail would load it. Google asks for https and
 * names no shape, so only the format and the address count.
 */
async function loadLogoUrl(ctx: Pick<QueryCtx, 'db'>): Promise<string | undefined> {
	const kit = (await getInstanceSettings(ctx.db))?.brandKit;
	const logo = await loadPicture(ctx, kit?.logoMediaAssetId);
	const isUsable = logo && logo.problem !== 'notHttps' && logo.problem !== 'format';
	return isUsable ? logo.url : undefined;
}

/** The promotion with blanks dropped, or a refusal naming the field at fault. */
async function checkedPromotion(
	ctx: Pick<QueryCtx, 'db'>,
	input: GmailPromotion
): Promise<GmailPromotion> {
	const description = input.description?.trim().replace(/\s+/g, ' ') || undefined;
	const discountCode = input.discountCode?.trim() || undefined;
	const imageLink = input.image?.link.trim();
	const { startsAt, endsAt, timeZone, image } = input;

	const issue = gmailPromotionIssue(
		{ description, discountCode, startsAt, endsAt, imageLink },
		image !== undefined
	);
	if (issue) throwInvalidInput(PROBLEM_MESSAGES[issue.problem], { field: issue.field });
	if (!isValidTimeZone(timeZone)) {
		throwInvalidInput('Unknown time zone', { field: 'timeZone' });
	}
	if (image) {
		const picture = await loadPicture(ctx, image.mediaAssetId);
		if (!picture) {
			throwInvalidInput('The image is not in the media library', { field: 'image' });
		}
		if (picture.problem) throwInvalidInput(IMAGE_MESSAGES[picture.problem], { field: 'image' });
	}
	return {
		...(description ? { description } : {}),
		...(discountCode ? { discountCode } : {}),
		...(startsAt !== undefined ? { startsAt } : {}),
		...(endsAt !== undefined ? { endsAt } : {}),
		timeZone,
		...(image && imageLink ? { image: { mediaAssetId: image.mediaAssetId, link: imageLink } } : {}),
	};
}

// all-members: every member may manage campaigns, and the picture and the logo
// are in the library every member reads.
export const get = campaignsQuery({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, args) => {
		const campaign = await getLive(ctx, args.campaignId);
		if (!campaign) return null;
		const promotion = campaign.gmailPromotion ?? null;
		return {
			promotion,
			/** Null without a picture, and when the picture has left the library. */
			image: await loadPicture(ctx, promotion?.image?.mediaAssetId),
			logoUrl: (await loadLogoUrl(ctx)) ?? null,
		};
	},
});

// all-members: a picture of the shared library, and whether Gmail would show it.
export const checkImage = campaignsQuery({
	args: { mediaAssetId: v.id('mediaAssets') },
	handler: async (ctx, args) => await loadPicture(ctx, args.mediaAssetId),
});

/** Set the promotion, or remove it with `null`. */
export const update = campaignsMutation({
	args: {
		campaignId: v.id('campaigns'),
		promotion: v.union(gmailPromotionValidator, v.null()),
	},
	handler: async (ctx, args, session) => {
		// authz: requireDraftCampaign enforces campaigns:manage
		await requireDraftCampaign(ctx, session, args.campaignId, 'edit campaigns');
		await ctx.db.patch(args.campaignId, {
			gmailPromotion: args.promotion ? await checkedPromotion(ctx, args.promotion) : undefined,
			updatedAt: Date.now(),
		});
		return args.campaignId;
	},
});

/**
 * The markup for the head of this campaign's mail, or null without a promotion.
 * A picture deleted since is left out and the rest of the offer still goes.
 */
export const getMarkup = internalQuery({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, args): Promise<string | null> => {
		const promotion = (await ctx.db.get(args.campaignId))?.gmailPromotion;
		if (!promotion) return null;
		const { description, discountCode, startsAt, endsAt, timeZone, image } = promotion;
		const picture = await loadPicture(ctx, image?.mediaAssetId);
		const hasPicture = image !== undefined && picture !== null && picture.problem === null;
		if (!description && !discountCode && !hasPicture) return null;
		const hasOffer = Boolean(description || discountCode || endsAt !== undefined);
		const markup = gmailAnnotationsScript(
			{
				logo: await loadLogoUrl(ctx),
				...(hasOffer && {
					discountOffer: {
						description,
						discountCode,
						...(startsAt !== undefined && {
							availabilityStarts: toOffsetDateTime(startsAt, timeZone),
						}),
						...(endsAt !== undefined && { availabilityEnds: toOffsetDateTime(endsAt, timeZone) }),
					},
				}),
				...(hasPicture && { promotionCards: [{ image: picture.url, url: image.link }] }),
			},
			(message) => logWarn(message)
		);
		return markup || null;
	},
});

/** `getMarkup` for an action that has the campaign: most have no promotion to ask for. */
export async function loadPromotionMarkup(
	ctx: Pick<ActionCtx, 'runQuery'>,
	campaign: Pick<Doc<'campaigns'>, '_id' | 'gmailPromotion'>
): Promise<string | undefined> {
	if (!campaign.gmailPromotion) return undefined;
	const markup: string | null = await ctx.runQuery(internal.campaigns.gmailPromotion.getMarkup, {
		campaignId: campaign._id,
	});
	return markup ?? undefined;
}
