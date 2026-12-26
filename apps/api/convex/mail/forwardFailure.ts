/**
 * The notice a mailbox gets when a forward finally failed: why, for which
 * message and which address. Everyone who reads the mailbox sees it, so in a
 * team inbox the whole team does: each of them may be waiting for that mail to
 * be handled elsewhere. The sender of the message is never told.
 *
 * It is filed straight into the inbox, like the daily brief
 * (`briefEmail.ts`), and not sent: the usual reason is an MTA that takes no
 * mail, which an email about it would need too. Filing also skips the
 * post-delivery hooks, so the notice is not forwarded itself.
 */

import { DAY } from '@convex-dev/rate-limiter';
import { v } from 'convex/values';
import { escapeHtml } from '@owlat/shared/html';
import type { AppLocale } from '@owlat/shared/appLocales';
import type { Id } from '../_generated/dataModel';
import { internalQuery } from '../_generated/server';
import { rateLimiter } from '../lib/rateLimiter';
import { systemEmailBcp47, systemEmailLocale } from '../lib/systemEmailCopy';
import { internalMutation } from '../lib/writeFence';
import { insertDeliveredMessage } from './deliveryPipeline/insert';

/**
 * Before the MTA took it: it took nothing for days, answered no, or the mailbox
 * stayed over its limit. After: the message bounced, may have been lost, or was
 * never sent because the address refused earlier mail.
 */
export type ForwardFailureReason =
	| 'unavailable'
	| 'refused'
	| 'limit'
	| 'bounced'
	| 'uncertain'
	| 'suppressed';

export interface ForwardFailure {
	target: string;
	reason: ForwardFailureReason;
	/** What the MTA or the receiving server answered. */
	detail?: string;
	fromAddress: string;
	subject: string;
	/** When the message was first forwarded, right after it arrived. */
	since: number;
}

interface FailureCopy {
	subject: (target: string) => string;
	intro: (target: string) => string;
	/** Subject and intro when the message may have arrived. */
	uncertain: { subject: (target: string) => string; intro: (target: string) => string };
	message: (failure: { subject: string; from: string; at: string }) => string;
	reason: Record<ForwardFailureReason, (detail: string) => string>;
	advice: string;
}

const COPY: Record<AppLocale, FailureCopy> = {
	en: {
		subject: (target) => `Not forwarded to ${target}`,
		intro: (target) => `Owlat could not forward this message to ${target}:`,
		uncertain: {
			subject: (target) => `Perhaps not forwarded to ${target}`,
			intro: (target) => `Owlat forwarded this message to ${target}, but it may not have arrived:`,
		},
		message: ({ subject, from, at }) => `“${subject}” from ${from}, received ${at} UTC`,
		reason: {
			unavailable: () =>
				'The mail server did not take it for three days, so Owlat has stopped trying.',
			refused: (detail) => `The mail server refused it: ${detail}`,
			limit: () =>
				'This mailbox was at its sending limit for three days, so Owlat has stopped trying.',
			bounced: (detail) => `It could not be delivered: ${detail}`,
			uncertain: (detail) => `This is what the mail system reported: ${detail}`,
			suppressed: () =>
				'This address refused earlier mail, so the mail server does not send to it any more.',
		},
		advice:
			'The message is still in this mailbox and you can forward it yourself. Other messages may be missing at this address too: you get this notice at most once a day for each address.',
	},
	de: {
		subject: (target) => `Nicht weitergeleitet an ${target}`,
		intro: (target) => `Owlat konnte diese Nachricht nicht an ${target} weiterleiten:`,
		uncertain: {
			subject: (target) => `Vielleicht nicht weitergeleitet an ${target}`,
			intro: (target) =>
				`Owlat hat diese Nachricht an ${target} weitergeleitet, aber sie ist vielleicht nicht angekommen:`,
		},
		message: ({ subject, from, at }) => `„${subject}“ von ${from}, empfangen am ${at} UTC`,
		reason: {
			unavailable: () =>
				'Der Mailserver hat sie drei Tage lang nicht angenommen. Owlat versucht es nicht weiter.',
			refused: (detail) => `Der Mailserver hat sie abgelehnt: ${detail}`,
			limit: () =>
				'Dieses Postfach war drei Tage lang an seinem Versandlimit. Owlat versucht es nicht weiter.',
			bounced: (detail) => `Sie konnte nicht zugestellt werden: ${detail}`,
			uncertain: (detail) => `Das hat das Mailsystem gemeldet: ${detail}`,
			suppressed: () =>
				'Diese Adresse hat frühere Mail abgelehnt, deshalb sendet der Mailserver nichts mehr an sie.',
		},
		advice:
			'Die Nachricht liegt weiter in diesem Postfach, und du kannst sie selbst weiterleiten. An dieser Adresse können auch andere Nachrichten fehlen: Du bekommst diesen Hinweis pro Adresse höchstens einmal am Tag.',
	},
};

