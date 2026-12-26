/**
 * Vacation auto-responder (RFC 3834-compliant).
 *
 * One responder per mailbox at most, and only for a mailbox whose mail Owlat
 * receives itself (`./hostedDeliveryRules`). The actual delivery-time logic
 * lives in deliveryHooks.runPostDelivery; this module exposes the CRUD
 * surface plus the internal load / dedup-log helpers it consumes.
 *
 * Quarantined or trashed mail, and mail whose return path nothing
 * authenticates, draws no reply: deliveryPipeline/mailboxDecision decides that.
 *
 * Anti-loop guards (all applied in deliveryHooks.runPostDelivery):
 *   - skip if message is automated: Auto-Submitted (RFC 3834 §3),
 *     List-Id (mailing list), or auto Precedence — via isAutomatedMail
 *   - skip if sender == self
 *   - skip if the SMTP return-path is null/empty (bounce/DSN; RFC 3834 §2,
 *     RFC 5321 §4.5.5) or there is no sender address to reply to
 *   - skip if the responder window is currently outside [startAt, endAt]
 *   - skip if we've already replied to this return path or this `From:` address
 *     within `replyIntervalDays`, or a reply to one of them is still waiting
 *     for the MTA
 */

import { v } from 'convex/values';
import type { Id } from '../_generated/dataModel';
import { internalQuery, type MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { publicQuery } from '../lib/authedFunctions';
import { postboxMutation } from './_helpers';
import { requireMailboxAccess } from './permissions';
import { throwForbidden, throwInvalidInput } from '../_utils/errors';
import { pick } from '../lib/validators/fields';
import { mailVacationRespondersFields } from '../schema/mailRules';
import { assertRunsDeliveryRules } from './hostedDeliveryRules';
import { chargeMailboxSend } from './sendingLimit';

const DEFAULT_REPLY_INTERVAL_DAYS = 7;

// public: soft-auth — returns empty for anonymous; mailbox access is still enforced in-handler
export const get = publicQuery({
	args: { mailboxId: v.id('mailboxes') },
	handler: async (ctx, args) => {
		const owned = await requireMailboxAccess(ctx, args.mailboxId);
		if (!owned.ok) return null;
		return ctx.db
			.query('mailVacationResponders')
			.withIndex('by_mailbox', (q) => q.eq('mailboxId', args.mailboxId))
			.first();
	},
});

export const upsert = postboxMutation({
	args: {
		...pick(mailVacationRespondersFields, [
			'mailboxId',
			'isEnabled',
			'subject',
			'bodyText',
			'bodyHtml',
			'startAt',
			'endAt',
		]),
		// Unset or non-positive falls back to DEFAULT_REPLY_INTERVAL_DAYS.
		replyIntervalDays: v.optional(mailVacationRespondersFields.replyIntervalDays),
	},
	handler: async (ctx, args) => {
		// Vacation auto-reply is a mailbox-wide setting — owner-grade.
		const owned = await requireMailboxAccess(ctx, args.mailboxId, 'owner');
		if (!owned.ok) throwForbidden('Mailbox not accessible');
		assertRunsDeliveryRules(owned.mailbox);

		const trimmedSubject = args.subject.trim();
		if (!trimmedSubject) throwInvalidInput('Subject required');
		const trimmedBody = args.bodyText.trim();
		if (!trimmedBody) throwInvalidInput('Body required');
		if (args.startAt && args.endAt && args.endAt < args.startAt) {
			throwInvalidInput('endAt must be after startAt');
		}

		const existing = await ctx.db
			.query('mailVacationResponders')
			.withIndex('by_mailbox', (q) => q.eq('mailboxId', args.mailboxId))
			.first();

		const now = Date.now();
		const data = {
			mailboxId: args.mailboxId,
			isEnabled: args.isEnabled,
			subject: trimmedSubject,
			bodyText: trimmedBody,
			bodyHtml: args.bodyHtml,
			startAt: args.startAt,
			endAt: args.endAt,
			replyIntervalDays:
				args.replyIntervalDays !== undefined && args.replyIntervalDays > 0
					? args.replyIntervalDays
					: DEFAULT_REPLY_INTERVAL_DAYS,
			updatedAt: now,
		};

		if (existing) {
			await ctx.db.patch(existing._id, data);
			return existing._id;
		}
		return ctx.db.insert('mailVacationResponders', { ...data, createdAt: now });
	},
});

export const remove = postboxMutation({
	args: { mailboxId: v.id('mailboxes') },
	handler: async (ctx, args) => {
		const owned = await requireMailboxAccess(ctx, args.mailboxId, 'owner');
		if (!owned.ok) throwForbidden('Not accessible');
		const existing = await ctx.db
			.query('mailVacationResponders')
			.withIndex('by_mailbox', (q) => q.eq('mailboxId', args.mailboxId))
			.first();
		if (existing) await ctx.db.delete(existing._id);
	},
});

// ── Internal helpers used by mailDelivery.deliverToMailbox ────────

export const internalLoad = internalQuery({
	args: { mailboxId: v.id('mailboxes') },
	handler: async (ctx, args) => {
		return ctx.db
			.query('mailVacationResponders')
			.withIndex('by_mailbox', (q) => q.eq('mailboxId', args.mailboxId))
			.first();
	},
});

async function lastReplyTo(ctx: MutationCtx, mailboxId: Id<'mailboxes'>, senderEmail: string) {
	return ctx.db
		.query('mailVacationLog')
		.withIndex('by_mailbox_and_sender', (q) =>
			q.eq('mailboxId', mailboxId).eq('senderEmail', senderEmail)
		)
		.first();
}

/**
 * Record a reply right before it is posted, unless one of its addresses drew
 * one within `intervalMs`, and count it against the sending limit. Recording
 * first is what keeps it the only reply: another message from the sender may
 * arrive at the same moment, or while this reply waits for the MTA. A reply that
 * never goes out gives the record back with {@link releaseReply}.
 */
export const claimReply = internalMutation({
	args: {
		mailboxId: v.id('mailboxes'),
		// The address the reply goes to and the `From:` address, without duplicates.
		senderEmails: v.array(v.string()),
		intervalMs: v.number(),
	},
	handler: async (
		ctx,
		args
	): Promise<'claimed' | 'already_replied' | 'mailbox_inactive' | 'mailbox_limit'> => {
		const now = Date.now();
		const rows = [];
		for (const senderEmail of args.senderEmails) {
			const row = await lastReplyTo(ctx, args.mailboxId, senderEmail);
			if (row && now - row.repliedAt < args.intervalMs) return 'already_replied';
			rows.push({ senderEmail, row });
		}
		const mailbox = await ctx.db.get(args.mailboxId);
		if (mailbox?.status !== 'active') return 'mailbox_inactive';
		if (!(await chargeMailboxSend(ctx, mailbox._id, 1)).ok) return 'mailbox_limit';
		for (const { senderEmail, row } of rows) {
			if (row) await ctx.db.patch(row._id, { repliedAt: now });
			else {
				await ctx.db.insert('mailVacationLog', {
					mailboxId: args.mailboxId,
					senderEmail,
					repliedAt: now,
				});
			}
		}
		return 'claimed';
	},
});

/** The claimed reply never went out: the sender's next message may draw one. */
export const releaseReply = internalMutation({
	args: { mailboxId: v.id('mailboxes'), senderEmails: v.array(v.string()) },
	handler: async (ctx, args) => {
		for (const senderEmail of args.senderEmails) {
			const row = await lastReplyTo(ctx, args.mailboxId, senderEmail);
			if (row) await ctx.db.delete(row._id);
		}
	},
});
