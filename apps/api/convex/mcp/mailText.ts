/**
 * What a mail connection sees of a message's text.
 *
 * Two kinds of mail keep their text back unless the owner opened them to the
 * connection. Security mail (sign-in codes, password resets, login alerts) can
 * take over the member's other accounts: whoever steers the agent only has to
 * start a reset and read the mail. End-to-end encrypted mail was sent to be read
 * by its recipient alone. Sender, date and the fact that the mail exists stay
 * visible, so an agent can still say that something waits.
 *
 * Security mail is recognised by pattern, so this narrows what leaks; it cannot
 * promise that nothing does.
 *
 * Pure.
 */

import { htmlToPlainText } from '@owlat/shared/html';
import type { Doc } from '../_generated/dataModel';
import { scrubForInjection } from '../assistant/prompt';
import { isCodeOrSignInMail, isSecurityMail } from '../mail/interpret/eligibility';
import type { McpScopes } from './permissions';

/** Longest body one message returns; the rest is cut and flagged. */
const BODY_MAX_CHARS = 20_000;
/** How far into a body a code is looked for, in windows the detector reads whole. */
const SCAN_MAX_CHARS = 40_000;
const SCAN_WINDOW = 2_000;
const SCAN_OVERLAP = 200;

/** A link that signs in, confirms or resets by itself, and the words that introduce one. */
const ACTION_LINK = [
	/\b(?:magic link|sign[- ]?in link|log[- ]?in link|one[- ]time link|anmeldelink|login[- ]link)\b/i,
	/\b(?:sign in|log in|verify|confirm|activate|unlock|recover|anmelden|einloggen|bestätigen|aktivieren|verifizieren)\b[^\n]{0,120}\n?\s*<?https?:\/\/\S*(?:token|code|key|otp|verify|confirm|magic|reset|signin|login|auth)\S*/i,
	/https?:\/\/\S*(?:reset[-_]?password|password[-_]?reset|magic[-_]?link|verify[-_]?email)\S*/i,
];

/** Notices about a change to an account or a new sign-in, which a thief wants out of sight. */
const ACCOUNT_ALERT_SUBJECT = [
	/\b(?:security (?:alert|warning|notice|notification)|sicherheits(?:warnung|hinweis|meldung))\b/i,
	/\b(?:password|passcode|passkey|recovery (?:email|phone|address|code)|two[- ]factor|2fa|passwort|kennwort)\b.{0,40}\b(?:changed|updated|added|removed|disabled|enabled|turned (?:on|off)|geändert|hinzugefügt|entfernt|deaktiviert|aktiviert)\b/i,
	/\b(?:signed in|logged in) (?:from|on|to)\b.{0,40}\b(?:new|unknown|another) (?:device|location|browser)\b/i,
	/\b(?:neues gerät|unbekanntes gerät|ungewöhnliche (?:anmeldung|aktivität))\b/i,
];

/** A run of letters and digits that could be the code itself. */
const CODE_LIKE = /\b(?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{3,}\b/gi;

export type Withheld = 'security_mail' | 'sealed_mail';

/** Whether this subject and body look like security mail, further down than the first screen too. */
export function looksLikeSecurityMail(subject: string, text: string): boolean {
	if (isSecurityMail({ subject, freshText: text })) return true;
	if (ACCOUNT_ALERT_SUBJECT.some((pattern) => pattern.test(subject))) return true;
	const scanned = text.slice(0, SCAN_MAX_CHARS);
	if (ACTION_LINK.some((pattern) => pattern.test(scanned))) return true;
	for (let at = 0; at < scanned.length; at += SCAN_WINDOW - SCAN_OVERLAP) {
		if (isCodeOrSignInMail({ text: scanned.slice(at, at + SCAN_WINDOW) })) return true;
	}
	return false;
}

type MessageText = Pick<
	Doc<'mailMessages'>,
	'subject' | 'snippet' | 'searchBody' | 'inboundEncryptionInfo' | 'encryptionInfo' | 'outbound'
>;

/** Did this message travel end-to-end encrypted, in either direction? */
export function isSealedMail(
	message: Pick<MessageText, 'inboundEncryptionInfo' | 'encryptionInfo'>
): boolean {
	return message.inboundEncryptionInfo !== undefined || message.encryptionInfo?.isSealed === true;
}

/** Security mail as far as the message row alone tells: its subject and the excerpts it carries. */
export function isSecurityRow(message: MessageText): boolean {
	if (message.outbound !== undefined) return false;
	return looksLikeSecurityMail(message.subject, `${message.snippet}\n${message.searchBody ?? ''}`);
}

/** Why this connection may not see the message's text, or null when it may. */
export function withheldFor(
	message: MessageText,
	body: string,
	scopes: McpScopes
): Withheld | null {
	if (isSealedMail(message) && !scopes.has('postbox:sealed-mail')) return 'sealed_mail';
	if (scopes.has('postbox:security-mail') || message.outbound !== undefined) return null;
	return isSecurityRow(message) || looksLikeSecurityMail(message.subject, body)
		? 'security_mail'
		: null;
}

/** The subject beside a withheld text: a code in it is blanked, an encrypted one is left out. */
export function shownSubject(subject: string, withheld: Withheld | null): string {
	if (withheld === 'sealed_mail') return '(encrypted message)';
	const shown = withheld === 'security_mail' ? subject.replace(CODE_LIKE, '•••') : subject;
	return scrubbed(shown);
}

export function scrubbed(text: string | undefined): string {
	return text ? scrubForInjection(text) : '';
}

/** The plain text of a body, from its text part or else its HTML. */
export function plainBody(body: { text?: string; html?: string }): string {
	return body.text || (body.html ? htmlToPlainText(body.html, { preserveBreaks: true }) : '');
}

/** A body as a read tool returns it: filtered, cut to size and flagged when cut. */
export function bodyFields(plain: string) {
	return {
		body: scrubbed(plain.slice(0, BODY_MAX_CHARS)),
		...(plain.length > BODY_MAX_CHARS ? { body_truncated: true } : {}),
	};
}
