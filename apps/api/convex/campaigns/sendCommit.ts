/**
 * Campaign send preparation commit (module) — the ONE write of
 * `startCampaignSend` (`campaigns/send.ts`).
 *
 * The orchestrator action reads the campaign and its template, runs the
 * content scan (with the Safe Browsing lookup, an external call) and composes
 * the archive copy. Everything it decided is then written here, in a single
 * transaction:
 *
 *   - `scheduled → sending` on the scheduler-tick path;
 *   - a blocked or suspicious verdict: the scan row and `→ draft` (with the
 *     block reason) or `→ pending_review`;
 *   - a clean verdict: the template versions captured for the send (Variant
 *     B's too in a content test), the archive snapshot, the frozen segment,
 *     the send job and the first walker hop.
 *
 * Either all of it lands or none of it does, so a failure part-way never
 * leaves a campaign in `sending` with no job, a version row for a send that
 * never started, or a job without its walker hop.
 *
 * The commit re-checks what the action read, because the scan can take long
 * enough for the campaign to move: the fire-time guards, the status the action
 * saw, the pre-flight, whether this send was already prepared by another hop,
 * and that the scanned subject, HTML and text body of every version are still
 * the ones on the campaign. A moved campaign is skipped. Changed content is
 * never sent on a stale verdict: the commit writes nothing and schedules a
 * fresh start, which scans the new content.
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import type { Doc } from '../_generated/dataModel';
import { internalMutation } from '../lib/writeFence';
import { getLive } from '../lib/softDelete';
import type { GmailPromotion } from '../lib/validators/campaigns';
import { contentScanResultsFields } from '../schema/delivery';
import { assertTransitioned, transitionCampaign } from './lifecycle';
import { validateReadyToSend } from './preflight';
import { captureTemplateVersion } from '../emailTemplates/versions';
import { writeArchiveSnapshot } from './archiveQueries';
import { freezeAudience } from './sendQueries';
import { openSendJob, readSendJob } from './sendJob';
import {
	campaignVersions,
	classifyStartSendSkip,
	isSendPrepared,
	resolveVariantBSource,
	type CampaignVersion,
} from './sendPlanning';
import { resolveAbFanout, testFractionForSplit } from './sendVariantSplit';
import { scheduleNextHop } from './sendWalkChain';

const LIFECYCLE_USER_SCHEDULER_TICK = 'system:scheduler_tick';
const LIFECYCLE_USER_CONTENT_SCAN = 'system:content_scan';
const LIFECYCLE_USER_ORCHESTRATOR = 'system:orchestrator';

/** The subject the scan reads: the campaign's override, else the template's. */
export function scannedSubject(
	campaign: Pick<Doc<'campaigns'>, 'subject'>,
	template: Pick<Doc<'emailTemplates'>, 'subject'>
): string {
	return campaign.subject ?? template.subject;
}

/**
 * SHA-256 over one version's scanned subject, HTML, translations, Gmail
 * promotion and text body. The action sends it with its verdict and the commit recomputes it
 * from the rows it reads, so any of them edited during the scan is caught
 * without shipping the HTML twice.
 */
