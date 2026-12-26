/**
 * WHO A REFUSAL IS ABOUT ({@link BounceCause}): our sending identity, or the
 * recipient. The one set of rules for a reply to our own SMTP session, for a DSN
 * and for a bounce a relay reports, so a refusal reads the same whichever path
 * reported it.
 *
 * A bounce about the sender ends the attempt like any other, and still trains
 * the breaker, the throttle, warming and the ramp, but it must never suppress
 * the address: one blocklisting or one DKIM outage would otherwise wipe every
 * recipient at the affected providers off the list.
 *
 * Typed fields come first: the stage the reply came at, the RFC 3463 enhanced
 * status code, and a relay's own documented bounce vocabulary. The wording
 * decides only where those name nobody, because prose names spam and blocklists
 * in "user unknown" replies as often as in real blocks.
 */

import {
	isVolumePressureCategory,
	SMTP_BLOCK_CATEGORIES,
	type BounceCause,
} from './smtpBlockCategories';
import { classifySmtpResponse, type SmtpClassification } from './smtpClassifier';

/**
 * X.7.x codes that are about the recipient's mailbox rather than our identity:
 * a disabled account (X.7.13, RFC 7372) and a mailbox or domain that changed
 * owner (X.7.17 / X.7.18, RFC 7293). The rest of X.7 is security or policy
 * applied to the sender.
 */
const RECIPIENT_SECURITY_DETAILS: ReadonlySet<number> = new Set([13, 17, 18]);

/**
 * X.1.x codes that describe the SENDER's address (RFC 3463 §3.2): X.1.7 bad
 * sender mailbox syntax, X.1.8 bad sender system address. Every other X.1.x
 * is about the destination address.
 */
const SENDER_ADDRESS_DETAILS: ReadonlySet<number> = new Set([7, 8]);

/**
 * What an enhanced status code alone says about the cause, or `undefined` when
 * the code names neither party (X.0.x, X.3.x, X.4.x, X.5.x, X.6.x).
 */
function enhancedCodeCause(enhancedCode: string | undefined): BounceCause | undefined {
	if (enhancedCode === undefined) return undefined;
	const match = /^[245]\.(\d{1,3})\.(\d{1,3})$/.exec(enhancedCode);
	if (!match) return undefined;
	const subject = Number(match[1]);
	const detail = Number(match[2]);
	if (subject === 1) return SENDER_ADDRESS_DETAILS.has(detail) ? 'sender' : 'recipient';
	if (subject === 2) return 'recipient';
	if (subject === 7) return RECIPIENT_SECURITY_DETAILS.has(detail) ? 'recipient' : 'sender';
	return undefined;
}

/**
 * The cause of a refusal the receiver answered with.
 *
 * Precedence, most authoritative first:
 *  1. a reply given before RCPT TO was accepted is about the sender;
 *  2. an enhanced code that names a party decides;
 *  3. a block category (spam verdict, sender policy, IP identity), a rate limit
 *     or a demand to log in or use TLS is the sender's;
 *  4. a reply after RCPT TO was accepted is the sender's, unless the classifier
 *     found it about the mailbox (unknown or full);
 *  5. anything else is the recipient's.
 *
 * Rule 4 leans towards keeping the address, because the two mistakes differ in
 * cost: a wrong suppression loses a valid recipient for good and nobody notices,
 * a missed one costs another bounce on the next send. Servers that look up the
 * user only after DATA mostly name it with a 5.1.x code (rule 2); the
 * classifier's `recipientUnknown` covers those that say it only in words.
 *
 * The code outranks the category because the category is matched from prose: a
 * `5.1.1` whose text happens to say "spam" is still an unknown user. A refusal
 * with no stage is either synthetic (no MX, Null MX, no SMTPUTF8) or was
 * reported to us without it, and stays the recipient's.
 */
export function smtpRefusalCause(refusal: {
	stage: 'before-recipient' | 'after-recipient' | undefined;
	enhancedCode: string | undefined;
	classification: Pick<SmtpClassification, 'category' | 'recipientUnknown'>;
}): BounceCause {
	if (refusal.stage === 'before-recipient') return 'sender';
	const fromCode = enhancedCodeCause(refusal.enhancedCode);
	if (fromCode !== undefined) return fromCode;
	const { category, recipientUnknown } = refusal.classification;
	if (
		SMTP_BLOCK_CATEGORIES.has(category) ||
		isVolumePressureCategory(category) ||
		category === 'auth_required' ||
		category === 'gmail_tls_required'
	) {
		return 'sender';
	}
	if (recipientUnknown || category === 'mailbox_full') return 'recipient';
	return refusal.stage === 'after-recipient' ? 'sender' : 'recipient';
}

