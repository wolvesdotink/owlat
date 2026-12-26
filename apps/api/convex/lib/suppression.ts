/**
 * Suppression lookup (helper) — the single read over `blockedEmails`.
 *
 * `blockedEmails` is the CAN-SPAM / Gmail-Yahoo honor-suppression boundary: a
 * recipient on it (hard bounce / spam complaint / manual block) must never
 * receive mail. Three send paths gate on it — the transactional intake
 * (`transactional/dispatch.ts`) and the non-campaign intake
 * (`delivery/nonCampaignIntake.ts`), both through the shared pre-row gate
 * sequence in `delivery/sendIntakeGates.ts`; and audience resolution
 * (`campaigns/audienceResolution.ts`, filtering in
 * `campaigns/audienceCandidates.ts`). Each KEEPS its own policy (return a
 * rejection / throw / filter-out), but they MUST agree on the lookup and on the
 * normalization of the address key, or a suppressed recipient leaks through one
 * path while another blocks it.
 *
 * A FOURTH read is the worker's last gate: `delivery/worker.ts` re-reads the
 * blocklist through `delivery/marketingDispatchGate.ts` immediately before
 * dispatching a campaign, automation or transactional envelope, to catch an
 * address blocked between resolution/intake and the worker running. It calls
 * `isSuppressed` with the scope the envelope was admitted under. The double opt-in
 * confirmation (`contacts/confirmationEmail.ts`) gates on the transactional scope.
 *
 * AND SEVERAL SEND PATHS DO NOT GATE AT ALL, which is worth knowing before
 * trusting this list to be exhaustive: the other system mail (`maintenance/systemMail.ts` —
 * account mail, alerts and test sends to members), Postbox personal outbound
 * (`mail/outbound/dispatch.ts`, `mail/deliveryHooks.ts`), member-only test
 * previews (`delivery/enqueueTestSend.ts`, which says so) and the scheduled seed
 * probe (`delivery/seedScheduledProbe.ts`). For those, the MTA's own Redis
 * suppression list is the only thing standing between a suppressed address and
 * a message. For account mail that is on purpose: a complaint about a campaign
 * must not withhold the password reset of a real account.
 *
 * This module owns that shared lookup + normalization:
 *   - `isSuppressed` — the point read for a single address (the per-send gate).
 *   - `loadSuppressedAmong` — indexed point reads for ONE page of candidate
 *     addresses (the campaign send walker's per-page gate).
 *   - `loadSuppressionSet` — the bulk read for the audience COUNT stream, which
 *     walks the whole audience in one execution anyway.
 *
 * Both fold the address through `normalizeEmail` (trim + lowercase) so the
 * `by_email` index lookup is exact regardless of how the caller received the
 * address — the blocklist stores normalized addresses, so the key must match.
 */