/** Subject, text and HTML of the notice, in the language of the mailbox owner. */
export function forwardFailureNotice(
	failure: ForwardFailure,
	storedLocale: string | null
): { subject: string; bodyText: string; bodyHtml: string } {
	const locale = systemEmailLocale(storedLocale ?? undefined);
	const copy = COPY[locale];
	const heading = failure.reason === 'uncertain' ? copy.uncertain : copy;
	const lines = [
		heading.intro(failure.target),
		copy.message({
			subject: failure.subject,
			from: failure.fromAddress,
			at: new Date(failure.since).toLocaleString(systemEmailBcp47(locale), {
				dateStyle: 'long',
				timeStyle: 'short',
				timeZone: 'UTC',
			}),
		}),
		copy.reason[failure.reason](failure.detail || '–'),
		copy.advice,
	];
	return {
		subject: heading.subject(failure.target),
		bodyText: lines.join('\n\n'),
		bodyHtml: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join(''),
	};
}

/** The language the mailbox owner reads, or null when none is stored. */
export const ownerLocale = internalQuery({
	args: { mailboxId: v.id('mailboxes') },
	handler: async (ctx, args): Promise<string | null> => {
		const mailbox = await ctx.db.get(args.mailboxId);
		if (!mailbox) return null;
		const profile = await ctx.db
			.query('userProfiles')
			.withIndex('by_auth_user_id', (q) => q.eq('authUserId', mailbox.userId))
			.first();
		return profile?.locale ?? null;
	},
});

/**
 * A forwarded message and every address its mailbox has a forwarding rule or a
 * filter for, switched on or not: the forward left before it was switched off.
 * Null when the message is gone.
 */
export const loadForwarded = internalQuery({
	args: { messageId: v.string() },
	handler: async (
		ctx,
		args
	): Promise<{
		mailboxId: Id<'mailboxes'>;
		mailboxAddress: string;
		fromAddress: string;
		subject: string;
		since: number;
		targets: string[];
	} | null> => {
		const messageId = ctx.db.normalizeId('mailMessages', args.messageId);
		const message = messageId && (await ctx.db.get(messageId));
		const mailbox = message && (await ctx.db.get(message.mailboxId));
		if (!mailbox) return null;
		const rules = await ctx.db
			.query('mailForwarding')
			.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailbox._id))
			.collect(); // bounded: one mailbox's forwarding rules
		const filters = await ctx.db
			.query('mailFilters')
			.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailbox._id))
			.collect(); // bounded: one mailbox's filters
		return {
			mailboxId: mailbox._id,
			mailboxAddress: mailbox.address,
			fromAddress: message.fromAddress,
			subject: message.subject,
			since: message._creationTime,
			targets: [
				...rules.map((rule) => rule.forwardTo),
				...filters
					.flatMap((filter) => filter.actions)
					.flatMap(({ type, forwardTo }) => (type === 'forward' && forwardTo ? [forwardTo] : [])),
			],
		};
	},
});

/**
 * File a rendered notice into the mailbox's inbox, at most once a day for each
 * address: a day without a mail server fails every forward of the mailbox.
 * False when nothing was filed, and the caller drops the stored copy.
 */
export const file = internalMutation({
	args: {
		mailboxId: v.id('mailboxes'),
		target: v.string(),
		rawStorageId: v.id('_storage'),
		rawSize: v.number(),
		rfc822MessageId: v.string(),
		subject: v.string(),
		bodyText: v.string(),
		bodyHtml: v.string(),
	},
	handler: async (ctx, args): Promise<boolean> => {
		const mailbox = await ctx.db.get(args.mailboxId);
		const folder = await ctx.db
			.query('mailFolders')
			.withIndex('by_mailbox_and_role', (q) =>
				q.eq('mailboxId', args.mailboxId).eq('role', 'inbox')
			)
			.first();
		if (mailbox?.status !== 'active' || !folder) return false;
		const { ok } = await rateLimiter.limit(ctx, 'mailForwardFailureNotice', {
			key: `${args.mailboxId}:${args.target.toLowerCase()}`,
			config: { kind: 'token bucket', rate: 1, period: DAY, capacity: 1 },
		});
		if (!ok) return false;
		await insertDeliveredMessage(ctx, {
			mailbox,
			folder,
			rawStorageId: args.rawStorageId,
			rawSize: args.rawSize,
			from: mailbox.address,
			to: [mailbox.address],
			cc: [],
			bcc: [],
			subject: args.subject,
			textBodyInline: args.bodyText,
			htmlBodyInline: args.bodyHtml,
			messageId: args.rfc822MessageId,
			receivedAt: Date.now(),
			attachments: [],
			// Owlat wrote it, so it is not the owner's storage.
			countUsedBytes: false,
		});
		return true;
	},
});
