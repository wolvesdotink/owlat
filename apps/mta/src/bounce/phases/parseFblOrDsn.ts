/**
 * Phase: classify the inbound mail as FBL/ARF complaint, attributed DSN
 * bounce, or unattributed DSN bounce.
 *
 * Complaint deduplication is intrinsic to FBL classification. An atomically
 * reserved complaint continues through durable persistence; only a completed
 * reservation is silently ACKed. The server releases a reservation before a
 * transient 451 so the same feedback bytes can be retried.
 *
 * On `continue`, the ctx is unchanged and the next phase (`resolveRoute`)
 * decides whether this is a mailbox delivery, a routed inbound, or
 * unrecognized.
 */

import { tryParseARF, reserveComplaint, generateDedupKey } from '../fblProcessor.js';
import { parseBounce } from '../parser.js';
import { extractReportParts } from '../reportParts.js';
import { resolveVerpDigest } from '../feedbackProvenance.js';
import { tryParseForwardedComplaint } from '../forwardedComplaint.js';
import { isComplaintMailbox, systemMailboxHosts } from '../../inbound/systemMailboxes.js';
import { logger } from '../../monitoring/logger.js';
import type { Phase } from '../pipeline.js';
import type { BasePhaseCtx } from '../types.js';

export const parseFblOrDsnPhase: Phase<BasePhaseCtx, BasePhaseCtx> = {
	name: 'parse_fbl_or_dsn',
	async run(deps, ctx) {
		const { parsed, rcptTo, rawBuffer } = ctx;

		// Recover the non-body MIME parts (message/delivery-status, feedback-report,
		// message/rfc822, …) the scrapers read. `parseMessage` only surfaces
		// disposition/filename parts in `parsed.attachments`, but real DSNs/ARFs set
		// neither on their report parts — so they are walked out of the raw bytes
		// (behavior-preserving vs. mailparser's attachment surfacing).
		const reportParts = extractReportParts(rawBuffer);

		// 1. Try ARF/FBL (complaints) first — they're the highest-signal
		//    classification and have an authoritative duplicate-check.
		// `rcptTo` is threaded in so an RFC 9477 report delivered to our SIGNED
		// `fbl+…@` complaint address attributes to the send even when the provider
		// redacted the original message (the common case for consumer FBLs).
		//
		// A plain forward of one of our messages is a complaint too, but only when
		// it was sent to a complaint mailbox (`fbl+…@`, `abuse@`, `postmaster@`):
		// anywhere else a forwarded newsletter is just mail.
		const parsedComplaint =
			tryParseARF(parsed, reportParts, { rcptTo }) ??
			(isComplaintMailbox(rcptTo, systemMailboxHosts(deps.config))
				? tryParseForwardedComplaint(parsed, reportParts)
				: null);
		if (parsedComplaint) {
			// Before the dedup key, which is built from the message id.
			const complaint = await resolveVerpDigest(deps.redis, parsedComplaint);
			const dedupKey = generateDedupKey(parsed, complaint.originalMessageId);
			const dedup = await reserveComplaint(deps.redis, dedupKey);
			if (dedup.kind === 'completed') {
				logger.info(
					{
						messageId: complaint.originalMessageId,
						dedupKey,
						dedupState: dedup.kind,
					},
					'Completed FBL complaint skipped'
				);
				return { kind: 'dropSilently', reason: 'duplicate_fbl_complaint' };
			}
			return {
				kind: 'bounceTo',
				attempt: { kind: 'fbl', arf: complaint, dedupReservation: dedup.reservation },
			};
		}

		// 2. Try DSN bounce.
		const parsedBounce = parseBounce(parsed, reportParts, rcptTo);
		const bounceResult = parsedBounce && (await resolveVerpDigest(deps.redis, parsedBounce));
		if (bounceResult && bounceResult.originalMessageId) {
			return {
				kind: 'bounceTo',
				attempt: { kind: 'dsn_attributed', bounce: bounceResult },
			};
		}
		if (bounceResult) {
			// DSN parsed but lacks an original Message-ID — record the metric
			// and accept (we can't attribute, but the recipient already paid
			// the bandwidth cost).
			return { kind: 'bounceTo', attempt: { kind: 'dsn_unattributed' } };
		}

		// `parseBounce` returns null both for "this isn't a bounce" AND for a
		// real bounce we couldn't attribute (no VERP token, no usable header).
		// A message addressed to our `bounce+…` VERP envelope IS such a bounce by
		// construction — `onRcptTo` only accepts that prefix for the bounce
		// processor. Classify it as `dsn_unattributed` so the unattributed-bounce
		// metric fires (RFC 3464: DSNs may lack a recoverable Message-ID; that
		// feedback must be observable, not silently routed to `unrecognized`).
		if (rcptTo?.startsWith('bounce+')) {
			return { kind: 'bounceTo', attempt: { kind: 'dsn_unattributed' } };
		}

		// 3. Not a complaint, not a bounce — defer routing to the next phase.
		return { kind: 'continue', ctx };
	},
};
