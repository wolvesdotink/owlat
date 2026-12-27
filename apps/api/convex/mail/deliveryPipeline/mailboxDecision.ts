/**
 * Personal-mail delivery pipeline: the decisions of the hosted MX delivery
 * mutation (`mail/delivery.ts:deliverToMailbox`), as data. The mutation loads
 * the mailbox, its filters, the instance settings and the sender status, and
 * makes every write; these functions say where the message goes and what the
 * insert, the post-delivery hook and the ingest action's answer carry.
 *
 * In the mutation's order:
 *   1. `filterDelivery`, once the mailbox's filters are loaded: the spam
 *      verdict and the user's manual filter outcome (`discard` skips).
 *   2. `routeDelivery`, once the instance settings are loaded: the DMARC/ARC
 *      verdict and whether the message is quarantined or moved by a filter
 *      (which tells sender status to keep out).
 *   3. `targetFolderRole`, once sender status answered: the system folder a
 *      message without a filter folder lands in.
 *   4. `deliveredMessageInput`, `postDeliveryHookArgs`, `deliveryAnswer`: what
 *      the insert, the scheduled hook and the ingest action get.
 *
 * Who decides the folder, strongest first:
 *   1. A `discard` filter: the message is dropped, spam or not. One that also
 *      forwards does not drop it, it files into Trash under 4.
 *   2. A "never goes to Spam" rule of the mailbox takes a spam verdict off a
 *      message that provably comes from the sender it names and carries no sign
 *      of harm (`../senderTrust.ts`). It lifts nothing else on this list, and
 *      the filters below still run, so a block of the same sender wins.
 *   3. Quarantine (spam verdict, infected attachment, enforced DMARC fail or
 *      unproven SPF hard fail that no trusted forwarder's ARC seal rescues): Spam, and nothing below runs.
 *      Filter conditions read headers the sender wrote, so a match alone proves
 *      nothing about who sent the message and must not vouch for it.
 *   4. The mailbox's manual filters in priority order: a folder of their own,
 *      then Trash. "Block sender" is such a filter, with the first priority.
 *   5. Sender status (Archive for an unsubscribed or auto-archived sender).
 *   6. The Inbox.
 * A muted conversation turns any Inbox target, a filter's too, into Archive.
 *
 * Plain-language and AI rules, categories, forwarding and the vacation reply
 * come after the insert. The rules pass and the category check skip mail
 * delivered to Spam, and the mutation does not schedule the hook behind the
 * other two for quarantined mail. A late AI answer does nothing to mail that
 * went to Spam after delivery.
 */

import { emailDomain, isIdentifierAligned } from '@owlat/shared/spfAlignment';
import type { Doc, Id } from '../../_generated/dataModel';
import { extractEmail } from '../../lib/emailAddress';
import type { SenderStatusAtDelivery } from '../arrival/hooks';
import { withLongBody } from '../filtersEval';
import type { SenderHeuristics } from '../senderHeuristics';
import { matchingTrustRule, trustHold } from '../senderTrust';
import type { SettledRouting } from './captureGate';
import type { MailboxDeliveryArgs } from './ingestFields';
import type { insertDeliveredMessage } from './insert';
import {
	type DmarcOverride,
	resolveDmarcRouting,
	resolveFilterOutcome,
	resolveSpamVerdict,
} from './routing';

export interface FilteredDelivery {
	/** The normalised `From:` address. */
	fromAddress: string;
	spamScore?: number;
	spamVerdict?: 'ham' | 'spam' | 'quarantine';
	filter: ReturnType<typeof resolveFilterOutcome>;
}

/**
 * Fill in a missing spam verdict (an MTA-supplied one always wins), take it off
 * a sender the mailbox trusts, and reduce the user's filters to a delivery
 * decision. A `discard` in `filter` means the
 * message is dropped without writing anything.
 */
