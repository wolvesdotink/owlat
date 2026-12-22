import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import { activityMetadataValidator, segmentFiltersValidator } from '../lib/convexValidators';
import { contactActivityTypeValidator } from '../contactActivities/catalog';
import { contactSourceValidator } from '../lib/validators/contacts';
import { fieldTypeValidator } from '../lib/literalValidators';
import { sendTimeProfileValidator } from '../lib/validators/sendTime';

/**
 * Contact tables — CRM contacts + custom properties + activity timeline + relationships + segments.
 *
 * Spread into `defineSchema()` from schema.ts via `...contactTables`.
 */
export const contactTables = {
	// Contacts table - email marketing contacts belonging to organizations
	// DOI (double opt-in) is tracked at the contact level, not per-topic
	//
	// Cascade on permanent delete (after the soft-delete retention window):
	// every table that references a contact, and every table hanging off a
	// row the erasure deletes, declares delete / unlink / retain in
	// contacts/erasure/relations.ts. A schema coverage test fails when a new
	// reference lands without a declaration. See lib/contactMutations.ts.
	contacts: defineTable({
		// Optional because Contacts can arrive via non-email channels
		// (SMS/WhatsApp/phone/generic) and have no email signal at all.
		// When present, this is denormalized from the primary email-channel
		// `contactIdentities` row — `Contact resolution (module)` is the only
		// writer at create time. Lookup-by-identifier always goes through
		// `contactIdentities.by_identifier`, never `contacts.by_email`.
		email: v.optional(v.string()),
		firstName: v.optional(v.string()),
		lastName: v.optional(v.string()),
		source: contactSourceValidator,
		// Timezone for scheduling emails in recipient's local time (e.g., "America/New_York")
		timezone: v.optional(v.string()),
		// Preferred language for email content (e.g., "en", "de", "fr")
		language: v.optional(v.string()),
		// Internal customer notes. Editors may update this narrow interaction-
		// shaped field through contacts:annotate; full profile edits stay admin-only.
		notes: v.optional(v.string()),
		// Denormalized search field: "email firstname lastname" for full-text search
		searchableText: v.optional(v.string()),
		// Denormalized email-engagement flags, set monotonically by the contact
		// activity writer (`contactActivities/writer.ts`) on the first
		// `email_opened` / `email_clicked` activity. Segment + automation
		// `email_activity` conditions read these booleans off the already-loaded
		// contact row instead of scanning the unbounded `contactActivities` table
		// (the old preload `.take(50000)`'d it, silently dropping contacts past
		// row 50k). Absent (undefined) means "never" → false.
		hasOpened: v.optional(v.boolean()),
		hasClicked: v.optional(v.boolean()),
		// Running count of consecutive SOFT bounces (RFC 3463 4.x.x transient
		// failures, e.g. 5.2.2 mailbox-full) recorded against this recipient by
		// the **Send lifecycle (module)**. A soft bounce alone is not terminal —
		// the address may recover — but a chronically-4xx address must eventually
		// be suppressed (ESP "suppress-after-N-soft" practice). The lifecycle
		// increments this on every soft bounce, escalates to the blocklist once
		// it reaches `SOFT_BOUNCE_SUPPRESSION_THRESHOLD`, and resets it to 0 on
		// the next `delivered`. Absent (undefined) means 0.
		softBounceCount: v.optional(v.number()),
		// ─── Contact engagement score ───────────────
		// Cached 0-100 recency-weighted engagement score, produced by
		// `analytics/engagementScore.ts` and consumed by the MTA's priority bands
		// (80/50/20) and by the share controller's stratified assignment. ADDITIVE
		// and optional: legacy rows carry none of these fields and every reader
		// treats "absent" as "unmeasured", never as zero.
		engagementScore: v.optional(v.number()),
		// The timestamp `engagementScoreState` is as-of. Also the freshness stamp
		// the hourly backfill ranges over — the two are ALWAYS patched together,
		// because the cached accumulator is only meaningful relative to this
		// instant (see `decayState`).
		engagementScoreUpdatedAt: v.optional(v.number()),
		// Decayed accumulator behind the score. Cached so the hot path can fold a
		// new open/click in O(1) instead of re-reading the activity timeline.
		engagementScoreState: v.optional(
			v.object({
				raw: v.number(),
				softBounceRaw: v.number(),
				isSuppressed: v.boolean(),
				// `occurredAt` of the newest suppressing activity. Scopes the sticky
				// suppression to the recompute lookback window, so even a bounce
				// recorded in error ages out instead of pinning the contact to 0
				// forever.
				suppressedAt: v.optional(v.number()),
				// Identity (`kind:occurredAt`) of the newest activity folded into
				// the accumulator, so an immediately-redelivered provider webhook
				// is collapsed on the hot path exactly as the full recompute
				// collapses it. Absent until the first fold.
				lastFoldedKey: v.optional(v.string()),
			})
		),
		// When this contact usually reads campaign mail: a time-decayed histogram
		// of reader opens and clicks by local hour and weekday, folded in by
		// `analytics/sendTimeProfileSync.ts` and read by the send-time planner
		// (`campaigns/sendTimeOptimization.ts`). Absent until the first
		// engagement.
		sendTimeProfile: v.optional(sendTimeProfileValidator),
		// ─── Sunset policy ──────────────────────────
		// Where this contact sits on the sunset track, owned by
		// `contacts/sunsetEngine.ts`. ADDITIVE and optional: absent means
		// `engaged`, so legacy rows read as "on the normal track" and no
		// backfill is required.
		sunsetStage: v.optional(
			v.union(v.literal('engaged'), v.literal('reengagement'), v.literal('suppressed'))
		),
		// When `sunsetStage` last changed. Paired with the audit-log entry the
		// transition wrote, so "when did the engine do this" is answerable off
		// the contact row alone.
		sunsetStageAt: v.optional(v.number()),
		// Freshness stamp the daily sweep ranges over. Stamping it moves the row
		// out of the stale range — the range IS the cursor (same shape as the
		// engagement-score backfill), so a settled contact is not rescanned.
		sunsetEvaluatedAt: v.optional(v.number()),
		// Explicit operator override: while set, the sunset engine never moves
		// this contact. Also set by the restore path, so a restored contact is
		// not immediately re-suppressed by the next sweep.
		sunsetExemptAt: v.optional(v.number()),
		// Contact-level double opt-in status. Non-optional —
		// the Contact resolution (module) writes 'not_required' at create
		// time so undefined never appears in new rows. The DOI lifecycle
		// (module) is the only later writer.
		doiStatus: v.union(v.literal('not_required'), v.literal('pending'), v.literal('confirmed')),
		doiConfirmationToken: v.optional(v.string()),
		doiTokenExpiresAt: v.optional(v.number()),
		doiConfirmedAt: v.optional(v.number()),
		// Consent episode counter, written by the DOI lifecycle (module). Every
		// global opt-out ends the episode and increments it; undefined reads as
		// 0. A form-submission carry records the episode it started in and stops
		// once the counter moves, so rows queued before an opt-out never follow
		// a later signup's token.
		doiConsentEpisode: v.optional(v.number()),
		// Global marketing opt-out. Set when the Contact unsubscribes from ALL
		// topics at once (the public unsubscribe link / preference-center
		// "unsubscribe from everything") via `unsubscribeAllForContact` with no
		// `topicId`. Unlike topic membership (which segments ignore), this is a
		// contact-level signal the Audience resolution (module) consults so a
		// globally-unsubscribed Contact is never re-targeted by a matching
		// segment campaign (CAN-SPAM/GDPR). Marketing-only — it does NOT block
		// transactional sends the recipient explicitly requested; the
		// `blockedEmails` suppression list remains the boundary for those.
		// Cleared back to undefined when the Contact resubscribes to any topic.
		unsubscribedAt: v.optional(v.number()),
		// Source label populated when `doiStatus: 'confirmed'` was driven by the
		// **Contact import (module)** admin-attest path (e.g. 'mailchimp',
		// 'klaviyo', 'stripe', 'csv_admin'). Undefined on the token-keyed
		// confirm path.
		doiAttestedSource: v.optional(v.string()),
		// Soft-delete fields: when set, the row is considered deleted from the user's POV.
		// All list/lookup queries MUST filter `deletedAt === undefined`. A daily cron
		// permanently cascades to children after the 30-day retention window.
		deletedAt: v.optional(v.number()),
		deletedBy: v.optional(v.string()), // BetterAuth user id, or 'system' for automatic
		// Marks rows inserted by /seed/demo so they can be wiped on reset.
		seedTag: v.optional(v.string()),
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index('by_email', ['email'])
		// The live contact for an address (`findLiveContactByEmail`). A
		// soft-deleted row keeps its email until erasure, so `by_email` can hold
		// deleted rows that sort before the live one (an email edit keeps the
		// row's creation time). With `deletedAt` in the key the lookup is one
		// point read however many deleted rows share the address.
		.index('by_email_and_deleted_at', ['email', 'deletedAt'])
		.index('by_created_at', ['createdAt'])
		.index('by_doi_confirmation_token', ['doiConfirmationToken'])
		.index('by_deleted_at', ['deletedAt'])
		// Soft-delete browse index for the Listing engine: deletedAt
		// leads so `deletedAt === undefined` rides the index range and createdAt
		// orders within it — the page is never thinned by a post-filter.
		.index('by_deleted_at_and_created_at', ['deletedAt', 'createdAt'])
		// Staleness index for the hourly engagement-score backfill. Ascending
		// order puts never-scored rows first (a missing field sorts before every
		// number in a Convex index), then the stalest, so the cron walks a bounded
		// prefix of a range instead of collecting the table. Recomputing a contact
		// stamps `engagementScoreUpdatedAt = now`, which moves it out of the stale
		// range — the range IS the cursor, and it cannot go stale.
		.index('by_engagement_score_updated_at', ['engagementScoreUpdatedAt'])
		// Cursor index for the daily sunset sweep, the same shape as the
		// engagement-score staleness index above: ascending order puts
		// never-evaluated rows first (a missing field sorts before every number),
		// then the stalest. Evaluating a contact stamps `sunsetEvaluatedAt = now`,
		// which moves it out of the range — so the sweep resumes from where it
		// stopped without carrying a cursor row of its own.
		.index('by_sunset_evaluated_at', ['sunsetEvaluatedAt'])
		// The re-engagement TRACK, addressable. Moving a contact onto the track is
		// pointless if nobody can enumerate who is on it, and scanning `contacts`
		// for a stage is exactly the full-table walk this must not do — so the
		// stage gets its own index and `contacts.sunset.listSunsetStage` pages
		// over it.
		.index('by_sunset_stage', ['sunsetStage'])
		// SEALED-AT-REST NOTE (Sealed Mail E8b): `searchableText` here indexes contact
		// METADATA (name, email, company), not a sealed message body, so E8b at-rest
		// body sealing does not apply to it — it is intentionally plaintext for search.
		// See lib/atRestBodies.ts and apps/docs/content/en/3.developer/21.sealed-mail-at-rest.md.
		.searchIndex('search_contacts', {
			searchField: 'searchableText',
			// deletedAt is a filterField so the search path can drop soft-deleted
			// rows inside the index instead of post-filtering.
			filterFields: ['deletedAt'],
		}),

	// Contact Properties - custom fields that organizations can define for their contacts
	contactProperties: defineTable({
		key: v.string(), // Internal key (e.g., "company", "phone_number")
		label: v.string(), // Display label (e.g., "Company", "Phone Number")
		type: fieldTypeValidator,
		// True when the row was inserted by the **Contact import (module)**'s
		// integration-driven property-key policy (Mailchimp `merge_fields`,
		// Stripe `metadata`). Operators can review + rename + delete these
		// rows from the contact-properties UI.
		autoRegistered: v.optional(v.boolean()),
		autoRegisteredSource: v.optional(v.string()),
		// Set when a delete was requested. From then on the property is
		// hidden from pickers and closed to value writes while its
		// `contactPropertyDeletionJobs` row removes the value column in bounded
		// transactions; the row itself goes with the last values.
		deletionRequestedAt: v.optional(v.number()),
		createdAt: v.number(),
	}).index('by_key', ['key']),

	// Contact Property Values - stores the actual values for custom properties per contact
	contactPropertyValues: defineTable({
		contactId: v.id('contacts'),
		propertyId: v.id('contactProperties'),
		value: v.string(), // Stored as string, parsed based on property type
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index('by_contact', ['contactId'])
		.index('by_property', ['propertyId'])
		.index('by_contact_and_property', ['contactId', 'propertyId']),

	// One per contact property being deleted: the durable state of the
	// bounded cleanup chain in `contacts/propertyDeletion.ts`. Deleted together
	// with the property once its last value is gone.
	contactPropertyDeletionJobs: defineTable({
		propertyId: v.id('contactProperties'),
		// The member who asked for the deletion (from the session, never an arg).
		requestedBy: v.string(),
		// running  — a transaction chain is (or should be) working on it;
		// retrying — the last transaction failed and a retry is scheduled;
		// failed   — retries are exhausted; the hourly sweep or a repeated
		//            delete request re-arms it.
		status: v.union(v.literal('running'), v.literal('retrying'), v.literal('failed')),
		valuesDeleted: v.number(),
		transactions: v.number(),
		// Consecutive failed attempts; reset by the next committed batch.
		attempts: v.number(),
		// Values per transaction while recovering from a batch that hit a
		// platform limit: one after the failure, doubling with every commit,
		// absent once back at the full budget.
		rowCap: v.optional(v.number()),
		lastError: v.optional(v.string()),
		lastErrorAt: v.optional(v.number()),
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index('by_property', ['propertyId'])
		.index('by_status_and_updated_at', ['status', 'updatedAt']),

	// Contact Activities - tracks all activities and events for contacts.
	// Used to display the activity timeline on contact detail pages.
	// Activity-type literals live in `contactActivities/catalog.ts` — adding
	// a new activity type is a one-place change.
	contactActivities: defineTable({
		contactId: v.id('contacts'),
		activityType: contactActivityTypeValidator,
		// Activity metadata with type-specific details
		// email_sent: { campaignId, emailSubject }
		// email_opened: { campaignId, emailSubject }
		// email_clicked: { campaignId, linkUrl }
		// email_bounced: { campaignId, bounceType, errorMessage }
		// email_complained: { campaignId }
		// topic_subscribed: { topicId, topicName }
		// topic_unsubscribed: { topicId, topicName }
		// topic_confirmed: { topicId, topicName }
		// property_updated: { propertyKey, oldValue, newValue }
		// created: { source }
		metadata: v.optional(activityMetadataValidator),
		// Timestamp when the activity occurred
		occurredAt: v.number(),
	})
		.index('by_contact', ['contactId'])
		.index('by_contact_and_occurred_at', ['contactId', 'occurredAt'])
		// REPLACES the old `by_contact_and_type`, which was a strict prefix
		// of this key and had no caller left once the sunset engine needed the
		// ordering. That index ordered WITHIN its key by `_creationTime`, i.e. by
		// INSERTION, so a backfilled/imported batch of historical opens sorted
		// after a genuinely newer one and any bounded probe of it could report a
		// stale "newest engagement". Adding `occurredAt` to the key makes "the
		// newest open this contact ever had" an exact single-row read
		// (`.order('desc').first()`) instead of a heuristic — which matters
		// because that instant is what auto-suppression is computed from.
		//
		// SUPERSET, NOT SIBLING: an equality lookup on (contactId, activityType)
		// rides this index unchanged, so nothing was lost by dropping the shorter
		// one — and `contactActivities` is the highest-write table in the product,
		// where a redundant index is a permanent tax on every send.
		.index('by_contact_type_and_occurred_at', ['contactId', 'activityType', 'occurredAt']),

	// Sunset policies — per-topic tuning of the
	// re-engagement/auto-suppression windows owned by `contacts/sunsetPolicy.ts`.
	//
	// The engine's suppressions land on the SHIPPED `blockedEmails` list with
	// `reason: 'unengaged'` (schema/delivery.ts). That literal is distinct from
	// 'manual' on purpose: it is the ONLY reason the engine's one-action restore
	// path is allowed to remove — a hard bounce or a spam complaint is evidence
	// the engine did not produce and must not erase — and an operator reading
	// the blocklist has to be able to tell "never engaged" from "bounced" and
	// from "a human blocked this".
	//
	// The table holds OVERRIDES ONLY. An empty table is the supported, shipped
	// configuration: `SUNSET_POLICY_DEFAULTS` (enabled, 180/270) applies, so the
	// protection is on out of the box rather than waiting for someone to opt in.
	// `topicId: undefined` is the single deployment-wide row; a row WITH a
	// topicId layers on top of it for that topic's members. Every tunable is
	// optional so an override can change one field and inherit the rest.
	sunsetPolicies: defineTable({
		topicId: v.optional(v.id('topics')),
		isEnabled: v.optional(v.boolean()),
		reengageAfterDays: v.optional(v.number()),
		suppressAfterDays: v.optional(v.number()),
		// THE OPERATOR'S RE-ARM STAMP, on the deployment-wide row only.
		//
		// The sweep refuses to run when `Date.now()` is not corroborated by the
		// heartbeat it stamped on an earlier tick (`lastSweepAt` below) — and the
		// sweep is the only writer of that heartbeat, so a deployment that sat
		// paused for longer than the tolerance can never refresh it on its own:
		// the guard would latch
		// on forever. This field is the way out. An operator who has checked the
		// clock records that fact, and the sweep treats this instant as a second
		// corroboration source, so the next tick runs and starts writing fresh
		// stamps again. Absent on every deployment that never stalled.
		clockVerifiedAt: v.optional(v.number()),
		// THE SWEEP'S OWN HEARTBEAT, on the deployment-wide row only.
		//
		// `Date.now()` cannot check itself, so the sweep judges it against an
		// instant an EARLIER tick recorded. This is that instant: the head of every
		// tick that passed the clock check stamps it, so it is one write an hour on
		// one row. It deliberately does NOT live on the contacts it evaluated —
		// deriving it from the newest `contacts.by_sunset_evaluated_at` row instead
		// would drag the hot contacts index into the read set of the operator query
		// that reports the stall, and the sweep re-stamps up to a full tick's worth
		// of contacts every hour, so an open dashboard would re-run that query
		// roughly a thousand times an hour to render a banner a healthy deployment
		// never shows.
		lastSweepAt: v.optional(v.number()),
		// PRESENCE MEANS "the sweep is currently refusing to run". Set by the first
		// tick that aborts on an uncorroborated clock, cleared by the first tick
		// that passes — so the stall is a STORED FACT the operator query reads back
		// directly, rather than a `Date.now()` comparison recomputed inside a
		// reactive query (which, having no time input, would never re-evaluate on
		// an already-open page). Writes only on the transition, so a permanently
		// stalled deployment is not a permanent write source.
		clockStalledAt: v.optional(v.number()),
		createdAt: v.number(),
		updatedAt: v.number(),
	}).index('by_topic', ['topicId']),

	// The distinct domains of the oldest live contacts, on one row, so a delivery
	// reads one document instead of the contacts. Derived: a missing row is
	// scanned again. Written only through contacts/domainDirectory.ts.
	contactDomainDirectory: defineTable({
		domains: v.array(v.string()),
		contactCount: v.number(),
		// `_creationTime` of the last contact scanned, set once the window is full.
		windowEnd: v.optional(v.number()),
		scannedAt: v.number(),
	}),

	// Segments - saved contact filter configurations for reuse in campaigns
	segments: defineTable({
		name: v.string(),
		description: v.optional(v.string()),
		// Filter configuration
		filters: segmentFiltersValidator,
		// Cached count of matching contacts (updated periodically)
		cachedCount: v.optional(v.number()),
		cachedCountUpdatedAt: v.optional(v.number()),
		// Timestamps
		createdAt: v.number(),
		updatedAt: v.number(),
	}),

	// Contact Identities - multi-channel identity for contact unification
	contactIdentities: defineTable({
		contactId: v.id('contacts'),
		channel: v.string(), // 'email', 'phone', 'whatsapp', 'twitter', etc.
		identifier: v.string(), // email address, phone number, handle
		isPrimary: v.boolean(),
		verifiedAt: v.optional(v.number()),
		// Marks rows inserted by /seed/demo so they can be wiped on reset.
		seedTag: v.optional(v.string()),
		createdAt: v.number(),
	})
		.index('by_contact', ['contactId'])
		.index('by_identifier', ['channel', 'identifier']),

	// Contact Relationships - relationship graph between contacts
	contactRelationships: defineTable({
		fromContactId: v.id('contacts'),
		toContactId: v.id('contacts'),
		relationship: v.string(), // "manager_of", "colleague", "reports_to", etc.
		confidence: v.number(), // 0-1
		// Relationships are authored by hand from the contact's Relationships tab.
		// Kept as a literal (not a bare string) so a future extraction source can
		// be added back as an explicit branch of a union.
		source: v.literal('manual'),
		createdAt: v.number(),
	})
		.index('by_from', ['fromContactId'])
		.index('by_to', ['toContactId']),
};
