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
	gmailPromotionValidator,
} from '../lib/validators/campaigns';
import { sendTrackingFields } from '../lib/validators/send';
import {
	sendTimeGroupValidator,
	sendTimeHistogramFields,
	sendTimeOptimizationValidator,
} from '../lib/validators/sendTime';
import { campaignSendJobTables } from './campaignSendJobs';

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
		// Today's Upcoming band: live (not deleted) scheduled campaigns, soonest first.
		.index('by_deleted_at_and_status_and_scheduled_at', ['deletedAt', 'status', 'scheduledAt'])
		.index('by_status_sent_at', ['status', 'sentAt'])
		// Live sends newest first (overview, comparisons, assistant stats): the
		// range skips Recently deleted rows before any limit is applied.
		.index('by_deleted_at_and_status_and_sent_at', ['deletedAt', 'status', 'sentAt'])
		.index('by_archive_token', ['archiveToken'])
		.index('by_gmail_promotion_image', ['gmailPromotion.image.mediaAssetId'])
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
		// The "Outgoing mail" page (`delivery/outgoing.ts`): live sends newest first,
		// all of them or one status, so a page reads no erased row.
		.index('by_deleted_at', ['deletedAt'])
		.index('by_deleted_at_and_status', ['deletedAt', 'status'])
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

	// Checkpoint rows for large-audience campaign sends, one per send walk.
	...campaignSendJobTables,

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