/** An SMTP reply quoted by whoever talked to the receiver. */
export interface SmtpReply {
	/** Absent when the reporter kept only the wording. */
	code?: number;
	enhancedCode?: string;
	text: string;
}

/**
 * The remote server's reply in a diagnostic, taken apart: `smtp; 550 5.7.1
 * Client host blocked` (the RFC 3464 `Diagnostic-Code` form) or a bare
 * `550 5.7.1 ...`. Any other diagnostic type (`X-Postfix`, `X-Exim`) is the
 * reporting MTA's own text and is not read. The enhanced code is anchored to the
 * reply code, so one that merely appears in the prose is not read either.
 */
export function readSmtpReply(diagnostic: string | undefined): SmtpReply | undefined {
	const reply = /^\s*(?:smtp\s*;\s*)?([245]\d\d)[ \t-]+(\S[^]*)$/i.exec(diagnostic ?? '');
	if (!reply?.[1] || reply[2] === undefined) return undefined;
	const enhancedCode = /^[245]\.\d{1,3}\.\d{1,3}\b/.exec(reply[2])?.[0];
	return {
		code: Number(reply[1]),
		...(enhancedCode === undefined ? {} : { enhancedCode }),
		text: reply[2],
	};
}

/** The enhanced status code of the reply in a diagnostic ({@link readSmtpReply}). */
export function smtpReplyEnhancedCode(diagnostic: string | undefined): string | undefined {
	return readSmtpReply(diagnostic)?.enhancedCode;
}

/**
 * The cause of a refusal somebody else reported to us, from the report's own
 * `Status` and the reply it quotes. Without a code that names a party, the reply
 * is judged like a reply to our own session. The report does not say which
 * command it answered, so there is no stage to read.
 */
export function reportedRefusalCause(
	status: string | undefined,
	reply: SmtpReply | undefined
): BounceCause {
	const causeCode = causeCodeOf(status, reply);
	if (reply === undefined) return enhancedCodeCause(causeCode) ?? 'recipient';
	return smtpRefusalCause({
		stage: undefined,
		enhancedCode: causeCode,
		classification: classifySmtpResponse(reply.code, reply.text, reply.enhancedCode),
	});
}

/**
 * The code that decides the cause, from a DSN-style `Status` and the reply the
 * remote server gave. A specific status is authoritative; a generic `X.0.0`
 * names nobody, so the remote server's own code decides.
 */
function causeCodeOf(status: string | undefined, reply: SmtpReply | undefined): string | undefined {
	const specific = status !== undefined && /^[245]\.\d{1,3}\.\d{1,3}$/.test(status);
	if (specific && !/^[245]\.0\.0$/.test(status)) return status;
	return reply?.enhancedCode ?? (specific ? status : undefined);
}

/**
 * What a relay's own typed bounce fields say, in its documented vocabulary:
 *
 *  - `recipient` / `sender`: the relay names the party (a full mailbox, a
 *    content or size rejection, an address on its suppression list);
 *  - `address-failed`: the relay reports the address as permanently failed
 *    without saying why (Amazon SES `Permanent`/`General`, a Mandrill
 *    `hard_bounce`), which is the relay telling us to stop mailing it;
 *  - `unattributed`: neither (a transient or undetermined bounce).
 */
export type RelayBounceVerdict = BounceCause | 'address-failed' | 'unattributed';

/**
 * The cause of a bounce a relay reported. Its own verdict on a named party
 * decides; otherwise an enhanced status code that names a party; otherwise the
 * address is the recipient's problem only when the relay reported it failed and
 * the receiver's reply does not refuse us ({@link reportedRefusalCause}).
 * `status` is the DSN status, `diagnostic` the receiver's reply.
 *
 * An unattributed bounce is `sender`, the cause that never blocklists and never
 * advances the soft-bounce counter: a relay that cannot say the address is bad
 * must not be able to suppress it, or one reputation block or one DKIM outage
 * at the relay would wipe the list, five sends at a time.
 */
export function relayBounceCause(
	verdict: RelayBounceVerdict,
	report: { status?: string | undefined; diagnostic?: string | undefined }
): BounceCause {
	if (verdict === 'recipient' || verdict === 'sender') return verdict;
	const reply = readSmtpReply(report.diagnostic);
	return verdict === 'address-failed'
		? reportedRefusalCause(report.status, reply)
		: (enhancedCodeCause(causeCodeOf(report.status, reply)) ?? 'sender');
}
