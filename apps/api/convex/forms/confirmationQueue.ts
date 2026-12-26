/**
 * Form submission (module): the cap on confirmation mail one form can cause.
 *
 * A public form with double opt-in mails whatever address a visitor types, so a
 * botnet could aim the deployment's sending domain at thousands of strangers.
 * The per-IP limit on the endpoint does not stop many addresses at once. Each
 * form therefore has one `formConfirmationMail` bucket. A signup over it is
 * accepted like any other and its mail waits for a free slot, because a signup
 * peak looks the same as the start of a flood and must not lose anyone.
 * A small sender sees a few dozen signups on a normal day and a hundred at once
 * when a launch lands, so that burst goes out immediately. One mail a minute
 * after it limits what a flood does to the sending domain until the operator
 * sees it.
 *
 * `formEndpoints.confirmationsDelayedUntil` holds the slot of the last mail
 * that had to wait. It is what the Forms page shows, and how a full queue is
 * recognised. Turning the form off drops the waiting mail for good
 * (`dropWaitingConfirmations`): that is how an operator stops a flood. A mail
 * that a signup through another form waits for as well still goes out.
 */

import { v } from 'convex/values';
import type { MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import { setTokenIssueTime } from '../contacts/doiLifecycle';
import { DOI_TOKEN_TTL_MS } from '../contacts/doiLifecycleReducer';
import { isFeatureEnabled } from '../lib/featureFlags';
import { rateLimiter } from '../lib/rateLimiter';
import { batchGet } from '../_utils/batchLoader';

/**
 * The longest a confirmation mail may wait. Much later than this, a visitor no
 * longer connects the mail with the signup.
 */
export const MAX_CONFIRMATION_DELAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the form has no slot left within `MAX_CONFIRMATION_DELAY_MS`. The
 * intake then refuses the signup before it writes anything.
 */
export function isConfirmationQueueFull(form: Doc<'formEndpoints'>, now: number): boolean {
	return (form.confirmationsDelayedUntil ?? 0) - now >= MAX_CONFIRMATION_DELAY_MS;
}

/**
 * Send a form signup's confirmation mail now, or in the form's next free slot.
 * Called by the DOI lifecycle in the transaction that minted `token`.
 */
export const sendOrDelay = internalMutation({
	args: {
		formEndpointId: v.id('formEndpoints'),
		contactId: v.id('contacts'),
		email: v.string(),
		firstName: v.optional(v.string()),
		token: v.string(),
		siteUrl: v.string(),
	},
	handler: async (ctx, args): Promise<void> => {
		const { retryAfter } = await rateLimiter.limit(ctx, 'formConfirmationMail', {
			key: args.formEndpointId,
			reserve: true,
		});
		if (!retryAfter) {
			await ctx.scheduler.runAfter(0, internal.contacts.confirmationEmail.sendConfirmationEmail, {
				email: args.email,
				firstName: args.firstName,
				confirmationToken: args.token,
				siteUrl: args.siteUrl,
			});
			return;
		}
		const queuedAt = Date.now();
		const sendAt = queuedAt + Math.ceil(retryAfter);
		await ctx.db.patch(args.formEndpointId, { confirmationsDelayedUntil: sendAt });
		await setTokenIssueTime(ctx, args.contactId, sendAt);
		await ctx.scheduler.runAt(sendAt, internal.forms.confirmationQueue.sendDelayed, {
			formEndpointId: args.formEndpointId,
			contactId: args.contactId,
			token: args.token,
			siteUrl: args.siteUrl,
			queuedAt,
		});
	},
});

/**
 * Send a confirmation mail that waited, unless it was overtaken: the contact
 * confirmed, opted out or was deleted, the token lapsed, or a resend replaced
 * the token (and mailed the new one itself).
 *
 * If the form was turned off or deleted meanwhile, the mail is dropped and its
 * token lapses, unless a signup through another form waits for the same mail.
 */
export const sendDelayed = internalMutation({
	args: {
		formEndpointId: v.id('formEndpoints'),
		contactId: v.id('contacts'),
		token: v.string(),
		siteUrl: v.string(),
		queuedAt: v.number(),
	},
	handler: async (ctx, args): Promise<{ sent: boolean }> => {
		const contact = await ctx.db.get(args.contactId);
		if (!contact?.email || contact.deletedAt !== undefined) return { sent: false };
		if (contact.doiConfirmationToken !== args.token) return { sent: false };
		if ((contact.doiTokenExpiresAt ?? Infinity) < Date.now()) return { sent: false };

		const form = await ctx.db.get(args.formEndpointId);
		const dropped = !isOnSince(form, args.queuedAt);
		const wanted =
			(await isFeatureEnabled(ctx, 'forms')) &&
			(!dropped || (await isWaitingMailWanted(ctx, contact)));
		if (!wanted) {
			await lapseToken(ctx, contact);
			return { sent: false };
		}

		await ctx.scheduler.runAfter(0, internal.contacts.confirmationEmail.sendConfirmationEmail, {
			email: contact.email,
			firstName: contact.firstName,
			confirmationToken: args.token,
			siteUrl: args.siteUrl,
		});
		return { sent: true };
	},
});

/**
 * Whether the form is on and was not turned off at or after `since`. Turning a
 * form off ends the confirmation mail of its signups for good, also when it is
 * back on.
 */
export function isOnSince(form: Doc<'formEndpoints'> | null | undefined, since: number): boolean {
	if (!form?.isActive) return false;
	return Math.max(form.turnedOffAt ?? 0, form.confirmationsDroppedAt ?? 0) < since;
}

/** Signups read per token. A contact rarely has more than a few on one. */
export const MAX_SIGNUPS_PER_TOKEN = 200;

/**
 * Whether a signup through a form that is still on waits for the mail that
 * carries the contact's token. Every signup made while that mail waits shares
 * the token and gets no mail of its own, so the form that queued the mail does
 * not decide alone.
 */
async function isWaitingMailWanted(ctx: MutationCtx, contact: Doc<'contacts'>): Promise<boolean> {
	const dueAt = (contact.doiTokenExpiresAt ?? 0) - DOI_TOKEN_TTL_MS;
	const latest = await ctx.db
		.query('formSubmissions')
		.withIndex('by_confirmation_token_and_status', (q) =>
			q.eq('confirmationToken', contact.doiConfirmationToken).eq('status', 'pending_confirmation')
		)
		.order('desc')
		.take(MAX_SIGNUPS_PER_TOKEN);
	// Rows carried over from an earlier token keep that token's send time, so the
	// due time picks out the signups that wait for this mail.
	const signups = latest.filter((signup) => (signup.confirmationEmailSentAt ?? 0) >= dueAt);
	const forms = await batchGet(
		ctx,
		signups.map((signup) => signup.formEndpointId)
	);
	return signups.some((signup) => isOnSince(forms.get(signup.formEndpointId), signup.submittedAt));
}

/** Make the contact's token expire now. */
async function lapseToken(ctx: MutationCtx, contact: Doc<'contacts'>): Promise<void> {
	await setTokenIssueTime(ctx, contact._id, Date.now() - DOI_TOKEN_TTL_MS - 1);
}

/** When the contact's waiting confirmation mail goes out; undefined when none waits. */
export function waitingConfirmationDueAt(
	contact: Doc<'contacts'> | null,
	now: number
): number | undefined {
	if (contact?.doiConfirmationToken === undefined || contact.doiTokenExpiresAt === undefined) {
		return undefined;
	}
	const dueAt = contact.doiTokenExpiresAt - DOI_TOKEN_TTL_MS;
	return dueAt > now ? dueAt : undefined;
}

/**
 * Lapse the contact's token if the mail that carries it was dropped but its slot
 * has not come yet. Run before a signup asks for a confirmation, which would
 * otherwise share that token and be mailed nothing.
 */
export async function lapseDroppedToken(ctx: MutationCtx, contactId: Id<'contacts'>) {
	const contact = await ctx.db.get(contactId);
	const dueAt = waitingConfirmationDueAt(contact, Date.now());
	if (!contact || dueAt === undefined) return;
	if (!(await isWaitingMailWanted(ctx, contact))) await lapseToken(ctx, contact);
}

/**
 * Drop every confirmation mail the form still has waiting, and give it a fresh
 * bucket: the slots the dropped mail held would otherwise delay the signups
 * that come after the form is turned back on.
 */
export async function dropWaitingConfirmations(
	ctx: MutationCtx,
	form: Doc<'formEndpoints'>,
	now: number
): Promise<void> {
	if ((form.confirmationsDelayedUntil ?? 0) <= now) return;
	await ctx.db.patch(form._id, { confirmationsDelayedUntil: now, confirmationsDroppedAt: now });
	await rateLimiter.reset(ctx, 'formConfirmationMail', { key: form._id });
}

/** Whether a submission's confirmation mail was still waiting when the form was turned off. */
export function wasConfirmationDropped(
	form: Doc<'formEndpoints'>,
	submission: Pick<Doc<'formSubmissions'>, 'submittedAt' | 'confirmationEmailSentAt'>
): boolean {
	const droppedAt = form.confirmationsDroppedAt;
	if (droppedAt === undefined || submission.confirmationEmailSentAt === undefined) return false;
	return submission.submittedAt <= droppedAt && droppedAt < submission.confirmationEmailSentAt;
}
