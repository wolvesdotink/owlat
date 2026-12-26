/**
 * Booking page: when the invite mails of a booking go out.
 *
 * Every booking and move takes one slot of the host's `bookingPerHost` limit
 * (lib/rateLimiter.ts). With no slot free, the booking still stands and the
 * guest's mail waits for the next one.
 */

import { internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { rateLimiter } from '../lib/rateLimiter';

/** A guest's mail never waits into the last hour before the meeting. */
const GUEST_MAIL_LEAD_MS = 60 * 60 * 1000;

/**
 * Take the host's next mail slot for a meeting at `startAt`: when the guest's
 * mail goes out, or `null` when no slot is left and the booking must be refused.
 */
export async function takeGuestMailSlot(
	ctx: MutationCtx,
	userId: string,
	startAt: number,
	now: number
) {
	const slot = await rateLimiter.limit(ctx, 'bookingPerHost', { key: userId, reserve: true });
	if (!slot.ok) return null;
	const freeAt = now + Math.ceil(slot.retryAfter ?? 0);
	return Math.max(now, Math.min(freeAt, startAt - GUEST_MAIL_LEAD_MS));
}

/**
 * Queue the invite mails of a booking or a move. The host's goes out at once,
 * so a full mail limit never hides a meeting from them.
 */
export async function queueInvites(
	ctx: MutationCtx,
	mail: {
		bookingId: Id<'bookings'>;
		kind: 'confirmed' | 'rescheduled';
		sequence: number;
		manageToken: string;
	},
	guestMailAt: number,
	now: number
) {
	const { send } = internal.booking.emails;
	if (guestMailAt <= now) {
		await ctx.scheduler.runAfter(0, send, mail);
		return;
	}
	const { manageToken: _guestOnly, ...hostMail } = mail;
	await ctx.scheduler.runAfter(0, send, { ...hostMail, reader: 'host' });
	await ctx.scheduler.runAt(guestMailAt, send, { ...mail, reader: 'guest' });
}
