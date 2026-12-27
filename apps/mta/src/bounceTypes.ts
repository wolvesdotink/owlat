/** What a bounce or complaint report says about an email. Import these from `./types.js`. */

import type { DeliveryDomain } from '@owlat/shared';
import type { BounceCause } from '@owlat/shared/smtpBlockCategories';
import type { FblSourceIspToken } from './bounce/fblProcessor.js';

export type FinalFailure = Pick<BounceClassification, 'bounceType' | 'bounceCause'> & {
	status?: string;
};

export interface BounceClassification {
	type: 'bounced' | 'complained';
	bounceType: 'hard' | 'soft';
	/**
	 * Set to `sender` when the DSN's status code refuses our sending identity
	 * rather than the address. Absent means the recipient's bounce.
	 */
	bounceCause?: BounceCause;
	message: string;
	diagnosticCode?: string;
	/**
	 * Set when the machine-readable part of an RFC 3464 report says `Action:
	 * failed`: what the fields of that one recipient say, as a report can name several.
	 */
	finalFailure?: FinalFailure;
	originalMessageId?: string;
	organizationId?: string;
	/** Server-persisted production/test attribution for delayed feedback. */
	deliveryDomain?: DeliveryDomain;
	/** Unknown/mixed provenance is explicitly non-destructive. */
	feedbackProvenance?: DeliveryDomain | 'unknown';
	/**
	 * The original job's correlation id, read from the server-persisted send
	 * record (never from the report) and echoed on the delayed-feedback webhook.
	 * Log-only; absent for records written before it was persisted.
	 */
	correlationId?: string;
	/**
	 * The complained/bounced recipient address, extracted from the ARF
	 * feedback-report part (RFC 5965 §3.2 `Original-Rcpt-To` /
	 * `Removed-Recipient` / `Original-Recipient`). Used to suppress the
	 * complainer by email when the original Message-ID is unrecoverable
	 * (e.g. Gmail FBL redacts the original message), so a complaint still
	 * lands the recipient on the blocklist rather than evaporating into a
	 * metric. RFC 5321/5322 ABNF redaction is common, so this is the only
	 * attribution handle on a large fraction of real-world complaints.
	 */
	recipient?: string;
	/**
	 * Campaign identifier extracted from the original message's `Feedback-ID`
	 * header (field 2, `campaign` stream — see
	 * `delivery/sendComposition/feedbackId.ts`). Lets a complaint be rate-tracked
	 * per-campaign even when no `organizationId` is extractable, closing the gap
	 * where unattributed complaints never entered any rate window.
	 */
	campaignId?: string;
	/**
	 * ARF `Feedback-Type` from the structured `message/feedback-report` part
	 * (RFC 5965 §3.2 / §7.3 registry): `abuse`, `fraud`, `virus`, `not-spam`,
	 * `auth-failure`, … For a "Report Spam" complaint this is `abuse`. Surfaced
	 * so downstream can tell a spam complaint apart from other report classes
	 * rather than treating every ARF as a hard complaint.
	 */
	feedbackType?: string;
	/**
	 * ARF `Reported-Domain` — the domain being complained about (RFC 5965 §3.2),
	 * read from the structured feedback-report part rather than guessed.
	 */
	reportedDomain?: string;
	/**
	 * ARF `Source-IP` — the IP the reported message was received from (RFC 5965
	 * §3.2), read from the structured feedback-report part.
	 */
	sourceIp?: string;
	/**
	 * Normalized source ISP — the bounded `\w+` enum `FblSourceIspToken` owns.
	 * Derived from the structured feedback-report
	 * `User-Agent`/`Reported-Domain`/`Source-IP` fields, falling back to the
	 * `Received` trace, rather than only guessing from `Received`.
	 */
	sourceIsp?: FblSourceIspToken;
}
