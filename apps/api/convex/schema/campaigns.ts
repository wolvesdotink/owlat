import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import { softDeleteFields } from '../lib/validators/softDelete';
import { abTestConfigValidator, campaignStatusValidator } from '../lib/convexValidators';
import { audienceValidator } from '../campaigns/audience';
import { campaignSendStatusValidator, abVariantValidator } from '../lib/literalValidators';
import {
	campaignSendCancelValidator,
	campaignSendPauseValidator,
	campaignSendResumeValidator,
	campaignShardedStatFields,
	campaignStartHoldValidator,
	campaignStartRefusalValidator,
	campaignUnreachedCountValidator,
	engagementPassValidator,
	gmailPromotionValidator,
} from '../lib/validators/campaigns';
import { sendTrackingFields } from '../lib/validators/send';
import {
	sendTimeGroupValidator,
	sendTimeHistogramFields,
	sendTimeOptimizationValidator,
} from '../lib/validators/sendTime';

/**
 * Campaign send job — the checkpoint row for one large-audience send walk
 * (mirrored on the **Integration import walker**: opaque cursor + batch
 * mutation + self-reschedule). The Campaign send orchestrator inserts one row
 * (`phase: 'resolving'`, `cursor: ''`), then drives `resolveCampaignPage`
 * page-by-page until the audience is exhausted (`phase: 'done'`), so no single
 * query ever resolves the whole audience. ALL send modes — plain, A/B test
 * cohort, and A/B winner remainder — stream through this one walker.
 *
 * `cursor` is the opaque Convex pagination cursor for the next page
 * (`''` = start). `audience` is the frozen Audience snapshot captured once at
 * job creation, so every hop resolves against the same selection even if the
 * Segment is later edited. The completion guard in `campaigns/lifecycle.ts`
 * refuses to flip a campaign to `sent` while a row here is still `'resolving'`.
 *
 * `variantMode` discriminates how each page is classified:
 *   - `plain`      — non-A/B send; every eligible recipient is enqueued (no
 *                    variant tag).
 *   - `ab_test`    — first-phase A/B; per page, each eligible contact is bucketed
 *                    by `hashFraction(campaignId, contactId)`: `h < testFraction`
 *                    is the TEST cohort (variant A/B sub-bucketed by hash), the
 *                    rest is the remainder and is SKIPPED this phase.
 *   - `ab_winner`  — second-phase A/B; the SAME row is reset to a fresh walk after
 *                    winner declaration and re-driven over the audience, enqueuing
 *                    ONLY the remainder (`h >= testFraction`) with `winningVariant`.
 * `testFraction` / `splitPercentage` are stored at job creation for the A/B
 * modes so every hop buckets identically; `winningVariant` is set when the row
 * is reset for the `ab_winner` phase.
 */
