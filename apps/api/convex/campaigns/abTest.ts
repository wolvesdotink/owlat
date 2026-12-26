import { v } from 'convex/values';
import { campaignsQuery, campaignsMutation } from './_helpers';
import { internalAction, internalQuery } from '../_generated/server';
import type { QueryCtx } from '../_generated/server';
import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import { hasPermission, requirePermission } from '../lib/sessionOrganization';
import { requireDraftCampaign } from './guards';
import { throwInvalidState, throwInvalidInput } from '../_utils/errors';
import { abVariantValidator } from '../lib/literalValidators';
import {
	CAMPAIGN_REPORT_SEND_SCAN_LIMIT,
	type CampaignCounters,
} from '../delivery/campaignReportReads';
import { abVariantCounts } from '../delivery/sendLifecycle/abVariantStats';
import { hasClicked, hasOpened, hasReachedDelivered } from '../delivery/sendEngagement';
import { getLiveOrThrow } from '../lib/softDelete';
import { SENDING_HOLD_RECHECK_MS } from '../workspaces/abuseGate';
import { activeSendPause, hasQueuedMail } from './pauseGuard';
import { readSendJob } from './sendJob';
import { summarizeCampaignStats } from './statShards';

/** One variant's numbers in the report's A/B fold-in. */
interface AbVariantStats {
	sent: number;
	delivered: number;
	opened: number;
	clicked: number;
	openRate: number;
	clickRate: number;
	/** How many of the variant's first sends were counted; `null` when all of them were. */
	sampleSize: number | null;
}

/**
 * `delivered` is at least `opened` and at least `clicked`, so the rates never
 * exceed 100%.
 */
function withRates(
	counts: { sent: number; delivered: number; opened: number; clicked: number },
	sampleSize: number | null
): AbVariantStats {
	const { delivered, opened, clicked } = counts;
	return {
		...counts,
		openRate: delivered > 0 ? (opened / delivered) * 100 : 0,
		clickRate: delivered > 0 ? (clicked / delivered) * 100 : 0,
		sampleSize,
	};
}

/** Whether `campaign_stats_sent` counted this send, so that rows and counters agree. */
function hasGoneOut(send: Doc<'emailSends'>): boolean {
	if (send.status === 'queued' || send.status === 'cancelled') return false;
	if (send.status !== 'failed') return true;
	return send.sentAt !== undefined || send.errorCode === 'ambiguous_post_data';
}

/**
 * Per-variant A/B counts from a variant's `emailSends` rows. delivered, opened
 * and clicked use the same `delivery/sendEngagement` predicates as the main
 * campaign report, so the rate denominator is "ever reached delivered".
 */
function countAbVariant(sends: ReadonlyArray<Doc<'emailSends'>>) {
	return {
		sent: sends.filter(hasGoneOut).length,
		delivered: sends.filter(hasReachedDelivered).length,
		opened: sends.filter(hasOpened).length,
		clicked: sends.filter(hasClicked).length,
	};
}

/**
 * One variant's numbers from its counters. A campaign whose mail started before
 * the variants had counters has too few in them, and then both variants together
 * have fewer sent than the campaign. Its rows are counted instead
 * (`by_campaign_and_variant`), and when one query cannot read them all, its first
 * sends stand in and `sampleSize` says so.
 */
async function loadAbVariantStats(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>,
	counters: CampaignCounters,
	variant: 'A' | 'B'
): Promise<AbVariantStats> {
	const { statsSent, statsVariantASent, statsVariantBSent } = counters;
	if (statsSent > 0 && statsVariantASent + statsVariantBSent === statsSent) {
		const counted = abVariantCounts(counters, variant);
		// An open or a click is delivery evidence too, as in the rows.
		const delivered = Math.max(counted.delivered, counted.opened, counted.clicked);
		return withRates({ ...counted, delivered }, null);
	}
	const sends = await ctx.db
		.query('emailSends')
		.withIndex('by_campaign_and_variant', (q) =>
			q.eq('campaignId', campaignId).eq('abVariant', variant)
		)
		.take(CAMPAIGN_REPORT_SEND_SCAN_LIMIT + 1);
	if (sends.length <= CAMPAIGN_REPORT_SEND_SCAN_LIMIT) {
		return withRates(countAbVariant(sends), null);
	}
	const first = sends.slice(0, CAMPAIGN_REPORT_SEND_SCAN_LIMIT);
	// Before the first mail goes out, 0 sent is the whole truth.
	return withRates(countAbVariant(first), statsSent > 0 ? CAMPAIGN_REPORT_SEND_SCAN_LIMIT : null);
}

/**
 * Both variants' numbers. Single source of truth behind the `getABTestStats`
 * query and the automatic winner, so the two stay in one place.
 */
