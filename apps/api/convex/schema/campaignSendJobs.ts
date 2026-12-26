import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import { audienceValidator } from '../campaigns/audience';
import { abVariantValidator } from '../lib/literalValidators';
import {
	campaignUnreachedCountValidator,
	engagementPassValidator,
	heldBackValidator,
} from '../lib/validators/campaigns';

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
export const campaignSendJobTables = {
	campaignSendJobs: defineTable({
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
		// order. Set by the walk's first committed page, or by a later one that finds a
		// mailbox provider narrowed, and never removed while the walk runs, because a plain walk goes on from its cursor and would miss
		// everyone an ordered one has only passed over.
		engagementPass: v.optional(engagementPassValidator),
		// Set once the walk leaves out a contact whose mailbox provider has no room that
		// day, until a last pass ends without leaving anyone out.
		heldBack: v.optional(heldBackValidator),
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
		// What `planDayKey` had room for when the walk began it. Only for a day that
		// is limited by a relay's account, whose remainder is counted live.
		planDayCapacity: v.optional(v.number()),
		// The part of `enqueuedToday` that goes to each mailbox provider. Only kept
		// while the MTA is narrowed for one (`campaigns/providerRoom.ts`).
		enqueuedTodayByProvider: v.optional(v.record(v.string(), v.number())),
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
		.index('by_phase_updatedAt', ['phase', 'updatedAt']),
};
