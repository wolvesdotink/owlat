'use node';

/**
 * The email that says a mailbox has reached its sending limit
 * (`sendingLimit.ts`), because a stolen password shows itself that way. It goes
 * to the mailbox owner and to every owner and admin of the organization, as
 * system mail, which the limit does not cover. `sendingLimit.ts` decides how
 * often: once per mailbox and 24 hours.
 *
 * A failure the transport calls safe to retry is retried for that recipient
 * alone, on the delays of the other alert emails.
 */

import { createHash } from 'node:crypto';
import { v, type Infer } from 'convex/values';
import { components, internal } from '../_generated/api';
import { internalAction, type ActionCtx } from '../_generated/server';
import { alertEmailCopy } from '../delivery/alertEmailCopy';
import { loadDeliverabilityAlertAdminRecipients } from '../delivery/checklistAlertAudience';
import { loadRecipientLocales, regressionEmailRetryDelay } from '../delivery/checklistAlerts';
import { getSingletonOrganizationId } from '../lib/sessionOrganization';
import { inlineText, paragraphsEmail, type SystemEmailContent } from '../lib/systemEmails';
import { systemSenderAddress } from '../lib/systemSender';

const noticeValidator = v.object({
	mailboxId: v.id('mailboxes'),
	address: v.string(),
	ownerUserId: v.string(),
	window: v.union(v.literal('hour'), v.literal('day')),
	limit: v.number(),
	retryAt: v.number(),
});
type SendingLimitNotice = Infer<typeof noticeValidator>;

/** Email address by user id: the mailbox owner, then the owners and admins. */
async function loadAudience(
	ctx: ActionCtx,
	notice: SendingLimitNotice
): Promise<Map<string, string>> {
	const owner = (await ctx.runQuery(components.betterAuth.adapter.findOne, {
		model: 'user',
		where: [{ field: '_id', value: notice.ownerUserId }],
	})) as { email?: string } | null;
	const admins = await loadDeliverabilityAlertAdminRecipients(
		ctx,
		await getSingletonOrganizationId(ctx)
	);
	const audience = new Map<string, string>();
	if (owner?.email) audience.set(notice.ownerUserId, owner.email);
	for (const { userId, email } of admins) if (email) audience.set(userId, email);
	return audience;
}

function noticeEmail(
	notice: SendingLimitNotice,
	locale: string | undefined
): { subject: string; content: SystemEmailContent } {
	const copy = alertEmailCopy(locale);
	const subject = copy.sendLimitSubject(notice.address);
	return {
		subject,
		content: paragraphsEmail(subject, locale, [
			copy.sendLimitIntro(inlineText(notice.address), notice.limit, notice.window),
			copy.sendLimitUntil(new Date(notice.retryAt)),
			copy.sendLimitAdvice,
		]),
	};
}

export const deliver = internalAction({
	args: {
		notice: noticeValidator,
		// A retry: the one recipient it is for, and how many attempts came before.
		userId: v.optional(v.string()),
		attempt: v.optional(v.number()),
	},
	handler: async (ctx, args): Promise<null> => {
		const from = systemSenderAddress();
		if (!from) return null;
		const { notice, userId: onlyUserId, attempt = 0 } = args;
		const audience = [...(await loadAudience(ctx, notice))].filter(
			([userId]) => onlyUserId === undefined || userId === onlyUserId
		);
		// A failed lookup costs the recipients their language, never the email.
		const locales = await loadRecipientLocales(
			ctx,
			audience.map(([userId]) => userId)
		).catch(() => new Map<string, string>());
		const retryDelayMs = regressionEmailRetryDelay(attempt);
		await Promise.all(
			audience.map(async ([userId, email]) => {
				const key = `${notice.mailboxId}|${notice.window}|${notice.retryAt}|${userId}`;
				const outcome = await ctx
					.runAction(internal.maintenance.systemMail.trySendSystemEmail, {
						to: email,
						from: `Owlat <${from}>`,
						...noticeEmail(notice, locales.get(userId)),
						idempotencyKey: `mailbox-limit-${createHash('sha256').update(key).digest('hex')}`,
					})
					.catch(() => null);
				if (
					outcome?.status !== 'failed' ||
					outcome.retryDisposition !== 'safe_to_retry' ||
					retryDelayMs === null
				) {
					return;
				}
				await ctx.scheduler.runAfter(retryDelayMs, internal.mail.sendingLimitNotice.deliver, {
					notice,
					userId,
					attempt: attempt + 1,
				});
			})
		);
		return null;
	},
});
