import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import { ARRIVAL_FILTER_ACTION_TYPES } from '@owlat/shared/arrival';
import { mailboxJobFields } from '../lib/validators/mail';
import { filterAiConditionValidator, filterOriginValidator } from '../lib/validators/arrival';
import { literalUnion } from '../lib/literalUnion';

/** Field record of `mailVacationResponders`, shared with the functions that write it. */
export const mailVacationRespondersFields = {
	mailboxId: v.id('mailboxes'),
	isEnabled: v.boolean(),
	subject: v.string(),
	bodyText: v.string(),
	bodyHtml: v.optional(v.string()),
	startAt: v.optional(v.number()),
	endAt: v.optional(v.number()),
	replyIntervalDays: v.number(), // anti-loop: max once-per-N-days per sender
	createdAt: v.number(),
	updatedAt: v.number(),
};

/**
 * One condition of a mail filter. Owned here, beside the table that persists it;
 * `mail/filters.ts` imports it for its mutation args so the two can never drift.
 */
export const mailFilterConditionValidator = v.object({
	field: v.union(
		v.literal('from'),
		v.literal('to'),
		v.literal('cc'),
		v.literal('subject'),
		v.literal('body'),
		v.literal('header'),
		v.literal('size'),
		v.literal('hasAttachment')
	),
	headerName: v.optional(v.string()),
	op: v.union(
		v.literal('contains'),
		v.literal('notContains'),
		v.literal('equals'),
		// `from` only: the address is at exactly this domain, no subdomain.
		v.literal('domainIs'),
		v.literal('matches'),
		v.literal('greaterThan'),
		v.literal('lessThan'),
		v.literal('isTrue')
	),
	value: v.optional(v.string()),
	valueNumber: v.optional(v.number()),
});

/** One action of a mail filter (see `mailFilterConditionValidator`). */
export const mailFilterActionValidator = v.object({
	type: v.union(
		v.literal('moveToFolder'),
		v.literal('addLabel'),
		v.literal('markRead'),
		v.literal('markFlagged'),
		v.literal('forward'),
		v.literal('delete'),
		// Split inbox (idea 24): file the message into a NAMED SECTION of
		// the inbox instead of moving it out of sight. The message stays in
		// Inbox — `pinnedSection` on the row is the only thing that changes —
		// so a section is a reading arrangement, never a hiding place.
		v.literal('pinToSection'),
		v.literal('discard'),
		// Keep the named sender's proven mail out of Spam (mail/senderTrust.ts).
		v.literal('neverSpam'),
		// Read on arrival: sendToDigest, placeInUpdates,
		// placeInNeedsMe, archiveAfter, notify. Placement-only or delayed;
		// never applied by the manual delivery pass or a retroactive run.
		...literalUnion(ARRIVAL_FILTER_ACTION_TYPES).members
	),
	folderId: v.optional(v.id('mailFolders')),
	labelId: v.optional(v.id('mailLabels')),
	forwardTo: v.optional(v.string()),
	// For `pinToSection` — the section's display name, which IS its
	// identity (there is no section table; the set of sections is derived
	// from the enabled filters that name one).
	sectionName: v.optional(v.string()),
	// For `archiveAfter`: hours after arrival, 1..720.
	hours: v.optional(v.number()),
});

/**
 * ONE grouping level (idea 39): `all` AND-s the conditions, `any` OR-s
 * them. Absent = `all`, which is exactly the pre-toggle behavior, so no
 * existing filter changes meaning. There is deliberately no nesting —
 * mixed AND/OR trees are a second grammar, and "define two filters" has
 * always been the escape hatch.
 */
export const mailFilterMatchTypeValidator = v.union(v.literal('all'), v.literal('any'));

/**
 * Server-side rules: filters and their run jobs, aliases, forwarding
 * and vacation responders.
 *
 * Spread into `mailTables` from schema/mail.ts.
 */
export const mailRulesTables = {
	mailFilters: defineTable({
		mailboxId: v.id('mailboxes'),
		name: v.string(),
		isEnabled: v.boolean(),
		priority: v.number(), // lower number runs first
		conditions: v.array(mailFilterConditionValidator),
		actions: v.array(mailFilterActionValidator),
		matchType: v.optional(mailFilterMatchTypeValidator),
		stopProcessing: v.boolean(),
		// Read on arrival: what the person typed (sealed), an
		// AI condition R2 answers, where the rule came from (absent = manual) and
		// a revision every edit bumps, so a pending answer binds to one version.
		sourceText: v.optional(v.string()),
		aiCondition: v.optional(filterAiConditionValidator),
		origin: v.optional(filterOriginValidator),
		revision: v.optional(v.number()),
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index('by_mailbox', ['mailboxId'])
		.index('by_mailbox_and_priority', ['mailboxId', 'priority']),

	// Resumable "run this filter on existing mail" job.
	//
	// A new filter has never seen the backlog that motivated it. This walks
	// `mailMessages` by cursor, re-evaluates ONE filter's conditions per page and
	// applies its SAFE actions (label / move / mark read / mark flagged) — never
	// `forward`, `delete` or `discard`, which are irreversible and were authored
	// for the inbound moment, not for a retroactive sweep over years of mail.
	//
	// One row per filter (`by_filter`), so re-running resumes or restarts rather
	// than forking a second walk; the row is the progress readout and the cancel
	// switch. Same columns as `mailAttachmentBackfillJobs` (`mailboxJobFields`),
	// with the lifecycle in `mail/_jobLifecycle.ts`.

	mailFilterRunJobs: defineTable({
		mailboxId: v.id('mailboxes'),
		filterId: v.id('mailFilters'),
		...mailboxJobFields,
		matchedCount: v.number(),
	})
		.index('by_filter', ['filterId'])
		.index('by_mailbox', ['mailboxId']),

	// Aliases — alternate addresses (e.g. marcel+sales@hl.camp) that
	// deliver into the same mailbox. Cheap rewrites at the MX layer.

	mailAliases: defineTable({
		alias: v.string(), // canonical lowercase
		targetMailboxId: v.id('mailboxes'),
		organizationId: v.string(),
		createdAt: v.number(),
	})
		.index('by_alias', ['alias'])
		.index('by_target', ['targetMailboxId']),

	// External-forwarding rule. On hosted delivery the message is forwarded to
	// `forwardTo` and also kept in the mailbox. `keepLocalCopy` is not read:
	// new rules store `true`, and a stored `false` changes nothing.

	mailForwarding: defineTable({
		mailboxId: v.id('mailboxes'),
		forwardTo: v.string(),
		keepLocalCopy: v.boolean(),
		isEnabled: v.boolean(),
		createdAt: v.number(),
		updatedAt: v.number(),
	}).index('by_mailbox', ['mailboxId']),

	// RFC 3834-compliant vacation auto-responder.

	mailVacationResponders: defineTable(mailVacationRespondersFields).index('by_mailbox', [
		'mailboxId',
	]),

	// Per-(mailbox, address) record so the responder doesn't reply to the
	// same person more than once within `replyIntervalDays`. One reply writes a
	// row for the address it went to and one for the `From:` address.

	mailVacationLog: defineTable({
		mailboxId: v.id('mailboxes'),
		senderEmail: v.string(),
		repliedAt: v.number(),
	}).index('by_mailbox_and_sender', ['mailboxId', 'senderEmail']),

	// Personal address book — distinct from CRM `contacts` (which is
	// org-shared). Auto-populated as the user composes / replies, and
	// surfaceable in the To/Cc/Bcc autocomplete.
};
