/**
 * "Never send this sender to Spam": when a mailbox's own trust rule lifts a
 * spam verdict, and what still holds the message in Spam.
 *
 * A trust rule is a manual mail filter with the `neverSpam` action, in the same
 * table as "Block sender". It counts only for a sender it names exactly
 * (`@owlat/shared/senderTrust`) and only on a message proven to come from that
 * sender's domain, because anyone can write anything into `From:`.
 *
 * It lifts one thing: a verdict that says "spam". Whatever says "harmful"
 * keeps the message in Spam ({@link trustHold}). Delivery, the late category
 * verdict, a run over existing mail and the reader's explanation all ask this
 * module, so they cannot disagree about a message.
 *
 * Mail synced from a provider carries no authentication verdicts here, so it is
 * never proven and no rule reaches it.
 */

import sanitizeHtml from 'sanitize-html';
import { escapeHtmlWithBreaks, htmlToPlainText } from '@owlat/shared/html';
import { judgedLinks } from '@owlat/shared/postboxLinkTransparency';
import { POSTBOX_SANITIZE_CONFIG } from '@owlat/shared/postboxSanitize';
import { splitQuotedHtml } from '@owlat/shared/quotedText';
import { emailDomain, isIdentifierAligned } from '@owlat/shared/spfAlignment';
import { namesTrustableSender } from '@owlat/shared/senderTrust';
import {
	detectDoubleExtension,
	hasPhishingSigns,
	isExecutableExtension,
	MAX_CONTENT_SCAN_CHARS,
} from '@owlat/email-scanner';
import { isFreemailDomain } from '@owlat/shared/freemailDomains';
import type { Doc, Id } from '../_generated/dataModel';
import type { DatabaseReader } from '../_generated/server';
import { openStoredInlineBody } from '../lib/messageBodyStore';
import {
	evalMessageFromRow,
	evaluateFilters,
	filterMatcher,
	type EvalMessage,
} from './filtersEval';
import { isHookFilter } from './filterValidation';

type Filter = Doc<'mailFilters'>;

/** Why a message stays in Spam although a trust rule names its sender. */
export type TrustHold = 'malware' | 'unproven' | 'attachment' | 'quarantined' | 'phishing';

/** What the check reads of a message, delivered or stored. */
export type TrustEvidence = Pick<
	Doc<'mailMessages'>,
	| 'fromAddress'
	| 'spamVerdict'
	| 'virusVerdict'
	| 'spfResult'
	| 'dkimResult'
	| 'dmarcResult'
	| 'envelopeFromDomain'
	| 'dkimSigningDomain'
	| 'isAttachmentRefused'
	| 'hasLongBodyPhishing'
> & { attachments: ReadonlyArray<{ filename: string }> };

/**
 * Whether the message provably comes from its `From:` domain: DMARC passed, or
 * the domain publishes no DMARC record and an aligned DKIM signature or SPF
 * check passed.
 *
 * Alignment is checked against the stored `From:` in both cases, so the proof
 * is about the address the rule was compared with. A DMARC fail is a fail
 * under any policy, and a verdict that is missing or could not be worked out
 * (`temperror`, `permerror`) proves nothing. A trusted forwarder's ARC seal
 * does not count either: it repeats what the forwarder saw.
 */
export function isSenderProven(message: TrustEvidence): boolean {
	if (message.dmarcResult !== 'pass' && message.dmarcResult !== 'none') return false;
	const fromDomain = emailDomain(message.fromAddress);
	return (
		(message.dkimResult === 'pass' &&
			isIdentifierAligned(message.dkimSigningDomain ?? '', fromDomain)) ||
		(message.spfResult === 'pass' &&
			isIdentifierAligned(message.envelopeFromDomain ?? '', fromDomain))
	);
}

/** A file that runs when opened, whatever its name pretends to be. */
function isDangerousAttachment(filename: string): boolean {
	// Windows drops trailing dots and spaces, so "a.exe. " still runs.
	const name = filename.replace(/(?<![.\s])[.\s]+$/, '');
	return isExecutableExtension(name) || detectDoubleExtension(name).detected;
}

/** Whether an attachment may be harmful, or nobody has checked the files at all. */
function hasUnsafeAttachment(message: TrustEvidence): boolean {
	if (message.isAttachmentRefused) return true;
	if (message.attachments.some(({ filename }) => isDangerousAttachment(filename))) return true;
	const isChecked = message.isAttachmentRefused === false || message.virusVerdict === 'clean';
	return message.attachments.length > 0 && !isChecked;
}

function envelopeHold(message: TrustEvidence): TrustHold | null {
	if (message.virusVerdict === 'infected') return 'malware';
	if (!isSenderProven(message)) return 'unproven';
	if (hasUnsafeAttachment(message)) return 'attachment';
	return message.spamVerdict === 'quarantine' ? 'quarantined' : null;
}

