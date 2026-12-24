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
 *     within `replyIntervalDays`
 */

import { v } from 'convex/values';
import { internalQuery } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { publicQuery } from '../lib/authedFunctions';
import { postboxMutation } from './_helpers';
import { requireMailboxAccess } from './permissions';
import { throwForbidden, throwInvalidInput } from '../_utils/errors';
import { pick } from '../lib/validators/fields';
import { mailVacationRespondersFields } from '../schema/mailRules';
import { assertRunsDeliveryRules } from './hostedDeliveryRules';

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

/** When any of these addresses last drew a reply; null when none has. */
export const internalLastReplied = internalQuery({
	args: {
		mailboxId: v.id('mailboxes'),
		senderEmails: v.array(v.string()),
	},
	handler: async (ctx, args) => {
		let lastRepliedAt: number | null = null;
		for (const senderEmail of args.senderEmails) {
			const row = await ctx.db
				.query('mailVacationLog')
				.withIndex('by_mailbox_and_sender', (q) =>
					q.eq('mailboxId', args.mailboxId).eq('senderEmail', senderEmail)
				)
				.first();
			if (row) lastRepliedAt = Math.max(lastRepliedAt ?? 0, row.repliedAt);
		}
		return lastRepliedAt;
	},
});

export const internalRecordReply = internalMutation({
	args: {
		mailboxId: v.id('mailboxes'),
		// The address the reply went to and the `From:` address, without duplicates.
		senderEmails: v.array(v.string()),
	},
	handler: async (ctx, args) => {
		const now = Date.now();
		for (const senderEmail of args.senderEmails) {
			const existing = await ctx.db
				.query('mailVacationLog')
				.withIndex('by_mailbox_and_sender', (q) =>
					q.eq('mailboxId', args.mailboxId).eq('senderEmail', senderEmail)
				)
				.first();
			if (existing) {
				await ctx.db.patch(existing._id, { repliedAt: now });
			} else {
				await ctx.db.insert('mailVacationLog', {
					mailboxId: args.mailboxId,
					senderEmail,
					repliedAt: now,
				});
			}
		}
	},
});
