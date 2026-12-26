'use node';

import { v } from 'convex/values';
import { internalAction } from '../_generated/server';
import { internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import { SEND_PAGE_SIZE } from './audienceCandidates';
import { getOptional } from '../lib/env';
import {
	bucketPageRecipients,
	campaignVersions,
	classifyContentScan,
	classifyStartSendSkip,
	isSendPrepared,
	makeVariantBucketer,
	resolveVariantBSource,
	type CampaignSendResult,
	type WinnerRemainderResult,
} from './sendPlanning';
import {
	NO_PROVIDER_RETRY_MS,
	bucketContent,
	bucketTemplateId,
	decideHopPlan,
	decideHopStart,
	decideWalkHold,
	hopSendContext,
	hopSendSettings,
	needsSendTimePlanning,
	planSendTimes,
	shouldCountAudience,
	shouldCountCarriedOver,
} from './pageDecision';
// Campaign send orchestrator (module) — the single live action that takes a
// campaign from `draft|scheduled|sending` through content scan, archive,
// audience resolution, A/B variant fanout (test cohort), and workpool
// enqueue. See CONTEXT.md "Campaign send orchestrator (module)".
import { levelForScore } from '@owlat/email-scanner';
import { campaignContentDigest, scannedSubject } from './sendCommit';
import { logWarn } from '../lib/runtimeLog';
import { composeArchiveSnapshot, scanCampaignContent } from './sendPreparation';
import { loadPromotionMarkup } from './gmailPromotion';
import { readHopPage } from './hopPage';
import { planPageBuckets, type ContentBucket } from './pageBucketPlan';

// Internal action invoked by the per-minute scheduler tick to start sending
// any due scheduled campaigns. Delegates to the orchestrator for each due
// campaign — the `scheduled → sending` transition is owned by the
// **Campaign send orchestrator (module)** via the lifecycle. Each start is its
// own scheduled action, so due campaigns start side by side, a slow content
// scan does not hold up the next campaign, and one start that throws does not
// stop the rest.
export const processScheduledCampaigns = internalAction({
	args: {},
	handler: async (ctx): Promise<{ processedCount: number }> => {
		const campaigns = await ctx.runQuery(internal.campaigns.sendQueries.getDueScheduledCampaigns);

		for (const campaign of campaigns) {
			await ctx.scheduler.runAfter(0, internal.campaigns.send.startCampaignSend, {
				campaignId: campaign._id,
			});
		}

		return {
			processedCount: campaigns.length,
		};
	},
});

// ─── Campaign send orchestrator (module) ───────────────────────────────
// The single live action that takes a campaign from `scheduled|sending`
// through the prep pipeline (content scan → archive → audience resolution
// → A/B variant fanout for the test cohort → workpool enqueue). See
// CONTEXT.md "Campaign send orchestrator (module)".
//
// Producers of `startCampaignSend` calls:
//   - `processScheduledCampaigns` cron (this file) — scheduler tick
//   - Campaign lifecycle's `schedule_campaign_send_orchestrator` effect
//     (campaigns/lifecycle.ts) — fired on `→ scheduled` (delayed) and
//     `→ sending` (immediate)
//   - `campaigns/scheduling.ts:reschedule` — direct reschedule
//   - `campaigns/sendCommit.ts:commitPreparation` — a rescan, when the
//     content changed while it was being scanned
//
// Reads and the content scan happen here; every write of the preparation is
// one `commitPreparation` mutation, so a failure part-way leaves nothing
// behind and a second hop cannot reset a prepared send.
//
// The orchestrator is the only writer of `emailSends.abVariant` and the
// only caller of `enqueueCampaignEmails` for the first-phase send. The
// sibling action `sendCampaignWinnerToRemainder` (below) owns the
// second-phase send after winner declaration.
export const startCampaignSend = internalAction({
	args: {
		campaignId: v.id('campaigns'),
	},
	handler: async (ctx, args): Promise<CampaignSendResult> => {
		const skip = (reason: string): CampaignSendResult => ({
			totalRecipients: 0,
			totalBatches: 0,
			skipped: true,
			reason,
		});

		// READ. Everything below until the commit is reads and external I/O;
		// `campaigns/sendCommit.ts:commitPreparation` re-checks what matters.
		const campaign = await ctx.runQuery(internal.campaigns.sendQueries.getCampaignForSending, {
			campaignId: args.campaignId,
		});

		if (!campaign) {
			throw new Error('Campaign not found');
		}

		// Fire-time race guards — cancelled, unscheduled, already sent, held for
		// review, or a stale early-firing hop for a rescheduled campaign.
		// `sending` is deliberately NOT skipped; see `classifyStartSendSkip`.
		const guardSkip = classifyStartSendSkip(campaign, Date.now());
		if (guardSkip !== undefined) return skip(guardSkip);
		if (campaign.status !== 'scheduled' && campaign.status !== 'sending') {
			return skip(`Campaign is ${campaign.status}`);
		}

		// Pre-flight re-validation at fire time — catches state that drifted
		// between the original schedule and now (org suspended, template
		// deleted, domain verification expired). A scheduled start waits out a
		// temporary hold and gives up visibly otherwise (`startGate.ts`); the
		// per-minute tick re-enters here while it waits.
		if (campaign.status === 'scheduled') {
			const start = await ctx.runQuery(internal.campaigns.startGate.checkScheduledStart, {
				campaignId: args.campaignId,
			});
			if (start.kind === 'hold') {
				if (start.hold) {
					await ctx.runMutation(internal.campaigns.startGate.recordScheduledStartHold, {
						campaignId: args.campaignId,
						hold: start.hold,
					});
				}
				return skip(start.reason);
			}
			if (start.kind === 'refuse') {
				await ctx.runMutation(internal.campaigns.startGate.refuseScheduledStart, {
					campaignId: args.campaignId,
					refusal: start.refusal,
				});
				return skip(`Pre-flight failed: ${start.refusal.message}`);
			}
		} else {
			const preflight = await ctx.runQuery(internal.campaigns.preflight.validateReadyToSendQuery, {
				campaignId: args.campaignId,
			});
			if (!preflight.ok) return skip(`Pre-flight failed: ${preflight.message}`);
		}

		// The lifecycle schedules a hop on `→ sending`, so the hop after a
		// scheduler-tick start finds its send prepared. Skip before scanning.
		if (campaign.status === 'sending') {
			const job = await ctx.runQuery(internal.campaigns.sendJob.getSendJob, {
				campaignId: args.campaignId,
			});
			if (isSendPrepared(campaign, job)) return skip('Campaign send is already prepared');
		}

		if (!campaign.emailTemplateId) {
			throw new Error('Campaign has no email template');
		}

		if (!campaign.fromEmail) {
			throw new Error('Campaign has no from email');
		}

		// Get email template (for default language content and supported languages)
		const template = await ctx.runQuery(internal.campaigns.sendQueries.getEmailTemplate, {
			templateId: campaign.emailTemplateId,
		});

		if (!template) {
			throw new Error('Email template not found');
		}

		if (!template.htmlContent) {
			throw new Error('Email template has no HTML content');
		}

		// A content test sends variant B's template too, so it is judged as well.
		const variantBId = resolveVariantBSource(campaign).templateId;
		const variantBTemplate = variantBId
			? await ctx.runQuery(internal.campaigns.sendQueries.getEmailTemplate, {
					templateId: variantBId as Id<'emailTemplates'>,
				})
			: null;
		if (variantBId && !variantBTemplate) throw new Error('Variant B email template not found');
		const versions = campaignVersions(campaign, template, variantBTemplate);

		// Log (do not gate) when sending against stale HTML —
		// a saved-block edit propagated to the consumer's content JSON but the
		// rerender pool has not yet caught up. Cached `htmlContent` is used.
		if (template.htmlRenderState?.stale) {
			logWarn(`htmlRenderState.stale at send time for ${template._id}; using cached htmlContent`);
		}

		// EXTERNAL I/O. Content scanning: spam, phishing and prohibited content,
		// plus URL reputation via Google Safe Browsing (blocking for campaigns).
		const subject = scannedSubject(campaign, template);
		const verdict = await scanCampaignContent(ctx, campaign, versions);
		const combinedLevel = levelForScore(verdict.score);
		const scanOutcome = classifyContentScan(combinedLevel, verdict);
		const scan = { score: verdict.score, level: combinedLevel, flags: verdict.flags };

		const commitVerdict =
			scanOutcome.kind === 'blocked'
				? { kind: 'blocked' as const, contentBlockReason: scanOutcome.contentBlockReason, scan }
				: scanOutcome.kind === 'held'
					? { kind: 'held' as const, scan }
					: {
							kind: 'proceed' as const,
							archive: await composeArchiveSnapshot(ctx, campaign, subject, template.htmlContent),
						};

		// COMMIT. One mutation writes the outcome, or nothing.
		const committed = await ctx.runMutation(internal.campaigns.sendCommit.commitPreparation, {
			campaignId: args.campaignId,
			read: {
				status: campaign.status,
				templateId: campaign.emailTemplateId,
				contentDigest: await campaignContentDigest(campaign, versions),
			},
			verdict: commitVerdict,
		});
		if (committed.kind !== 'committed') return skip(committed.reason);
		if (scanOutcome.kind !== 'proceed') return skip(scanOutcome.reason);

		// ── PREP→DRIVE handoff: the checkpointed send walker. ──
		// The commit opened a `campaignSendJobs` checkpoint and scheduled
		// `resolveCampaignPage`, which streams the audience one bounded page at
		// a time (A/B sends bucket each page by `hashFraction(campaignId,
		// contactId)`), enqueuing as it goes and self-rescheduling until
		// exhausted. The completion guard in `campaigns/lifecycle.ts` holds the
		// campaign in `sending` until the walker flips the job to `done`.
		return {
			totalRecipients: 0,
			totalBatches: 0,
		};
	},
});

// ─── Checkpointed send walker (NON-A/B) ────────────────────────────────
//
// One self-rescheduling hop of the **checkpointed campaign-send walker** —
// mirrors `integrationImports.walker.processIntegrationPage`. Each invocation:
//   1. Loads the `campaignSendJobs` checkpoint; bails if the walk is done or
//      cancelled (status drifted off `sending`).
//   2. Resolves ONE bounded page of the frozen Audience at the job's cursor
//      via `resolveRecipientPage` (the same eligibility walk the count and the
//      A/B path use).
//   3. Plans that page per (language, variant) bucket (`planPageBuckets`).
//   4. Commits it once (`walkerCommit.ts:commitCampaignPage`): the rows
//      (idempotently; a contact that already has one is skipped), their
//      enqueue, the checkpoint advance, the daily send count, and either the
//      next hop or, on the last page, `done` (completing the campaign as sent
//      when the whole walk enqueued nobody).
//
// PREP (`startCampaignSend`, non-A/B branch) already ran the content scan,
// archive snapshot, freeze, and the `→ sending` transition once; this hop only
// does per-page send work, so it re-derives the lighter send context (route,
// tracking domain, timezone) but never re-scans or re-archives.
//
// A send over several days walks the audience in engagement passes
// (`engagementPasses.ts`): the same hops, each reading its pass's page.
//
// What the hop decides between its reads and writes (stop, park, the page,
// the send context, each bucket's content, the page end) is in
// `pageDecision.ts`, pure; this action loads and plans, the commit writes.
export const resolveCampaignPage = internalAction({
	args: {
		campaignId: v.id('campaigns'),
	},
	handler: async (ctx, args): Promise<{ done: boolean; pageEnqueued: number }> => {
		const { campaignId } = args;
		const start = decideHopStart(
			await ctx.runQuery(internal.campaigns.sendJob.getSendJob, { campaignId }),
			await ctx.runQuery(internal.campaigns.sendQueries.getCampaignForSending, { campaignId })
		);
		if (start.kind === 'stop') return { done: true, pageEnqueued: 0 };
		const { job, campaign } = start;

		// A SUSPENSION OR THE CAMPAIGN'S OWN PAUSE HOLDS THE WALK at its cursor (see `decideWalkHold`);
		// the hold mutation re-checks and schedules the re-check hop.
		const walkHold = decideWalkHold({
			job,
			hold: await ctx.runQuery(internal.campaigns.sendHold.getSendHold, { campaignId }),
			now: Date.now(),
		});
		if (walkHold.kind !== 'walk') {
			await ctx.runMutation(internal.campaigns.sendHold.holdSendWalk, {
				campaignId,
				read: { startedAt: job.startedAt, cursor: job.cursor },
			});
			return { done: walkHold.kind === 'expire', pageEnqueued: 0 };
		}

		// THE MULTI-DAY SEND PLAN: today's capacity slice, or a park until the
		// next cap window (see `decideHopPlan`). One clock for all of it: a hop that
		// crosses midnight must not count one day's mail against the other's cap.
		const now = Date.now();
		const hop = decideHopPlan({
			job,
			capacity: await ctx.runQuery(internal.campaigns.sendPlanQueries.getSendPlanCapacity, {
				audience: job.audience,
				now,
				countAudienceSize: shouldCountAudience(job),
				...(shouldCountCarriedOver(job, now) ? { countCarriedOverFor: campaignId } : {}),
			}),
			fullPageSize: SEND_PAGE_SIZE,
			now,
		});
		if (hop.kind === 'park') {
			// `recordSendPlanDay` owns the `updatedAt` touch, so there is no
			// separate `touchSendJob` here.
			const parked = await ctx.runMutation(internal.campaigns.sendJob.recordSendPlanDay, {
				campaignId,
				plan: hop.planDay,
				resumeAt: hop.resumeAt,
			});
			// IDEMPOTENT RESUME. The row was already parked for exactly this window,
			// so a hop is already pending and a second one would apply this page's
			// counters twice.
			if (!parked.isResumeAlreadyScheduled) {
				await ctx.scheduler.runAt(hop.resumeAt, internal.campaigns.send.resolveCampaignPage, {
					campaignId,
				});
			}
			return { done: false, pageEnqueued: 0 };
		}

		const settings = hopSendSettings(job, campaign);
		// Each recipient's variant bucket, from the job's variant mode and the
		// deterministic per-contact hash.
		const bucketFor = makeVariantBucketer({
			variantMode: settings.variantMode,
			campaignId,
			testFraction: job.testFraction ?? 0,
			winningVariant: job.winningVariant,
		});
		const { recipients, advance, isAudienceLost } = await readHopPage(ctx, {
			job,
			hop,
			isInPhase: (contactId) => bucketFor(contactId) !== null,
		});

		// A temporary routing hold (an open safety circuit, an unverified relay)
		// comes back as a deferral code rather than a throw, so it takes the
		// same keep-the-cursor retry as a missing provider.
		const { route: resolvedRoute, deferralCode } = await ctx.runQuery(
			internal.lib.sendProviders.route.resolveSendRouteOrHold,
			{ messageType: 'campaign', to: recipients[0]?.email, from: settings.from }
		);
		if (!resolvedRoute) {
			// Fail closed and retry this same hop later; see `NO_PROVIDER_RETRY_MS`.
			logWarn(
				`Campaign send hop deferred for ${campaignId}: ${deferralCode ?? 'no delivery provider configured'}; retrying in ${NO_PROVIDER_RETRY_MS}ms`
			);
			await ctx.runMutation(internal.campaigns.sendJob.touchSendJob, { campaignId });
			await ctx.scheduler.runAfter(
				NO_PROVIDER_RETRY_MS,
				internal.campaigns.send.resolveCampaignPage,
				{ campaignId }
			);
			return { done: false, pageEnqueued: 0 };
		}

		// The per-hop send context (cheap reads). PREP already scanned, archived
		// and froze the campaign; this hop only re-derives what each page needs.
		const context = hopSendContext({
			job,
			campaign,
			settings,
			route: resolvedRoute,
			siteUrl: getOptional('SITE_URL'),
			convexSiteUrl: getOptional('CONVEX_SITE_URL'),
			trackingDomain:
				(await ctx.runQuery(internal.domains.trackingDomains.getTrackingDomainForSender, {
					from: settings.from,
				})) ?? undefined,
			organizationId:
				(await ctx.runQuery(internal.campaigns.sendQueries.getSingletonOrganizationId, {})) ??
				undefined,
			topic: settings.topicId
				? await ctx.runQuery(internal.topics.topics.getInternal, { topicId: settings.topicId })
				: null,
			defaultTimezone:
				(settings.isTimezoneAware
					? await ctx.runQuery(internal.campaigns.sendQueries.getOrgTimezone, {})
					: undefined) ?? undefined,
			senderAddress:
				(await ctx.runQuery(internal.campaigns.sendQueries.getSenderAddress, {})) ?? undefined,
			gmailPromotionMarkup: await loadPromotionMarkup(ctx, campaign),
		});
		const plannedSendTimes = planSendTimes({
			campaignId,
			campaign,
			variantMode: settings.variantMode,
			slice: hop.slice,
			recipients,
			planning: needsSendTimePlanning(campaign, settings.variantMode, recipients.length)
				? await ctx.runQuery(internal.campaigns.sendTimeQueries.getPlanningContext, {})
				: null,
			now: Date.now(),
		});

		const contentBuckets: ContentBucket[] = [];
		if (recipients.length > 0) {
			const template = await ctx.runQuery(internal.campaigns.sendQueries.getEmailTemplate, {
				templateId: campaign.emailTemplateId,
			});
			const defaultLanguage = template?.defaultLanguage ?? 'en';
			for (const bucket of bucketPageRecipients(recipients, bucketFor, defaultLanguage)) {
				if (bucket.recipients.length === 0) continue;
				const content = bucketContent(
					bucket.variant,
					campaign,
					await ctx.runQuery(internal.campaigns.sendQueries.getEmailTemplateForLanguage, {
						templateId: bucketTemplateId(bucket.variant, campaign),
						language: bucket.language,
					})
				);
				contentBuckets.push({ ...bucket, content });
			}
		}

		const hasSenderDomain = await ctx.runQuery(internal.campaigns.sendQueries.hasSenderDomain, {
			fromEmail: campaign.fromEmail,
		});

		// COMMIT. The page, its enqueue, the checkpoint and the next hop, or nothing.
		const committed = await ctx.runMutation(internal.campaigns.walkerCommit.commitCampaignPage, {
			campaignId,
			read: {
				startedAt: job.startedAt,
				cursor: job.cursor,
				engagementPass: job.engagementPass,
				enqueuedCount: job.enqueuedCount,
			},
			...planPageBuckets({
				context,
				contentBuckets,
				hasSenderDomain,
				plannedSendTimes,
				now: Date.now(),
			}),
			page: { ...advance, isAudienceLost },
			planDay: { ...hop.planCheckpoint, enqueuedToday: hop.slice.enqueuedToday },
		});
		if (committed.kind !== 'committed') return { done: true, pageEnqueued: 0 };
		return { done: committed.done, pageEnqueued: committed.pageEnqueued };
	},
});

// ─── Winner-cohort send (second phase) ─────────────────────────────────

// Second-phase orchestrator: after `declareABTestWinner` transitions the
// AB test lifecycle to `winner_selected`, this action sends the winner's
// content to the audience members who were held back from the test cohort.
//
// Streams through the SAME checkpointed walker as phase 1: its one commit
// (`walkerCommit.ts:commitWinnerRemainder`) RESETS the campaign's
// `campaignSendJobs` row to a fresh `ab_winner` walk (the declared
// `winningVariant`, the same `testFraction` derived from the immutable
// `splitPercentage`) and schedules `resolveCampaignPage`. Each hop then
// re-buckets the page by `hashFraction` and enqueues ONLY the remainder
// (`h >= testFraction`) with the winning variant. No who-got-the-test scan —
// remainder membership is recomputable from the hash — and the page commit's
// idempotent insert makes a re-invocation (or resumed page) add zero
// duplicate rows.
//
// Skips (with reason) if: campaign missing, not an A/B test, winner not
// declared, or required fields missing.
export const sendCampaignWinnerToRemainder = internalAction({
	args: {
		campaignId: v.id('campaigns'),
	},
	handler: async (ctx, args): Promise<WinnerRemainderResult> => {
		const committed = await ctx.runMutation(internal.campaigns.walkerCommit.commitWinnerRemainder, {
			campaignId: args.campaignId,
		});
		if (committed.kind === 'skipped') {
			return { scheduled: false, skipped: true, reason: committed.reason };
		}
		return { scheduled: true };
	},
});