export function filterDelivery(
	args: MailboxDeliveryArgs,
	filters: Doc<'mailFilters'>[]
): FilteredDelivery {
	const fromAddress = extractEmail(args.from);
	const { spamScore, spamVerdict } = resolveSpamVerdict({
		subject: args.subject,
		bodyHtml: args.htmlBodyInline,
		bodyText: args.textBodyInline,
		from: args.from,
		replyTo: args.replyTo,
		spamScore: args.spamScore,
		spamVerdict: args.spamVerdict,
	});
	const message = withLongBody(
		{
			from: fromAddress,
			to: args.to.map(extractEmail),
			cc: args.cc.map(extractEmail),
			subject: args.subject,
			bodyText: args.textBodyInline,
			bodyHtml: args.htmlBodyInline,
			isBodyPartial: Boolean(args.textBodyStorageId ?? args.htmlBodyStorageId),
			headerBlock: args.headerBlock,
			size: args.rawSize,
			hasAttachment: args.attachments.length > 0,
		},
		args.longBody
	);
	const isTrusted =
		spamVerdict === 'spam' &&
		matchingTrustRule(filters, message) !== undefined &&
		trustHold(
			{ ...args, fromAddress, spamVerdict },
			{ html: args.htmlBodyInline, text: args.textBodyInline }
		) === null;
	return {
		fromAddress,
		spamScore,
		spamVerdict: isTrusted ? 'ham' : spamVerdict,
		filter: resolveFilterOutcome(filters, message),
	};
}

export interface MailboxRouting extends FilteredDelivery {
	dmarcOverride?: DmarcOverride;
	arcSealer?: string;
	/** Spam or quarantine verdict, infected attachment, enforced DMARC or unproven SPF fail. */
	isQuarantined: boolean;
	/** A filter or the quarantine already decided the folder. */
	isMovedByFilter: boolean;
}

/**
 * What the filters do to quarantined mail: nothing. Beside the folder, a label
 * or a star would show it among trusted mail (those views include Spam),
 * "mark read" would hide it, and a forward would send it on from our own IP.
 */
const NO_FILTER_OUTCOME: FilteredDelivery['filter'] = {
	isDiscarded: false,
	isTrashed: false,
	labelIds: [],
	flagSeen: false,
	flagFlagged: false,
	filterForwardTo: [],
	manualPass: { winners: {} },
};

/**
 * Settle the ARC rescue and the DMARC quarantine decision (RFC 8617 / RFC
 * 7489) against the operator's trusted-forwarder allow-list. Quarantined mail
 * keeps no filter outcome.
 */
export function routeDelivery(
	args: MailboxDeliveryArgs,
	filtered: FilteredDelivery,
	trustedArcForwarders: string[] | undefined
): MailboxRouting {
	const { dmarcOverride, arcSealer, isDmarcQuarantine } = resolveDmarcRouting(
		args,
		trustedArcForwarders
	);
	const isQuarantined =
		filtered.spamVerdict === 'spam' ||
		filtered.spamVerdict === 'quarantine' ||
		args.virusVerdict === 'infected' ||
		isDmarcQuarantine;
	return {
		...filtered,
		filter: isQuarantined ? NO_FILTER_OUTCOME : filtered.filter,
		dmarcOverride,
		arcSealer,
		isQuarantined,
		isMovedByFilter: isQuarantined || filtered.filter.isTrashed || !!filtered.filter.folderId,
	};
}

/** The system folder for a message no filter moved into a folder of its own. */
export function targetFolderRole(
	routing: MailboxRouting,
	senderStatus: SenderStatusAtDelivery
): 'spam' | 'trash' | 'archive' | 'inbox' {
	if (routing.isQuarantined) return 'spam';
	if (routing.filter.isTrashed) return 'trash';
	return senderStatus?.filedTo ?? 'inbox';
}

/** The row `insertDeliveredMessage` writes for this delivery. */
export function deliveredMessageInput(
	args: MailboxDeliveryArgs,
	routing: MailboxRouting,
	target: {
		mailbox: Doc<'mailboxes'>;
		folder: Doc<'mailFolders'>;
		senderStatus: SenderStatusAtDelivery;
		senderHeuristics: SenderHeuristics | undefined;
	}
): Parameters<typeof insertDeliveredMessage>[1] {
	const { filter } = routing;
	return {
		mailbox: target.mailbox,
		folder: target.folder,
		rawStorageId: args.rawStorageId,
		rawSize: args.rawSize,
		from: args.from,
		to: args.to,
		cc: args.cc,
		bcc: args.bcc,
		replyTo: args.replyTo,
		subject: args.subject,
		textBodyInline: args.textBodyInline,
		textBodyStorageId: args.textBodyStorageId,
		htmlBodyInline: args.htmlBodyInline,
		htmlBodyStorageId: args.htmlBodyStorageId,
		snippet: args.snippet,
		searchBody: args.searchBody,
		messageId: args.messageId,
		inReplyTo: args.inReplyTo,
		references: args.references,
		receivedAt: args.receivedAt,
		attachments: args.attachments,
		flagSeen: filter.flagSeen || target.senderStatus?.status === 'auto_archive',
		flagFlagged: filter.flagFlagged,
		labelIds: filter.labelIds,
		spamScore: routing.spamScore,
		spamVerdict: routing.spamVerdict,
		virusVerdict: args.virusVerdict,
		isAttachmentRefused: args.isAttachmentRefused,
		hasLongBodyPhishing: args.hasLongBodyPhishing,
		spfResult: args.spfResult,
		dkimResult: args.dkimResult,
		dmarcResult: args.dmarcResult,
		dmarcPolicy: args.dmarcPolicy,
		dmarcOverride: routing.dmarcOverride,
		arcSealer: routing.arcSealer,
		envelopeFromDomain: args.envelopeFromDomain,
		dkimSigningDomain: args.dkimSigningDomain,
		senderHeuristics: target.senderHeuristics,
		inboundEncryptionInfo: args.inboundEncryptionInfo,
		inboundSignatureInfo: args.inboundSignatureInfo,
		unsubscribe: args.unsubscribe,
		pinnedSection: filter.pinnedSection,
		countUsedBytes: true,
		inboundOrigin: 'mx',
	};
}