async function scannedContentDigest(
	subject: string,
	htmlContent: string,
	htmlTranslations?: string,
	gmailPromotion?: GmailPromotion,
	plainTextContent?: string
): Promise<string> {
	// NUL separator so ('a', 'bc') and ('ab', 'c') cannot digest alike. A
	// column the email leaves empty adds nothing.
	const translated = htmlTranslations ? `\u0000${htmlTranslations}` : '';
	const promoted = gmailPromotion
		? `\u0000${[gmailPromotion.description, gmailPromotion.discountCode, gmailPromotion.image?.link].join('\u0000')}`
		: '';
	// Labelled, so the same characters in another column digest differently.
	const text = plainTextContent ? `\u0000text\u0000${plainTextContent}` : '';
	const bytes = new TextEncoder().encode(
		`${subject}\u0000${htmlContent}${translated}${promoted}${text}`
	);
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The digest of everything the scan judged: one per version the campaign can
 * send, so an edit of variant B counts like one of variant A.
 */
export async function campaignContentDigest(
	campaign: Pick<Doc<'campaigns'>, 'gmailPromotion'>,
	versions: readonly CampaignVersion[]
): Promise<string> {
	const digests = await Promise.all(
		versions.map(({ template, subject }) =>
			scannedContentDigest(
				subject ?? template.subject,
				template.htmlContent ?? '',
				template.htmlTranslations,
				campaign.gmailPromotion,
				template.plainTextContent
			)
		)
	);
	return digests.join(':');
}

const scanVerdictValidator = v.object({
	score: contentScanResultsFields.score,
	level: contentScanResultsFields.level,
	flags: contentScanResultsFields.flags,
});

const archiveSnapshotValidator = v.object({
	archiveToken: v.string(),
	archiveHtmlContent: v.string(),
	archiveSubject: v.string(),
});

/** Outcome of one commit, mapped onto the orchestrator's result by the action. */
export type PreparationCommit =
	| { kind: 'committed'; outcome: 'prepared' | 'blocked' | 'held' }
	| { kind: 'skipped'; reason: string }
	| { kind: 'rescan'; reason: string };

export const commitPreparation = internalMutation({
	args: {
		campaignId: v.id('campaigns'),
		/** What the action read before its scan. */
		read: v.object({
			status: v.union(v.literal('scheduled'), v.literal('sending')),
			templateId: v.id('emailTemplates'),
			contentDigest: v.string(),
		}),
		verdict: v.union(
			v.object({
				kind: v.literal('proceed'),
				// Absent when the campaign does not archive or SITE_URL is unset.
				archive: v.optional(archiveSnapshotValidator),
			}),
			v.object({
				kind: v.literal('blocked'),
				contentBlockReason: v.string(),
				scan: scanVerdictValidator,
			}),
			v.object({ kind: v.literal('held'), scan: scanVerdictValidator })
		),
	},
	handler: async (ctx, args): Promise<PreparationCommit> => {
		const now = Date.now();
		const { campaignId, read, verdict } = args;

		const campaign = await getLive(ctx, campaignId);
		if (!campaign) return { kind: 'skipped', reason: 'Campaign was deleted' };
		const guardSkip = classifyStartSendSkip(campaign, now);
		if (guardSkip !== undefined) return { kind: 'skipped', reason: guardSkip };
		if (campaign.status !== read.status) {
			return { kind: 'skipped', reason: 'Campaign status changed during preparation' };
		}
		if (isSendPrepared(campaign, await readSendJob(ctx, campaignId))) {
			return { kind: 'skipped', reason: 'Campaign send is already prepared' };
		}
		// The mail-server check is the start gate's (scheduled) or the send
		// mutation's (send now) to make, before this point: refused here, a
		// campaign already `sending` would have no send job and nothing to resume it.
		const preflight = await validateReadyToSend(ctx, campaign, {
			checkCapacity: false,
			checkMailServer: false,
		});
		if (!preflight.ok) {
			return { kind: 'skipped', reason: `Pre-flight failed: ${preflight.message}` };
		}

		const template =
			campaign.emailTemplateId === read.templateId ? await getLive(ctx, read.templateId) : null;
		// A content test sends Variant B's template too. Pre-flight refused a
		// campaign whose Variant B is gone.
		const variantBSource = resolveVariantBSource(campaign).templateId;
		const variantBId = variantBSource ? ctx.db.normalizeId('emailTemplates', variantBSource) : null;
		const variantB = variantBId ? await getLive(ctx, variantBId) : null;
		if (
			!template?.htmlContent ||
			(await campaignContentDigest(campaign, campaignVersions(campaign, template, variantB))) !==
				read.contentDigest
		) {
			await ctx.scheduler.runAfter(0, internal.campaigns.send.startCampaignSend, { campaignId });
			return {
				kind: 'rescan',
				reason: 'Campaign content changed during the content scan; scanning again',
			};
		}

		if (campaign.status === 'scheduled') {
			const started = await transitionCampaign(
				ctx,
				campaignId,
				{ to: 'sending', at: now },
				LIFECYCLE_USER_SCHEDULER_TICK
			);
			assertTransitioned(started, 'start');
		}

		if (verdict.kind !== 'proceed') {
			await ctx.db.insert('contentScanResults', {
				resourceType: 'campaign',
				resourceId: campaignId,
				...verdict.scan,
				scannedAt: now,
			});
			const outcome = await transitionCampaign(
				ctx,
				campaignId,
				verdict.kind === 'blocked'
					? { to: 'draft', at: now, contentBlockReason: verdict.contentBlockReason }
					: { to: 'pending_review', at: now },
				LIFECYCLE_USER_CONTENT_SCAN
			);
			assertTransitioned(outcome, verdict.kind === 'blocked' ? 'block' : 'hold');
			return { kind: 'committed', outcome: verdict.kind };
		}

		// Past the content-scan gate only, so a blocked or held campaign leaves no
		// "sent" snapshot. Deduplicated and capped by the versions module.
		await captureTemplateVersion(ctx, {
			template,
			trigger: 'send',
			userId: LIFECYCLE_USER_ORCHESTRATOR,
		});
		if (verdict.archive) {
			await writeArchiveSnapshot(ctx, campaignId, verdict.archive, now);
		} else if (campaign.archiveToken !== undefined) {
			// The token records that THIS send archives (`isArchivePublic`), so one
			// left by an earlier start of the campaign must not publish its copy.
			await ctx.db.patch(campaignId, {
				archiveToken: undefined,
				archiveHtmlContent: undefined,
				archiveSubject: undefined,
			});
		}
		// Freeze the segment so this send, and an A/B winner phase after it,
		// resolve the exact Segment it targeted even if the Segment is edited.
		const audience = await freezeAudience(ctx, campaignId);
		if (!audience) throw new Error('Campaign has no audience');

		// Read after `→ sending`: on the scheduler-tick path that transition is
		// what moves an A/B campaign's test into `testing`.
		const sending = await ctx.db.get(campaignId);
		const abFanout = sending ? resolveAbFanout(sending) : null;
		// Variant B's history records what went out the same way.
		if (abFanout && variantB && variantB._id !== template._id) {
			await captureTemplateVersion(ctx, {
				template: variantB,
				trigger: 'send',
				userId: LIFECYCLE_USER_ORCHESTRATOR,
			});
		}
		const jobId = await openSendJob(ctx, {
			campaignId,
			audience,
			now,
			...(abFanout
				? {
						variantMode: 'ab_test' as const,
						testFraction: testFractionForSplit(abFanout.config.splitPercentage),
						splitPercentage: abFanout.config.splitPercentage,
					}
				: { variantMode: 'plain' as const }),
		});
		await scheduleNextHop(ctx, (await ctx.db.get(jobId))!);
		return { kind: 'committed', outcome: 'prepared' };
	},
});