async function loadAbTestStats(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>
): Promise<{ variantA: AbVariantStats; variantB: AbVariantStats }> {
	const counters = await summarizeCampaignStats(ctx.db, campaignId);
	const [variantA, variantB] = await Promise.all([
		loadAbVariantStats(ctx, campaignId, counters, 'A'),
		loadAbVariantStats(ctx, campaignId, counters, 'B'),
	]);
	return { variantA, variantB };
}

// Mutation to enable A/B testing on a campaign. Auth + validation shell;
// the **AB test lifecycle (module)** owns the patch + audit-log effect.
export const enableABTest = campaignsMutation({
	args: {
		campaignId: v.id('campaigns'),
		testType: v.union(v.literal('subject'), v.literal('content')),
		variantBSubject: v.optional(v.string()),
		variantBTemplateId: v.optional(v.id('emailTemplates')),
		splitPercentage: v.number(), // 10-50
		winnerCriteria: v.union(v.literal('open_rate'), v.literal('click_rate'), v.literal('manual')),
		testDuration: v.optional(v.number()), // Hours
	},
	handler: async (ctx, args, session) => {
		// authz: requireDraftCampaign enforces campaigns:manage
		await requireDraftCampaign(
			ctx,
			session,
			args.campaignId,
			'enable A/B testing',
			'A/B testing can only be enabled on draft campaigns'
		);

		// Validate split percentage
		if (args.splitPercentage < 10 || args.splitPercentage > 50) {
			throwInvalidInput('Split percentage must be between 10 and 50');
		}

		// Validate test type requirements
		if (args.testType === 'subject' && !args.variantBSubject) {
			throwInvalidInput('Variant B subject is required for subject tests');
		}

		if (args.testType === 'content' && !args.variantBTemplateId) {
			throwInvalidInput('Variant B template is required for content tests');
		}

		// If content test, verify template exists
		if (args.testType === 'content' && args.variantBTemplateId) {
			await getLiveOrThrow(ctx, args.variantBTemplateId, 'Variant B template');
		}

		const abTestConfig: {
			testType: 'subject' | 'content';
			splitPercentage: number;
			winnerCriteria: 'open_rate' | 'click_rate' | 'manual';
			variantBSubject?: string;
			variantBTemplateId?: string;
			testDuration?: number;
		} = {
			testType: args.testType,
			splitPercentage: args.splitPercentage,
			winnerCriteria: args.winnerCriteria,
		};

		if (args.testType === 'subject') {
			abTestConfig.variantBSubject = args.variantBSubject;
		} else {
			abTestConfig.variantBTemplateId = args.variantBTemplateId as string;
		}

		if (args.winnerCriteria !== 'manual' && args.testDuration) {
			abTestConfig.testDuration = args.testDuration;
		}

		const outcome = await ctx.runMutation(internal.campaigns.abTestLifecycle.transition, {
			campaignId: args.campaignId,
			input: { to: 'pending', at: Date.now(), config: abTestConfig },
			userId: session.userId,
		});

		if (!outcome.ok) {
			throwInvalidState(`Cannot enable AB test: ${outcome.reason}`);
		}

		return args.campaignId;
	},
});

// Mutation to disable A/B testing on a campaign. Resets the full AB test
// state via the lifecycle's `→ none` transition.
export const disableABTest = campaignsMutation({
	args: {
		campaignId: v.id('campaigns'),
	},
	handler: async (ctx, args, session) => {
		// authz: requireDraftCampaign enforces campaigns:manage
		await requireDraftCampaign(
			ctx,
			session,
			args.campaignId,
			'disable A/B testing',
			'A/B testing can only be disabled on draft campaigns'
		);

		const outcome = await ctx.runMutation(internal.campaigns.abTestLifecycle.transition, {
			campaignId: args.campaignId,
			input: { to: 'none', at: Date.now() },
			userId: session.userId,
		});

		if (!outcome.ok) {
			throwInvalidState(`Cannot disable AB test: ${outcome.reason}`);
		}

		return args.campaignId;
	},
});

/**
 * Whether the test group is still being mailed: over several days, or on hold.
 * A winner picked now would restart the walk for the rest of the audience, and
 * the part of the test group it had not reached would never be mailed. Test
 * mail that a pause keeps in the queue has nobody's answer yet, so picking a
 * winner waits for it too.
 */
async function isTestGroupUnfinished(ctx: QueryCtx, campaign: Doc<'campaigns'>): Promise<boolean> {
	if ((await readSendJob(ctx, campaign._id))?.phase === 'resolving') return true;
	return activeSendPause(campaign) !== null && (await hasQueuedMail(ctx, campaign._id));
}