const campaignSendJobs = defineTable({
	campaignId: v.id('campaigns'),
	// The walk is either still streaming pages (`resolving`) or has enqueued
	// every page (`done`). Phase 2 (`ab_winner`) reuses the SAME two literals so
	// the lifecycle completion guard (`phase === 'resolving'`) holds across both
	// A/B phases unchanged.
	phase: v.union(v.literal('resolving'), v.literal('done')),
	// How each page is classified into emailSends rows (see table comment).
	// Absent on a row written before the field existed, which reads as `plain`.
	variantMode: v.optional(
		v.union(v.literal('plain'), v.literal('ab_test'), v.literal('ab_winner'))
	),
	// Fraction of the audience that forms the A/B test cohort (`2 × split / 100`).
	testFraction: v.optional(v.number()),
	// Per-variant split percentage (10–50) — kept for diagnostics / clarity.
	splitPercentage: v.optional(v.number()),
	// The declared winner, set when the row is reset for the `ab_winner` phase.
	winningVariant: v.optional(abVariantValidator),
	// Opaque Convex pagination cursor for the NEXT page. `''` = start.
	cursor: v.string(),
	// The pass over the audience an ORDERED walk is on (`engagementPasses.ts`);
	// `cursor` is the position within it. Absent: a plain walk, one pass in index
	// order. Set by the walk's first committed page and never removed while the
	// walk runs, because a plain walk goes on from its cursor and would miss
	// everyone an ordered one has only passed over.
	engagementPass: v.optional(engagementPassValidator),
	// The number of the newest hop scheduled for the walk, the only one that may
	// write (`campaigns/sendWalkChain.ts`). A reset of the row keeps counting, so
	// a hop of the walk before it never matches. Absent until the first hop.
	hopNumber: v.optional(v.number()),
	// Frozen Audience snapshot — captured once, never re-read from the campaign.
	audience: audienceValidator,
	// Running total of emailSends rows enqueued across committed pages.
	enqueuedCount: v.number(),
	// What was already enqueued when the `ab_winner` phase reset the row.
	testEnqueuedCount: v.optional(v.number()),
	// Running total of raw candidates examined (the count denominator).
	totalCandidates: v.number(),
	// THE MULTI-DAY SEND PLAN. A warming deployment
	// with no relay to overflow to sends a large campaign over several days: the
	// walker enqueues only today's capacity slice and resumes in the next cap
	// window. Every field is OPTIONAL and absent on a pre-migration row — a walk
	// with no plan state is an ordinary same-day send, which is what every shipped
	// row is.
	//
	// `planDayKey` is the `YYYY-MM-DD` UTC day `enqueuedToday` counts for; a hop
	// that finds a different key has rolled over to a new day and starts the
	// counter again. `planDayIndex` counts the days the plan was ACTIVE on (not
	// calendar days elapsed) and `planTotalDays` is what the projection last said
	// the plan spans — both are operator-facing ("day 2 of 4") and are recomputed
	// on every hop, so a capacity change mid-plan simply re-lengthens the plan.
	planDayKey: v.optional(v.string()),
	enqueuedToday: v.optional(v.number()),
	planDayIndex: v.optional(v.number()),
	planTotalDays: v.optional(v.number()),
	// Whether that length COVERS the audience, recomputed with it on every hop.
	// Stored rather than derived from `planTotalDays >= MAX_PLAN_DAYS`, because a
	// plan that covers everyone exactly on the last enumerable day is COMPLETE
	// and the length alone cannot tell it from one that ran out of days.
	//
	// ABSENT READS AS "NOT TRUNCATED": a checkpoint written before this field
	// existed describes itself as complete until its next hop recomputes the
	// length and writes the flag with it — at most one cap window of a hedge the
	// copy does not yet make, and no walk enqueues on a stale reading of it.
	isPlanTruncated: v.optional(v.boolean()),
	// The audience size the plan was built from, for the progress line's
	// denominator ("5 000 of 20 000") — and whether that number is the audience
	// size or only a FLOOR under it, because the bounded count stopped early.
	// The flag is load-bearing rather than cosmetic: a lower bound may lengthen a
	// plan, may never shorten one, and may never be read as "the audience is
	// finished". The copy says "of at least N" when it is set.
	plannedTotal: v.optional(v.number()),
	isPlannedTotalLowerBound: v.optional(v.boolean()),
	// "THE COUNT HAS BEEN ATTEMPTED" — set once per walk, never cleared until the
	// row is reset for a new walk. One reading (an over-count truncated by
	// suppression) is counted and yet UNUSABLE, so `plannedTotal` alone cannot
	// tell "not counted yet" from "counted, no usable answer" — and the walk would
	// re-run a bounded but far from free audience count on EVERY remaining hop.
	isPlannedTotalCountAttempted: v.optional(v.boolean()),
	// A DELIBERATELY PARKED WALK's resume instant. Today's slice is spent and the
	// walk is waiting for the next cap window — up to ~24h out, far past the
	// stuck-walk watchdog's staleness threshold. Without this the watchdog would
	// re-drive the parked row every five minutes, and each re-drive would park it
	// again and schedule ANOTHER resume hop at the same instant. Cleared on every
	// hop that makes progress, so a walk that genuinely dies is still re-driven.
	resumeAt: v.optional(v.number()),
	// A WALK HELD BY A SUSPENSION OR THE CAMPAIGN'S OWN PAUSE. Set by the first
	// hop that finds the deployment suspended or banned or the campaign paused, kept while the hold lasts and cleared
	// by the first hop that commits a page again. The hold re-checks through
	// `resumeAt`, like a capacity park, and is bounded by the delivery deadline
	// measured from this instant: past it the walk ends (`holdExpiredAt`) rather
	// than sending stale mail whenever the hold is lifted.
	holdStartedAt: v.optional(v.number()),
	holdExpiredAt: v.optional(v.number()),
	// The walk ended early because the audience's topic or segment was gone or
	// unreadable. Nobody can say who was left, so the report shows this instead of
	// failed recipients.
	audienceLostAt: v.optional(v.number()),
	// Who a pause is keeping waiting without a send row. Set while the campaign is
	// paused, removed by the resume.
	unreached: v.optional(campaignUnreachedCountValidator),
	startedAt: v.number(),
	updatedAt: v.number(),
})
	.index('by_campaign', ['campaignId'])
	// Watchdog lookup: find walks still `resolving` ordered by staleness, so the
	// re-drive cron can resume a walk whose hop threw before rescheduling itself.
	.index('by_phase_updatedAt', ['phase', 'updatedAt']);

