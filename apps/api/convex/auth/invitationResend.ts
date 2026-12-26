/**
 * Server-side throttle for re-sending organization invitation emails.
 *
 * The choke point is `enforceResendThrottle` — an INTERNAL mutation invoked from
 * the `sendInvitationEmail` hook in `auth/auth.ts`, so EVERY send path passes
 * through it: the first invite, a cooperating-client resend, and a raw
 * `POST /api/auth/organization/invite-member` with `resend: true`. It stamps the
 * last-sent time on the initial send and throws inside the cooldown, so no client
 * (or direct API loop) can spam an invitee below the 1-per-minute floor.
 *
 * `throttleResend` is the CLIENT-facing pre-check only: a read-only guard the UI
 * calls before triggering BetterAuth's resend so it can surface a friendly
 * "wait Ns" toast instead of a swallowed background failure. It never writes —
 * the hook owns the stamp — so it can't desync the real cooldown.
 *
 * The copyable accept link is always available regardless, so this rate-limits
 * the *email* only, never access to the invite.
 */

import { v } from 'convex/values';
import { components } from '../_generated/api';
import { internalQuery } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { adminMutation, adminQuery } from '../lib/authedFunctions';
import { throwRateLimited } from '../_utils/errors';

// A single invitation may trigger at most one send email (initial or resend) per
// minute — the initial send counts, so a resend seconds later is refused.
const RESEND_COOLDOWN_MS = 60_000;

/** Seconds remaining before `lastSentAt` clears the cooldown, or 0 if elapsed. */
function cooldownRemaining(lastSentAt: number, now: number): number {
	const elapsed = now - lastSentAt;
	if (elapsed >= RESEND_COOLDOWN_MS) return 0;
	return Math.ceil((RESEND_COOLDOWN_MS - elapsed) / 1000);
}

/**
 * THE enforcement choke point. Called from the `sendInvitationEmail` hook for
 * every invitation email (initial + resend, from any client). Throws
 * `rateLimited` when the same invitation was sent less than `RESEND_COOLDOWN_MS`
 * ago; otherwise stamps the send time so the next send is measured from now, and
 * returns it.
 *
 * Internal-only: the BetterAuth hook hands us a real, existing invitation, so
 * there is no unvalidated-id path here.
 */
export const enforceResendThrottle = internalMutation({
	args: {
		invitationId: v.string(),
		organizationId: v.string(),
	},
	handler: async (ctx, args): Promise<number> => {
		const now = Date.now();
		const existing = await ctx.db
			.query('invitationResends')
			.withIndex('by_invitation', (q) => q.eq('invitationId', args.invitationId))
			.first();

		if (existing) {
			const retryAfter = cooldownRemaining(existing.lastSentAt, now);
			if (retryAfter > 0) {
				throwRateLimited(
					`Please wait ${retryAfter}s before resending this invitation.`,
					retryAfter
				);
			}
			await ctx.db.patch(existing._id, { lastSentAt: now, mailErrorCode: undefined });
		} else {
			await ctx.db.insert('invitationResends', {
				invitationId: args.invitationId,
				organizationId: args.organizationId,
				lastSentAt: now,
			});
		}
		return now;
	},
});

/**
 * Whether an invitation mail that was refused at `sentAt` should still be tried
 * again: the invitation is open, and nobody has sent it anew since, which mails
 * the same link.
 */
export const isMailStillWanted = internalQuery({
	args: { id: v.string(), sentAt: v.number() },
	handler: async (ctx, { id, sentAt }): Promise<boolean> => {
		const row = await ctx.db
			.query('invitationResends')
			.withIndex('by_invitation', (q) => q.eq('invitationId', id))
			.first();
		if (row?.lastSentAt !== sentAt) return false;
		const invitation = (await ctx.runQuery(components.betterAuth.adapter.findOne, {
			model: 'invitation',
			where: [{ field: '_id', value: id }],
		})) as { status?: string } | null;
		return invitation?.status === 'pending';
	},
});

/**
 * Note at the invitation that the mail sent at `sentAt` was given up on. A mail
 * sent anew since then has its own outcome, so the older one is not noted.
 */
export const recordMailFailure = internalMutation({
	args: { id: v.string(), sentAt: v.number(), errorCode: v.string() },
	handler: async (ctx, { id, sentAt, errorCode }): Promise<void> => {
		const row = await ctx.db
			.query('invitationResends')
			.withIndex('by_invitation', (q) => q.eq('invitationId', id))
			.first();
		if (row?.lastSentAt === sentAt) await ctx.db.patch(row._id, { mailErrorCode: errorCode });
	},
});

/** Kept apart from `CONFIGURATION`, a missing transport: it is fixed in another place. */
const NO_SYSTEM_SENDER = 'NO_SYSTEM_SENDER';

/**
 * Note that an invitation could not be mailed because the install has no sender.
 * No mail left, so the resend cooldown is neither started nor reset.
 */
export const recordNoSender = internalMutation({
	args: { invitationId: v.string(), organizationId: v.string() },
	handler: async (ctx, { invitationId, organizationId }): Promise<void> => {
		const row = await ctx.db
			.query('invitationResends')
			.withIndex('by_invitation', (q) => q.eq('invitationId', invitationId))
			.first();
		if (row) await ctx.db.patch(row._id, { mailErrorCode: NO_SYSTEM_SENDER });
		else {
			await ctx.db.insert('invitationResends', {
				invitationId,
				organizationId,
				lastSentAt: 0,
				mailErrorCode: NO_SYSTEM_SENDER,
			});
		}
	},
});

/** More invitations than one organization has open at a time (BetterAuth stops at 100). */
const MAX_LISTED_INVITATIONS = 200;

/** Which of these invitations were given up on by mail, and the code of the failure. */
// authz: admin — adminQuery gates the read on `organization:manage`; a row of
// another organization is left out.
export const listMailFailures = adminQuery({
	args: { invitationIds: v.array(v.string()) },
	handler: async (ctx, { invitationIds }, session) => {
		const rows = await Promise.all(
			invitationIds.slice(0, MAX_LISTED_INVITATIONS).map((id) =>
				ctx.db
					.query('invitationResends')
					.withIndex('by_invitation', (q) => q.eq('invitationId', id))
					.first()
			)
		);
		return rows.flatMap((row) =>
			row?.mailErrorCode !== undefined && row.organizationId === session.activeOrganizationId
				? [{ invitationId: row.invitationId, errorCode: row.mailErrorCode }]
				: []
		);
	},
});

/**
 * Client-facing pre-check for the "Resend" button. READ-ONLY: it reports whether
 * the cooldown has elapsed (throwing the friendly rate-limit error when it has
 * not) without touching the stamp, so the actual send — which the hook gates and
 * records — stays the single source of truth. Returns `{ ok: true }` when a
 * resend is currently permitted.
 */
export const throttleResend = adminMutation({
	args: {
		invitationId: v.string(),
	},
	handler: async (ctx, args, session) => {
		const row = await ctx.db
			.query('invitationResends')
			.withIndex('by_invitation', (q) => q.eq('invitationId', args.invitationId))
			.first();

		// Scope the read to the caller's org: a row for another organization is
		// treated the same as "no row", so the cooldown never leaks across tenants.
		const existing = row?.organizationId === session.activeOrganizationId ? row : null;

		if (existing) {
			const retryAfter = cooldownRemaining(existing.lastSentAt, Date.now());
			if (retryAfter > 0) {
				throwRateLimited(
					`Please wait ${retryAfter}s before resending this invitation.`,
					retryAfter
				);
			}
		}

		return { ok: true as const };
	},
});