// Mutation to declare A/B test winner (for manual selection or auto-triggered).
export const declareABTestWinner = campaignsMutation({
	args: {
		campaignId: v.id('campaigns'),
		winner: abVariantValidator,
	},
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'campaigns:manage'),
			'Only owners and admins can declare A/B test winners'
		);

		const campaign = await getLiveOrThrow(ctx, args.campaignId, 'Campaign');

		if (!campaign.isABTest) {
			throwInvalidState('Campaign is not an A/B test');
		}

		if (campaign.abTestStatus !== 'testing') {
			throwInvalidState('A/B test is not in testing phase');
		}
		if (campaign.sendCancel) {
			throwInvalidState('The rest of the campaign was cancelled, so there is no winner to send');
		}

		if (await isTestGroupUnfinished(ctx, campaign)) {
			throwInvalidState(
				'The test group has not been mailed completely yet. Pick a winner once it has.'
			);
		}

		const outcome = await ctx.runMutation(internal.campaigns.abTestLifecycle.transition, {
			campaignId: args.campaignId,
			input: { to: 'winner_selected', at: Date.now(), winner: args.winner },
			userId: session.userId,
		});

		if (!outcome.ok) {
			throwInvalidState(`Cannot declare AB test winner: ${outcome.reason}`);
		}

		return args.campaignId;
	},
});

// Internal inputs for automatic winner selection: current AB status, the
// configured criterion, and both variants' timestamp-based stats.
export const getAbTestWinnerInputs = internalQuery({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, args) => {
		const campaign = await ctx.db.get(args.campaignId);
		if (!campaign || !campaign.isABTest) return null;
		// Nobody is left to get the winner once the rest was cancelled.
		if (campaign.sendCancel) return null;

		// The same load as getABTestStats, so the winner decision can't drift from
		// the report.
		const { variantA, variantB } = await loadAbTestStats(ctx, args.campaignId);

		return {
			abTestStatus: campaign.abTestStatus ?? null,
			isTestGroupUnfinished: await isTestGroupUnfinished(ctx, campaign),
			winnerCriteria: campaign.abTestConfig?.winnerCriteria ?? 'manual',
			variantA,
			variantB,
		};
	},
});

// Scheduled `testDuration` hours after the test cohort ships (enqueued by the
// AB-test lifecycle's `schedule_auto_winner` effect on `→ testing`). Picks the
// winning variant by the configured criterion and declares it, which fires the
// remainder send. THIS is what guarantees the held-back 40–60% of the audience
// actually receives the campaign for `open_rate`/`click_rate` tests — before it
// existed, those campaigns sat in `testing` forever.
export const autoDeclareWinner = internalAction({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, args): Promise<{ skipped: boolean; winner?: 'A' | 'B' }> => {
		const data = await ctx.runQuery(internal.campaigns.abTest.getAbTestWinnerInputs, {
			campaignId: args.campaignId,
		});

		// Only act while still in `testing` — a manual winner or a disable may
		// have already resolved it. Idempotent and safe to re-run.
		if (!data || data.abTestStatus !== 'testing') return { skipped: true };

		// Ask again later. A hold that outlasts the delivery deadline closes the
		// walk too, and then the winner still goes to the rest of the audience.
		if (data.isTestGroupUnfinished) {
			await ctx.scheduler.runAfter(
				SENDING_HOLD_RECHECK_MS,
				internal.campaigns.abTest.autoDeclareWinner,
				args
			);
			return { skipped: true };
		}

		// Pick by the configured criterion. On a tie — including the common
		// no-engagement-data case — default to variant A so the remainder
		// audience is ALWAYS sent rather than stranded in `testing`.
		const metric = data.winnerCriteria === 'click_rate' ? 'clickRate' : 'openRate';
		const winner: 'A' | 'B' = data.variantB[metric] > data.variantA[metric] ? 'B' : 'A';

		const outcome = await ctx.runMutation(internal.campaigns.abTestLifecycle.transition, {
			campaignId: args.campaignId,
			input: { to: 'winner_selected', at: Date.now(), winner },
			userId: 'system:auto_winner',
		});

		return outcome.ok ? { skipped: false, winner } : { skipped: true };
	},
});

// Query to get A/B test stats for a campaign
// all-members: every member may manage and send campaigns (campaigns:manage
// includes editors), so the A/B results of one are theirs to read.
export const getABTestStats = campaignsQuery({
	args: {
		campaignId: v.id('campaigns'),
	},
	handler: async (ctx, args) => {
		const campaign = await getLiveOrThrow(ctx, args.campaignId, 'Campaign');

		if (!campaign.isABTest) {
			return null;
		}

		const { variantA, variantB } = await loadAbTestStats(ctx, args.campaignId);

		return {
			status: campaign.abTestStatus,
			winner: campaign.abWinner,
			winnerSelectedAt: campaign.abWinnerSelectedAt,
			config: campaign.abTestConfig ?? null,
			variantA,
			variantB,
		};
	},
});