/**
 * Audience count job — the resumable EXACT count behind the campaign wizard's
 * recipient readout. The subscribed `countRecipients` query reads one
 * budgeted page inline; when that page does not reach the end of the audience,
 * the wizard asks `campaigns.audienceCountJob.request` for an exact count and
 * this row carries it across as many bounded steps as the audience needs (one
 * recipient page per step, the send walker's own page resolver).
 *
 * One row per audience DEFINITION: `audienceKey` folds in everything that
 * decides membership and eligibility semantics (the topic and its DOI flag, or
 * the segment and a hash of the filters it resolves), so an edited segment gets
 * a new key and never reads the old definition's result. `resolvedAudience` is
 * the snapshot every step resolves against (a segment's filters are frozen into
 * it), and each step re-derives the key and abandons the row when it no longer
 * matches. `generation` fences a restarted row against the steps of its
 * previous run.
 *
 * FRESHNESS: a multi-step scan is not a snapshot. Each contact is judged once,
 * by the step that reads its page; rows written behind the cursor after that
 * step are not reflected. A `complete` row is served as the exact count with
 * `completedAt`, and the wizard asks for a recount once it is older than the
 * refresh window (`AUDIENCE_COUNT_MAX_AGE_MS`). While that recount runs, the
 * previous complete result (`last*`) stays the served number, still exact as of
 * `lastCountedAt`, so the readout never drops back to running totals.
 */
const audienceCountJobs = defineTable({
	// Definition key; see the table comment.
	audienceKey: v.string(),
	// The topic or segment id, so a new definition can drop its predecessors.
	audienceRef: v.string(),
	// The audience as the wizard asked for it (segment filters possibly live).
	audience: audienceValidator,
	// The snapshot every step resolves (segment filters frozen in).
	resolvedAudience: audienceValidator,
	generation: v.number(),
	status: v.union(v.literal('counting'), v.literal('complete'), v.literal('abandoned')),
	// Opaque page cursor for the NEXT step. `''` = start.
	cursor: v.string(),
	// Running totals over the committed steps (same units as `countRecipients`).
	total: v.number(),
	eligible: v.number(),
	pages: v.number(),
	startedAt: v.number(),
	updatedAt: v.number(),
	completedAt: v.optional(v.number()),
	// The last COMPLETE result for this definition, kept while a recount runs so
	// the readout serves it (exact as of `lastCountedAt`) instead of running
	// totals. Absent on a first count.
	lastTotal: v.optional(v.number()),
	lastEligible: v.optional(v.number()),
	lastCountedAt: v.optional(v.number()),
})
	.index('by_audience_key', ['audienceKey'])
	.index('by_audience_ref', ['audienceRef']);