/**
 * Whether the return path, where a vacation reply goes, is plausibly the real
 * sender. SPF authenticates exactly that domain, so an SPF pass is enough and a
 * sender without DMARC still gets a reply. DMARC authenticates the `From:`
 * domain, so its pass (or a trusted forwarder's ARC rescue) counts only when the
 * return path belongs to the same organisation. Without either, anyone could
 * have named the address, and the reply would be backscatter.
 *
 * No SPF verdict at all means the operator turned the check off (or runs an MTA
 * without it). Nothing judged the return path then, and a DMARC fail proves
 * little because SPF never counted toward it, so replies keep going out.
 */
function isReturnPathPlausible(args: MailboxDeliveryArgs, routing: MailboxRouting): boolean {
	if (args.spfResult === undefined || args.spfResult === 'pass') return true;
	return (
		(args.dmarcResult === 'pass' || routing.dmarcOverride === 'arc') &&
		isIdentifierAligned(
			emailDomain(args.returnPath || routing.fromAddress),
			emailDomain(routing.fromAddress)
		)
	);
}

/**
 * `mail/deliveryHooks.runPostDelivery`'s arguments: forwarding and vacation.
 * Only for mail that is not quarantined, which must trigger neither.
 */
export function postDeliveryHookArgs(
	args: MailboxDeliveryArgs,
	routing: MailboxRouting,
	target: { mailbox: Doc<'mailboxes'>; folder: Doc<'mailFolders'> },
	messageId: Id<'mailMessages'>
) {
	const { mailbox, folder } = target;
	return {
		mailboxId: mailbox._id,
		mailboxAddress: mailbox.address,
		messageId,
		fromAddress: routing.fromAddress,
		// SMTP envelope sender (RFC 5321 MAIL FROM; `''` for a bounce): vacation
		// replies skip bounces off it (RFC 3834 §2) and are addressed to it (§4).
		returnPath: args.returnPath,
		// So the vacation auto-reply threads onto this message (RFC 3834 §3.1.5/6).
		triggeringMessageId: args.messageId,
		triggeringReferences: args.references,
		subject: args.subject,
		bodyText: args.textBodyInline,
		bodyHtml: args.htmlBodyInline,
		// Raw headers: the hook re-checks Auto-Submitted / List-Id / Precedence.
		headers: args.antiLoopHeaders ?? {},
		// Filter-level "Forward to…" targets, beside account-level forwarding.
		filterForwardTo: routing.filter.filterForwardTo,
		// Mail the user's own filter threw away is still forwarded, since the user
		// asked for that, but its sender gets no reply.
		isAutoReplyAllowed:
			folder.role !== 'trash' && folder.role !== 'spam' && isReturnPathPlausible(args, routing),
	};
}

/**
 * The ingest action's answer. `dmarcOverride` travels back so its capture step
 * gates on the SAME settled verdict this delivery routed on, rather than
 * re-deciding the ARC rescue against a second read of the allow-list.
 */
export function deliveryAnswer(
	messageId: Id<'mailMessages'>,
	routing: MailboxRouting,
	folder: Doc<'mailFolders'>
): { messageId: Id<'mailMessages'>; dmarcOverride?: DmarcOverride } & SettledRouting {
	return {
		messageId,
		dmarcOverride: routing.dmarcOverride,
		...(folder.role ? { folderRole: folder.role } : {}),
		...(routing.spamVerdict ? { spamVerdict: routing.spamVerdict } : {}),
	};
}