import type { QueryCtx, MutationCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { normalizeEmail } from './inputGuards';
import { isMarketingOnlyBlockReason } from '../delivery/suppressionMirror';
import type { BlockReason } from './literalValidators';
import { scheduleSuppressionMirror } from '../delivery/suppressionMirrorScheduler';
import { isSuppressionExpired } from '@owlat/shared/softBounceSuppression';
import { supersedesBlockedRow, writeBlockedRow } from '../blockedEmails/lookup';

/**
 * WHAT KIND OF MAIL is being gated.
 *
 * `'marketing'` (the default) is the strict reading: every blocklist row blocks.
 * Campaigns, automations and agent mail use it.
 *
 * `'transactional'` is the narrower one: rows whose reason is a MARKETING-ONLY
 * hygiene decision (`unengaged` — see `delivery/suppressionMirror.ts`) do NOT
 * block. Ignoring marketing engagement is not a request to stop receiving the
 * receipt, the password reset or the double-opt-in confirmation you just asked
 * for, and auto-suppressing a paying customer out of their own transactional
 * mail would be a far worse defect than the one auto-suppression fixes. Bounce
 * and complaint rows still block on this scope, because those are evidence
 * about the MAILBOX rather than about the mail.
 *
 * DEFAULTING TO THE STRICT SCOPE IS DELIBERATE: a new call site that forgets to
 * think about this gets the blocking behaviour, never the permissive one.
 */
export type SuppressionScope = 'marketing' | 'transactional';

/**
 * Is `rawEmail` on the suppression list for `scope`? A soft-bounce row counts
 * only until it expires (`@owlat/shared/softBounceSuppression`, the rule the
 * MTA mirror applies too); every other reason never expires. Normalizes the address to
 * the same lowercase+trim key the blocklist stores, then does a single
 * `by_email` point read. The point read is the right shape for the per-send gate
 * (one recipient per call); use {@link loadSuppressedAmong} for a page of
 * candidates.
 */
export async function isSuppressed(
	ctx: QueryCtx | MutationCtx,
	rawEmail: string,
	options?: { scope?: SuppressionScope | undefined }
): Promise<boolean> {
	const blocked = await ctx.db
		.query('blockedEmails')
		.withIndex('by_email', (q) => q.eq('email', normalizeEmail(rawEmail)))
		.first();
	if (blocked === null || isSuppressionExpired(blocked, Date.now())) return false;
	if ((options?.scope ?? 'marketing') === 'transactional') {
		return !isMarketingOnlyBlockReason(blocked.reason);
	}
	return true;
}

/**
 * Which of `rawEmails` are on the suppression list? One `by_email` point read
 * per DISTINCT normalized address, issued concurrently, so the cost of one page
 * of candidates scales with the page — never with the size of the blocklist.
 * The campaign send walker calls this on every page, which keeps the
 * "suppression mid-run" invariant: an address blocked between two hops is read
 * fresh on the later hop.
 *
 * Returns the normalized keys that are blocked. Membership tests MUST normalize
 * the candidate the same way (`normalizeEmail`). Nothing is truncated: every
 * address asked about is looked up, so an absent key means "no row", never
 * "not read". Marketing scope, like {@link loadSuppressionSet}: every blocklist
 * reason blocks.
 */
export async function loadSuppressedAmong(
	ctx: QueryCtx | MutationCtx,
	rawEmails: Iterable<string>
): Promise<ReadonlySet<string>> {
	const keys = new Set<string>();
	const now = Date.now();
	for (const raw of rawEmails) keys.add(normalizeEmail(raw));
	const hits = await Promise.all(
		[...keys].map(async (email) => {
			const row = await ctx.db
				.query('blockedEmails')
				.withIndex('by_email', (q) => q.eq('email', email))
				.first();
			return row === null || isSuppressionExpired(row, now) ? null : email;
		})
	);
	return new Set(hits.filter((email): email is string => email !== null));
}

/**
 * Load the whole suppression list into an in-memory set of normalized address
 * keys. For the audience COUNT stream, which checks every candidate of the
 * whole audience in one execution. A walk that works in pages checks each
 * page's addresses with {@link loadSuppressedAmong} instead, so its per-page
 * reads do not grow with the blocklist.
 *
 * Membership tests against the returned set MUST normalize the candidate the
 * same way (`normalizeEmail`) so the comparison agrees with the stored keys.
 *
 * SCOPE-BLIND BY DESIGN — unlike {@link isSuppressed}, this loader (and
 * {@link loadSuppressionSetBounded}, {@link loadSuppressedAmong}) carries no {@link SuppressionScope}: its
 * only callers resolve CAMPAIGN audiences, which are marketing scope, where
 * every blocklist reason blocks. A caller that needs the transactional reading
 * is doing a per-send gate and belongs on `isSuppressed`, not here.
 */
export async function loadSuppressionSet(
	ctx: QueryCtx | MutationCtx
): Promise<ReadonlySet<string>> {
	const records = await ctx.db.query('blockedEmails').collect(); // bounded: suppression list, one per blocked address
	const now = Date.now();
	return new Set(
		records.filter((b) => !isSuppressionExpired(b, now)).map((b) => normalizeEmail(b.email))
	);
}

/**
 * Add one address to the SHIPPED suppression list, then mirror it to the MTA's
 * Redis backstop — the two halves every existing suppression site already does
 * together (`delivery/sendLifecycle/effects.ts`'s `blocklist_insert`,
 * `blockedEmails/blocklist.add`). Callers that suppress programmatically go through here
 * instead of hand-rolling the pair, so a new suppression source cannot forget
 * the mirror and cannot invent a parallel suppression concept.
 *
 * IDEMPOTENT AND NEVER DESTRUCTIVE. An address already on the list is left
 * exactly as it is and `null` is returned: an existing `bounced` /
 * `complained` row carries stronger evidence than any later hygiene decision,
 * and downgrading it would be data loss. The one row that yields is a
 * soft-bounce row that expired or that the new reason outlasts
 * (`supersedesBlockedRow`).
 *
 * THE MIRROR IS SKIPPED FOR MARKETING-ONLY REASONS. The MTA's suppression list
 * is the LAST HOP — it sits under Convex and blocks everything, transactional
 * mail included — so a bulk-hygiene decision must not reach it. The Convex row
 * is the authoritative record either way, and every send path already gates on
 * it at the scope that path cares about.
 */
export async function suppressEmail(
	ctx: MutationCtx,
	args: {
		email: string;
		reason: BlockReason;
		bounceType?: 'hard' | 'soft' | undefined;
		notes?: string | undefined;
		/**
		 * The instant to stamp on the row. Callers that already hold a decision
		 * clock pass it, so the blocklist row and whatever else that decision
		 * writes cannot disagree about when it happened — and their fixtures stay
		 * deterministic. Defaults to `Date.now()`.
		 */
		now?: number | undefined;
	}
): Promise<Id<'blockedEmails'> | null> {
	const normalized = normalizeEmail(args.email);
	const existing = await ctx.db
		.query('blockedEmails')
		.withIndex('by_email', (q) => q.eq('email', normalized))
		.first();
	if (existing && !supersedesBlockedRow(existing, args, args.now ?? Date.now())) return null;

	const blockedEmailId = await writeBlockedRow(ctx, existing, {
		email: normalized,
		reason: args.reason,
		...(args.bounceType ? { bounceType: args.bounceType } : {}),
		...(args.notes ? { notes: args.notes } : {}),
		createdAt: args.now ?? Date.now(),
	});

	if (!isMarketingOnlyBlockReason(args.reason)) {
		await scheduleSuppressionMirror(ctx, {
			email: normalized,
			reason: args.reason,
			...(args.bounceType ? { bounceType: args.bounceType } : {}),
		});
	}

	return blockedEmailId;
}

/** A suppression set that may be INCOMPLETE, plus the fact of it. */
interface BoundedSuppressionSet {
	blockedEmails: ReadonlySet<string>;
	/**
	 * More than `limit` suppressed addresses exist, so the set is a SUBSET of the
	 * real blocklist. A caller filtering candidates through a subset lets some
	 * suppressed addresses through, which makes any "eligible" tally an
	 * OVER-count — it must never license a decision that a bigger audience would
	 * justify.
	 */
	truncated: boolean;
	/**
	 * ROWS actually read, including the truncation probe. Distinct from
	 * `blockedEmails.size`, which is the DE-DUPLICATED, truncated set: a caller
	 * charging a read budget must charge what the query read, not what survived
	 * it, or the "bound" under-counts exactly the reads it exists to cap.
	 */
	rowsRead: number;
}

/**
 * Bounded variant of {@link loadSuppressionSet} for callers that run inside a
 * MUTATION. `.collect()`ing the whole `blockedEmails` table there drops every
 * suppressed address into the mutation's OCC read set, so a concurrent
 * bounce/complaint write conflicts the mutation at COMMIT time — after any
 * fail-open `try/catch` has already returned.
 *
 * `limit` bounds the read; exceeding it is reported, never thrown.
 */
export async function loadSuppressionSetBounded(
	ctx: QueryCtx | MutationCtx,
	limit: number
): Promise<BoundedSuppressionSet> {
	const bound = Math.max(0, Math.floor(limit));
	// One extra row is the truncation probe: `bound + 1` rows means "more than
	// `bound` exist" without a second query.
	const records = await ctx.db.query('blockedEmails').take(bound + 1);
	const truncated = records.length > bound;
	const kept = truncated ? records.slice(0, bound) : records;
	const now = Date.now();
	return {
		blockedEmails: new Set(
			kept.filter((b) => !isSuppressionExpired(b, now)).map((b) => normalizeEmail(b.email))
		),
		truncated,
		rowsRead: records.length,
	};
}