/**
 * Campaign tables — one-time marketing email blasts + per-recipient send tracking.
 *
 * Spread into `defineSchema()` from schema.ts via `...campaignTables`.
 */
export const campaignTables = {
	// Campaigns - one-time email sends to a group of contacts
	campaigns: defineTable({
		name: v.string(),
		emailTemplateId: v.optional(v.id('emailTemplates')), // Optional until content is selected
		status: campaignStatusValidator,
		// Sender information
		fromName: v.optional(v.string()),
		fromEmail: v.optional(v.string()),
		replyTo: v.optional(v.string()),
		// Subject line (can override template subject)
		subject: v.optional(v.string()),
		// Audience targeting — one discriminated value. The stored
		// segment case carries the send-time `frozenFilters` snapshot; illegal
		// states (topic with a segmentId, segment with neither id nor snapshot)
		// are unrepresentable. See CONTEXT.md "Audience".
		audience: v.optional(audienceValidator),
		// Scheduling
		scheduledAt: v.optional(v.number()),
		sentAt: v.optional(v.number()),
		// Timezone-based scheduling: send at specified time in recipient's timezone
		// When true, scheduledAt represents the local time to send (e.g., 9:00 AM)
		// and emails are staggered by timezone
		useRecipientTimezone: v.optional(v.boolean()),
		// Hour and minute for timezone-based sending (0-23 for hour, 0-59 for minute)
		scheduledHour: v.optional(v.number()),
		scheduledMinute: v.optional(v.number()),
		// "Optimized per contact": each recipient is sent at the hour they
		// usually read, within `windowHours` of the start, and `holdoutPercent`
		// of the audience at the start for comparison. Absent = off. When set,
		// `scheduledHour` / `scheduledMinute` carry the start's wall-clock time
		// for the planner's last fallback. See campaigns/sendTimeOptimization.ts.
		sendTimeOptimization: v.optional(sendTimeOptimizationValidator),
		// AGGREGATED [campaignSendStats] — the sum of the campaign's
		// campaignStatShards, which sendLifecycle's effect list bumps
		// (`campaign_stats_sent` / `campaign_stats_failed` / `campaign_stats_*`
		// in `delivery/sendLifecycle.ts`) and campaigns/statShards.ts rolls up.
		// statsUpdatedAt below tracks freshness; never write these from a
		// user-facing mutation.
		...campaignShardedStatFields,
		// COUNTER [campaignUnsubscribes] — one bump per attributed unsubscribe
		// (topics/subscription.ts recordCampaignUnsubscribe), from internal
		// mutations only.
		statsUnsubscribed: v.optional(v.number()),
		// Set when a send starts on a build that leaves automated opens out
		// of statsOpened. Campaigns without it were counted before that
		// cutover, so their opens may include Apple MPP and scanner fetches.
		isAutomatedOpenFiltered: v.optional(v.boolean()),
		// The same cutover marker for clicks: set when a send starts on a
		// build that leaves scanner clicks out of statsClicked.
		isAutomatedClickFiltered: v.optional(v.boolean()),
		// A/B Testing fields
		isABTest: v.optional(v.boolean()), // Whether this campaign is an A/B test
		// A/B test configuration (JSON string):
		// { testType: "subject" | "content", variantBSubject?: string, variantBTemplateId?: Id<"emailTemplates">,
		//   splitPercentage: number (10-50), winnerCriteria: "open_rate" | "click_rate" | "manual",
		//   testDuration: number (hours before auto-selecting winner) }
		abTestConfig: v.optional(abTestConfigValidator),
		// A/B test status. Lifecycle owned by `campaigns/abTestLifecycle.ts`
		//. The pre-deepening `'completed'` literal was dropped —
		// no writer ever set it, and the follow-up "send winning variant to
		// the rest of audience" workflow lands as a new transition kind
		// when it ships rather than as a placeholder literal.
		abTestStatus: v.optional(
			v.union(
				v.literal('pending'), // Test enabled, not started yet
				v.literal('testing'), // Test in progress (campaign sending split)
				v.literal('winner_selected') // Winner has been chosen
			)
		),
		// Variant B stats (Variant A stats use main stats fields)
		abVariantBSent: v.optional(v.number()),
		abVariantBOpened: v.optional(v.number()),
		abVariantBClicked: v.optional(v.number()),
		// Winner information
		abWinner: v.optional(abVariantValidator),
		abWinnerSelectedAt: v.optional(v.number()),
		// Campaign archive fields (public "View in browser" link)
		archiveEnabled: v.optional(v.boolean()),
		archiveToken: v.optional(v.string()),
		archiveHtmlContent: v.optional(v.string()),
		archiveSubject: v.optional(v.string()),
		// The offer shown on the preview in Gmail's Promotions tab. Absent = off.
		gmailPromotion: v.optional(gmailPromotionValidator),
		// Content scanning: reason if content was blocked by scanner
		contentBlockReason: v.optional(v.string()),
		// Why the last scheduled start did not happen (the campaign went back to
		// draft). Cleared when the campaign is scheduled or sent again.
		startRefusal: v.optional(campaignStartRefusalValidator),
		// A scheduled start the start gate is waiting on, past its time.
		startHold: v.optional(campaignStartHoldValidator),
		// The campaign paused itself, or a person paused it, while sending; read
		// through `activeSendPause`.
		sendPause: v.optional(campaignSendPauseValidator),
		sendResume: v.optional(campaignSendResumeValidator),
		sendCancel: v.optional(campaignSendCancelValidator),
		// Denormalized search field: "name subject" for full-text search
		searchableText: v.optional(v.string()),
		// Aggregated stats freshness (stats* fields are updated only by the Send
		// lifecycle effects in `delivery/sendLifecycle.ts`).
		statsUpdatedAt: v.optional(v.number()),
		// Set when status transitions to 'cancelled' (see campaigns/scheduling.ts).
		cancelledAt: v.optional(v.number()),
		// Marks rows inserted by /seed/demo so they can be wiped on reset.
		seedTag: v.optional(v.string()),
		// Recently deleted (lib/softDelete.ts): a deleted campaign keeps its row,
		// Sends and stats until the 30-day purge (campaigns/deletion.ts).
		...softDeleteFields,
		// Timestamps
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index('by_status', ['status'])
		// Browse indexes for the Listing engine. `deletedAt` leads so a live read
		// pins it to undefined inside the range (Recently deleted rows are never
		// read), and the Recently deleted list and purge read `[0, cutoff)` from
		// the same index. Status-filtered browse: status follows, updatedAt
		// orders within it — index-native filtered listing, no scan.
		.index('by_deleted_at_and_updated_at', ['deletedAt', 'updatedAt'])
		.index('by_deleted_at_and_status_and_updated_at', ['deletedAt', 'status', 'updatedAt'])
		.index('by_status_and_scheduled_at', ['status', 'scheduledAt'])
		// Drafts a scheduled start was refused for (`startRefusal`), for the
		// command center's attention scan: drafts are too many to read, and a
		// row without a refusal sorts before every `refusedAt`, so a range from 0
		// reads only the refused ones.
		.index('by_deleted_at_and_status_and_start_refused_at', [
			'deletedAt',
			'status',
			'startRefusal.refusedAt',
		])
		// Today's Upcoming band: live scheduled campaigns, soonest first, so a
		// Recently deleted row never takes a place on the page.
		.index('by_deleted_at_and_status_and_scheduled_at', ['deletedAt', 'status', 'scheduledAt'])
		.index('by_status_sent_at', ['status', 'sentAt'])
		// Live sends newest first (overview, comparisons, assistant stats): the
		// range skips Recently deleted rows before any limit is applied.
		.index('by_deleted_at_and_status_and_sent_at', ['deletedAt', 'status', 'sentAt'])
		.index('by_archive_token', ['archiveToken'])
		// SEALED-AT-REST NOTE (Sealed Mail E8b): `searchableText` indexes campaign
		// METADATA (name, subject), not a sealed 1:1 message body — campaigns are the
		// plaintext broadcast plane and are out of E8b's at-rest sealing scope.
		// See lib/atRestBodies.ts and apps/docs/content/en/3.developer/21.sealed-mail-at-rest.md.
		.searchIndex('search_campaigns', {
			searchField: 'searchableText',
			filterFields: ['status', 'deletedAt'],
		}),

	// Email Sends - tracks individual email sends for campaigns
	// Granular tracking per recipient for opens, clicks, bounces, etc.
	emailSends: defineTable({
		campaignId: v.id('campaigns'),
		contactId: v.id('contacts'),
		// SNAPSHOT — captured at send time, never updated. Updating these would
		// corrupt the historical record (the audit trail must reflect what was
		// actually sent, not the contact's current state).
		contactEmail: v.string(),
		contactFirstName: v.optional(v.string()),
		contactLastName: v.optional(v.string()),
		// `failed` ends a send whose action errored; `bounced` means a provider
		// accepted it and the receiver refused. See CONTEXT.md "Send status".
		status: campaignSendStatusValidator,
		// When the send was withdrawn with the rest of its campaign.
		cancelledAt: v.optional(v.number()),
		// Email provider message ID for tracking
		providerMessageId: v.optional(v.string()),
		// Highest accepted MTA pre-network routing handoff enqueued for this Send.
		mtaRoutingReentryAttempt: v.optional(v.number()),
		// Personalized content for this recipient (to preserve exactly what was sent)
		personalizedSubject: v.optional(v.string()),
		// A/B test variant tracking - "A" or "B" for test recipients
		abVariant: v.optional(abVariantValidator),
		// The send-time optimization arm this send was planned in; absent for a
		// campaign that was not optimized.
		sendTimeGroup: v.optional(sendTimeGroupValidator),
		// When the row was queued. Required here, optional on `transactionalSends`.
		queuedAt: v.number(),
		// sentAt … deletedBy: the tracking columns shared with transactionalSends.
		...sendTrackingFields,
		// Marks rows inserted by /seed/demo so they can be wiped on reset.
		seedTag: v.optional(v.string()),
	})
		.index('by_campaign', ['campaignId'])
		// The report's opened and clicked lists, newest first, at any campaign size.
		.index('by_campaign_and_opened_at', ['campaignId', 'openedAt'])
		.index('by_campaign_and_clicked_at', ['campaignId', 'clickedAt'])
		.index('by_contact', ['contactId'])
		.index('by_campaign_and_contact', ['campaignId', 'contactId'])
		.index('by_campaign_and_status', ['campaignId', 'status'])
		// Whether a campaign has queued mail no transport took yet, which is the
		// mail a pause can still hold (campaigns/pauseGuard.ts).
		.index('by_campaign_and_status_and_provider', ['campaignId', 'status', 'providerMessageId'])
		.index('by_provider_message_id', ['providerMessageId'])
		.index('by_campaign_and_variant', ['campaignId', 'abVariant'])
		// Global status index: lets systemHealth probe the queue depth (count of
		// 'queued' sends) with a bounded .take() instead of scanning every send.
		.index('by_status', ['status'])
		// The lost-send sweep (`delivery/stuckSendSweep.ts`): queued Sends with no
		// provider id, by first-attempt time, so it reads only the rows past their
		// deadline (and, with `firstAttemptAt` absent, the never-attempted ones).
		.index('by_status_provider_first_attempt', ['status', 'providerMessageId', 'firstAttemptAt'])
		// The sweep's no-feedback pass: queued Sends by first attempt, whatever
		// their provider id, of which it ends only the ones holding one.
		.index('by_status_first_attempt', ['status', 'firstAttemptAt']),

	// Checkpoint rows for large-audience campaign sends (see the table comment
	// above). One row per send walk (plain, A/B test cohort, or A/B winner
	// remainder); the orchestrator drives it page-by-page so no single query
	// resolves the whole audience.
	campaignSendJobs,

	// The browser copies behind "View in browser": one row per version of the mail
	// a campaign really sent, written by the page commit that first sent it
	// (campaigns/archiveQueries.ts). Languages and A/B variants each have their
	// own row, because all of them together do not fit in the campaign document.
	// The campaign's own `archiveHtmlContent` stays the copy a link without a
	// known version opens. Deleted with the campaign (campaigns/deletion.ts).
	campaignArchiveCopies: defineTable({
		campaignId: v.id('campaigns'),
		// The opaque version in the reader's link, a digest of what was sent.
		version: v.string(),
		// SNAPSHOT — what went out, composed for no one in particular: a copy is
		// shared by every reader of its version and carries no contact data.
		language: v.optional(v.string()),
		subject: v.string(),
		htmlContent: v.string(),
		createdAt: v.number(),
	}).index('by_campaign_and_version', ['campaignId', 'version']),

	// Resumable exact audience counts for the campaign wizard (see above).
	audienceCountJobs,

	// Write-sharded per-campaign send counters. Each send/delivered/opened/clicked/
	// bounced event bumps a RANDOM shard of (campaignId, shardKey) instead of the
	// single campaigns row, so a blast's per-recipient counter writes spread across
	// SHARD_COUNT rows instead of contending on one document (Convex OCC hotspot —
	// the send-lifecycle transition no longer retries on the campaign counter).
	// A rollup cron sums shards into campaigns.stats* (see campaigns/statShards.ts).
	campaignStatShards: defineTable({
		campaignId: v.id('campaigns'),
		shardKey: v.number(),
		...campaignShardedStatFields,
	}).index('by_campaign_and_shard', ['campaignId', 'shardKey']),

	// The organization's send-time histogram: every reader open and
	// click the contact profiles fold also lands on a RANDOM shard here, so the
	// writes spread like campaignStatShards'. The planner sums the shards for
	// contacts without enough history of their own. Aggregate counts only, no
	// per-contact data.
	sendTimeHistogramShards: defineTable({
		shardKey: v.number(),
		...sendTimeHistogramFields,
	}).index('by_shard', ['shardKey']),

	// Curated campaign sender addresses. A campaign may send from one of these
	// enabled addresses; a custom (off-list) from-address is allowed only when
	// `instanceSettings.isCustomCampaignSendersAllowed` is on. In BOTH branches the
	// address must sit on a verified sending domain — the write path
	// (`campaigns/senders.ts`) rejects unverified domains at insert/update time,
	// and the send-time preflight keeps the verified-domain gate as the floor.
	// Single-org-per-deployment: no `organizationId` column (mirrors `campaigns`
	// and the `instanceSettings` singleton). `email` is stored lowercased for
	// case-insensitive lookup.
	campaignSenders: defineTable({
		// Lowercased sender email address (e.g. "news@acme.com").
		email: v.string(),
		// Human-facing display name shown in the From header (e.g. "Acme News").
		displayName: v.optional(v.string()),
		// Whether this sender may currently be used. Disabled rows stay for
		// history but are rejected at send time.
		isEnabled: v.boolean(),
		// The sender pre-selected for new campaigns. At most one row is the
		// default; setting a new default clears the previous one.
		isDefault: v.boolean(),
		// Auth user id of the admin who created the row (audit trail).
		createdBy: v.string(),
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		// Case-insensitive lookup / uniqueness guard by lowercased address.
		.index('by_email', ['email']),
};