/**
 * The words and links of a body as the reader shows them: cut at the quote, then
 * each part sanitized on its own (`apps/web/app/utils/postboxRenderPipeline.ts`).
 * Links of any scheme stay in, so that a `javascript:` one is found.
 */
function readBody(html: string) {
	const { fresh, quoted } = splitQuotedHtml(html);
	const parts = [fresh, quoted].map((part) =>
		sanitizeHtml(part, { ...POSTBOX_SANITIZE_CONFIG, allowedSchemesAppliedToAttributes: [] })
	);
	return {
		text: parts.map((part) => htmlToPlainText(part)).join('\n'),
		links: parts.flatMap(judgedLinks),
	};
}

/**
 * Whether a body tries to pass for someone else. The reader shows the text part
 * only without an HTML part. A body longer than the content scan reads counts as
 * phishing: nobody has seen all of it.
 */
export function hasPhishingContent(
	fromAddress: string,
	body: { html?: string; text?: string }
): boolean {
	const shown = body.html || body.text || '';
	if (shown.length > MAX_CONTENT_SCAN_CHARS) return true;
	const fromDomain = emailDomain(fromAddress);
	return hasPhishingSigns(readBody(body.html || escapeHtmlWithBreaks(shown)), {
		from: fromAddress,
		// Everyone at a shared mailbox domain could put a page there.
		ownDomain: isFreemailDomain(fromDomain) ? undefined : fromDomain,
	});
}

/**
 * What keeps a message in Spam against a trust rule, or null when nothing does.
 *
 * `body` holds the inline parts. A body stored as a blob was judged at ingest
 * (`hasLongBodyPhishing`); a row older than that check shows nothing here.
 */
export function trustHold(
	message: TrustEvidence,
	body: { html?: string; text?: string }
): TrustHold | null {
	const hold = envelopeHold(message);
	if (hold) return hold;
	const isPhishing = message.hasLongBodyPhishing ?? hasPhishingContent(message.fromAddress, body);
	return isPhishing ? 'phishing' : null;
}

/** {@link trustHold} for a stored message; opens the body only when the rest passes. */
export async function storedTrustHold(
	db: DatabaseReader,
	message: Doc<'mailMessages'>
): Promise<TrustHold | null> {
	const hold = envelopeHold(message);
	if (hold) return hold;
	const isJudged = message.hasLongBodyPhishing !== undefined;
	return trustHold(message, isJudged ? {} : await openStoredInlineBody(db, message));
}

/** An enabled filter that keeps the sender it names out of Spam. */
export function isTrustRule(filter: Filter): boolean {
	return (
		filter.isEnabled &&
		!isHookFilter(filter) &&
		filter.actions.some((action) => action.type === 'neverSpam') &&
		namesTrustableSender(filter)
	);
}

/**
 * The trust rule that names this message's sender. Run order and "stop
 * processing" do not matter: the verdict is settled before any filter acts.
 */
export function matchingTrustRule(filters: Filter[], message: EvalMessage): Filter | undefined {
	const isMet = filterMatcher(message);
	return filters.find((filter) => isTrustRule(filter) && isMet(filter));
}

/**
 * Whether the mailbox's own filters put this message in Spam or throw it away.
 * A block beats a trust rule: the filters still run on a message whose verdict
 * was lifted, and this says the same for mail that is already stored.
 */
export function isFiledAwayByFilters(
	filters: Filter[],
	message: EvalMessage,
	spamFolderId: Id<'mailFolders'> | undefined
): boolean {
	const manual = filters.filter((filter) => !isHookFilter(filter));
	const { actions } = evaluateFilters(manual, message);
	const move = actions.find((action) => action.type === 'moveToFolder');
	return (
		(move !== undefined && move.folderId === spamFolderId) ||
		actions.some((action) => action.type === 'delete' || action.type === 'discard')
	);
}

/** The mailbox's trust rules, for a caller that does not hold its filters yet. */
export async function loadTrustRules(
	db: DatabaseReader,
	mailboxId: Id<'mailboxes'>
): Promise<Filter[]> {
	const filters = await db
		.query('mailFilters')
		.withIndex('by_mailbox', (q) => q.eq('mailboxId', mailboxId))
		.collect(); // bounded: one mailbox's filters
	return filters.filter(isTrustRule);
}

/** The messages a late spam verdict must leave where they are. */
export async function messagesKeptFromSpam(
	db: DatabaseReader,
	mailboxId: Id<'mailboxes'>,
	messages: Doc<'mailMessages'>[]
): Promise<Set<Id<'mailMessages'>>> {
	const kept = new Set<Id<'mailMessages'>>();
	const rules = await loadTrustRules(db, mailboxId);
	if (rules.length === 0) return kept;
	for (const message of messages) {
		const rule = matchingTrustRule(rules, await evalMessageFromRow(db, message));
		if (rule && (await storedTrustHold(db, message)) === null) kept.add(message._id);
	}
	return kept;
}
