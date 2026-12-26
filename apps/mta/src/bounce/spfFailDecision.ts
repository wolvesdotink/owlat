/**
 * What the MX listener answers to a message whose envelope sender failed SPF
 * hard (`-all`), once the whole message is known.
 *
 * SPF fails for nearly every forwarded message, because the forwarder's address
 * is not in the author's record, while the author's DKIM signature survives. So
 * the fail counts only when nothing else proves the `From:` domain (RFC 7489
 * §10.1, RFC 7208 Appendix G.2). A forgery of a domain that publishes `-all` has
 * no such proof, with or without a DMARC record, and is refused instead of filed:
 * the sender of a real message then learns about it.
 */

import type Redis from 'ioredis';
import type { SmtpReply } from '@owlat/smtp-listener';
import type { DkimVerifyResult } from '@owlat/mail-auth';
import { isIdentifierAligned, isUnprovenSpfFail } from '@owlat/shared/spfAlignment';
import { findMailboxRoute } from '../inbound/mailboxResolver.js';
import type { ArcVerdict } from './inboundArc.js';

export interface SpfFailEvidence {
	readonly spfResult?: string;
	/** The validated `From:` domain; empty when there is no single one. */
	readonly fromDomain: string;
	readonly dkim?: DkimVerifyResult;
	/** The passing `d=` that aligns with `fromDomain` when there is one. */
	readonly dkimSigningDomain?: string;
	readonly dmarcResult?: string;
	readonly arc?: ArcVerdict;
	readonly rcptTo?: string;
}

/** The refusal, or `undefined` when the message may go on. */
export async function spfFailReply(
	evidence: SpfFailEvidence,
	redis: Redis
): Promise<SmtpReply | undefined> {
	const { fromDomain, dkim, arc, rcptTo } = evidence;
	if (!isUnprovenSpfFail({ ...evidence, dkimResult: dkim?.result })) return undefined;

	// Anyone can seal a chain, and the list of trusted forwarders lives in Convex.
	// Mailbox delivery applies it and files an untrusted chain under Spam. The
	// other routes have no Spam folder, so nothing would stop a forgery there.
	if (
		arc?.cv === 'pass' &&
		arc.attestsOriginalPass &&
		rcptTo &&
		(await findMailboxRoute(redis, rcptTo))
	) {
		return undefined;
	}

	const isKeyLookupPending = dkim?.signatures.some(
		(signature) =>
			signature.verdict === 'temperror' && isIdentifierAligned(signature.domain ?? '', fromDomain)
	);
	if (isKeyLookupPending) {
		return {
			code: 451,
			enhanced: '4.7.5',
			text: 'SPF validation failed and the DKIM key cannot be looked up right now',
		};
	}
	return {
		code: 550,
		enhanced: '5.7.23',
		text: 'SPF validation failed and no DKIM signature proves the From domain',
	};
}
