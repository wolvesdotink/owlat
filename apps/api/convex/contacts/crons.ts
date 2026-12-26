/**
 * Contact-hygiene crons.
 *
 * These schedules all do the same KIND of work — keeping the contact book
 * honest between user actions — and they were the tail of a `crons.ts` that had
 * reached the ~500 LOC split threshold CONVENTIONS.md sets. Registration still
 * happens at module load from `crons.ts`; only the grouping moved, so the four
 * original jobs kept their names, cadences and arguments byte-for-byte.
 */

import type { cronJobs } from 'convex/server';
import { internal } from '../_generated/api';

type Crons = ReturnType<typeof cronJobs>;

export function registerContactHygieneCrons(crons: Crons): void {
	// Permanently delete soft-deleted contacts whose 30-day retention has expired.
	// Cascades to contact-owned children and nulls out FKs in append-only tables.
	crons.interval(
		'cleanup soft-deleted contacts',
		{ hours: 24 },
		internal.contacts.contacts.cleanupSoftDeletedContacts,
		{}
	);

	// Auto-merge unambiguous duplicate contacts (same email/phone across two
	// contacts) every 6 hours. Single-org hygiene; bounded per run.
	crons.interval(
		'auto-merge duplicate contacts',
		{ hours: 6 },
		internal.contacts.identities.autoMergeDuplicates,
		{ limit: 20 }
	);

	// Re-project stale contact engagement scores so a score decays on the clock,
	// not only when the contact acts. Bounded per tick IN DOCUMENTS (each contact
	// costs up to 500 activity reads), which is why this is hourly rather than
	// nightly: capacity comes from ticks, and `BACKFILL_CONTACTS_PER_HOUR` states
	// the resulting ceiling.
	crons.interval(
		'backfill contact engagement scores',
		{ hours: 1 },
		internal.analytics.engagementScoreSync.backfillEngagementScores,
		{}
	);

	// Sunset policy: move contacts that have ignored
	// every message for the configured window onto the re-engagement track, then
	// auto-suppress them. Bounded per tick (`SUNSET_CONTACTS_PER_TICK`) and
	// resumable from its index cursor. HOURLY, not daily: `SUNSET_STALE_MS`
	// already pins each individual contact to at most one evaluation a day, so
	// the cadence buys THROUGHPUT — a daily tick would cap the whole deployment
	// at 1000 contacts a day, leaving any larger list permanently behind its own
	// stale range.
	crons.interval(
		'sweep contact sunset policy',
		{ hours: 1 },
		internal.contacts.sunsetSweep.sweepSunsetPolicy,
		{}
	);

	// Recover a missing cached contact count (new or restored instance). The
	// dashboards show the count as pending instead of scanning; this starts the
	// bounded recount that fills it in. One read while a count is cached.
	crons.interval(
		'recover missing contact count',
		{ minutes: 10 },
		internal.contacts.countReconcile.recoverMissingCount,
		{}
	);

	// Contact property deletion: restart cleanup chains that went quiet
	// and re-arm failed ones. A deletion normally finishes on its own chain;
	// this only recovers a crashed action or a lost schedule.
	crons.interval(
		'resume stalled contact property deletions',
		{ hours: 1 },
		internal.contacts.propertyDeletion.resumeStalled,
		{}
	);

	// Topic deletion: the same recovery for memberships still to be deleted.
	crons.interval(
		'resume stalled topic deletions',
		{ hours: 1 },
		internal.topics.deletion.resumeStalled,
		{}
	);

	// Integration imports (Mailchimp, Stripe, Mandrill): re-issue the current
	// page of a running import whose hop was lost, or end the run with a reason
	// after a few tries, so a stranded run cannot block every later import.
	// Bounded; finds nothing in steady state (integrationImports/recovery.ts).
	crons.interval(
		'recover stalled integration imports',
		{ minutes: 10 },
		internal.integrationImports.recovery.recoverStalledImports,
		{}
	);
}
