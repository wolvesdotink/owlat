/**
 * Bounce outcome — pure reducer for the post-classification effect emission.
 *
 * Mirrors the `apps/mta/src/dispatch/outcome.ts` shape: typed
 * classification + typed effect list + runner. The reducer has no side
 * effects, no Redis dependency, and no HTTP dependency — it consumes the
 * `BounceAttempt` produced by the pipeline + the original `BasePhaseCtx`
 * (parsed mail, raw bytes, rcptTo) and returns a list of `BounceEffect`s.
 *
 * See CONTEXT.md's MTA dispatch section.
 */

import type { DestinationProviderKey } from '@owlat/shared/deliverabilityRouting';
import type { BounceEffect } from './effects.js';
import type { FblSourceIspToken } from './fblProcessor.js';
import type { BasePhaseCtx, BounceAttempt } from './types.js';
import { addressText, firstAddress } from '../inbound/parsedAddress.js';
import type { InboundRoute } from '../inbound/router.js';
import { systemMailboxOfRoute, type SystemMailbox } from '../inbound/systemMailboxes.js';
import { forwardedMessageIdOf } from '@owlat/shared/forwardMessageId';
import { normalizeReturnPathHost } from '@owlat/shared/returnPathHost';

/**
 * The reducer's return type. `effects` runs through `applyEffects` in the
 * runner. Unlike the Dispatch reducer there is no `defer` field — the
 * bounce SMTP server doesn't re-queue messages; it always ACKs.
 */
export interface OutcomeReduction {
	effects: BounceEffect[];
}

/**
 * Pure reducer — given a Bounce attempt classification and the attempt's
 * ctx, returns the effects to apply.
 *
 * Tests assert against the returned data structure — no mocking of Redis,
 * metrics, logger, or fetch is required to verify the reducer's correctness.
 */
export function reduce(attempt: BounceAttempt, ctx: BasePhaseCtx): OutcomeReduction {
	let reduction: OutcomeReduction;
	switch (attempt.kind) {
		case 'fbl':
			reduction = reduceFbl(attempt);
			break;
		case 'dsn_attributed':
			reduction = reduceDsnAttributed(attempt);
			break;
		case 'dsn_unattributed':
			return reduceDsnUnattributed();
		case 'mailbox':
			return reduceMailbox(attempt, ctx);
		case 'endpoint_forward':
			return reduceEndpointForward(attempt, ctx);
		case 'inbound_accept':
			return reduceInboundAccept(attempt, ctx);
		case 'route_hold':
		case 'route_bounce':
		case 'unrecognized':
			return { effects: [] };
	}
	return applyFeedbackProvenancePolicy(reduction, attempt);
}

function applyFeedbackProvenancePolicy(
	reduction: OutcomeReduction,
	attempt: Extract<BounceAttempt, { kind: 'fbl' | 'dsn_attributed' }>
): OutcomeReduction {
	const feedback = attempt.kind === 'fbl' ? attempt.arf : attempt.bounce;
	// Direct reducer tests and legacy callers predate persisted provenance. The
	// live SMTP path always sets an explicit value via attachFeedbackProvenance.
	if (!feedback.feedbackProvenance) return reduction;
	// Unknown provenance never suppresses or trains anything; it is only counted,
	// so a feedback loop that delivers complaints we cannot attribute is visible.
	if (feedback.feedbackProvenance === 'unknown') {
		// A forward has no provenance record, because it is not a governed send.
		// The API answers its bounce with a notice in the mailbox that forwarded.
		if (
			attempt.kind === 'dsn_attributed' &&
			forwardedMessageIdOf(attempt.bounce.originalMessageId ?? '')
		) {
			return reduction;
		}
		return attempt.kind === 'fbl'
			? {
					effects: [
						{
							kind: 'metric_inc',
							metric: 'fbl_complaint_unknown_provenance',
							isp: ispFromComplaintMessage(attempt.arf.message),
						},
					],
				}
			: { effects: [] };
	}
	const deliveryDomain = feedback.feedbackProvenance;
	// The original job's id from the same persisted record, so a delayed DSN or
	// complaint joins the send that caused it in the logs.
	const correlation = feedback.correlationId ? { correlationId: feedback.correlationId } : {};
	const events = reduction.effects.map((effect): BounceEffect =>
		effect.kind === 'notify_convex'
			? {
					...effect,
					event: { ...effect.event, deliveryDomain, ...correlation },
				}
			: effect
	);
	if (deliveryDomain === 'production') return { effects: events };
	// Member previews retain only their authenticated lifecycle callback. They
	// never train breakers, warming, FBL/campaign counters, or suppression.
	return { effects: events.filter((effect) => effect.kind === 'notify_convex') };
}

/**
 * An ARF `Reported-Domain` that is safe to forward to Convex, else undefined.
 *
 * The value is internet-controlled report text. It is only ever used to LOOK UP
 * one of our own sending domains, so anything that cannot be a DNS name is
 * dropped rather than sanitised — a dropped hint costs a feedback-loop liveness
 * observation, while an oversized one would invalidate the whole complaint event
 * and the complaint itself would never reach the blocklist.
 *
 * Acceptance goes through the SHIPPED strict FQDN validator (the one the
 * return-path host is registered with), not a second looser regex: a laxer local
 * check accepted `.`, `..`, `-a.example`, empty labels and over-long labels,
 * none of which can be one of our sending domains.
 */
function safeReportedDomain(value: string | undefined): string | undefined {
	return normalizeReturnPathHost(value) ?? undefined;
}

/**
 * The FBL ISP token → destination-provider CELL key. The mapping is TOTAL and
 * the COMPILER enforces it: `satisfies Record<FblSourceIspToken, …>` means a
 * token added to `fblProcessor.isp()` without a row here fails to build, rather
 * than silently dropping that ISP's complaints out of the ramp's cell axis.
 *
 * `fblProcessor.isp()` resolves its own fixed token enum (it doubles as a
 * bounded Prometheus label), which is NOT the ramp's cell axis: it says `google`
 * where the cell axis says `gmail`, and it names FBL operators the cell axis
 * folds into `other`. `aol` maps to `yahoo` because that is exactly what the
 * SHIPPED classifier does with `aol.com` (`destinationProviderForDomain`) — the
 * two must agree or a Yahoo-operated complaint would land in a different cell
 * than the send it complains about. The two tokens that happen to spell a
 * destination-provider key (`microsoft`, `yahoo`) are listed like every other
 * one rather than passed through by a coincidence-of-spelling branch: a
 * passthrough would make those rows unreachable dead code.
 */
const FBL_ISP_TO_CELL = {
	microsoft: 'microsoft',
	yahoo: 'yahoo',
	aol: 'yahoo',
	google: 'gmail',
	comcast: 'other',
	mailru: 'other',
} as const satisfies Record<FblSourceIspToken, DestinationProviderKey>;

/**
 * The resolved feedback-loop ISP that is safe to forward, else undefined.
 *
 * Sibling of `safeReportedDomain` so both forwarded ARF provenance fields have
 * ONE shape and one place to change. Only a key of the shipped
 * destination-provider union is forwarded — the webhook event types it as that
 * union, so an unresolved (`undefined`) ISP is simply not sent, and a consumer
 * comparing it against `'yahoo'` compares against a checked constant. The map is
 * total over `FblSourceIspToken`, so a resolved token ALWAYS has a cell.
 */
function safeSourceIsp(value: FblSourceIspToken | undefined): DestinationProviderKey | undefined {
	if (value === undefined) return undefined;
	return FBL_ISP_TO_CELL[value];
}

function ispFromComplaintMessage(message: string | undefined): string {
	return message?.match(/from (\w+)/)?.[1] ?? 'unknown';
}

function reduceFbl(attempt: Extract<BounceAttempt, { kind: 'fbl' }>): OutcomeReduction {
	const { arf } = attempt;
	// The SHIPPED metric contract: the ISP label on `fbl_complaint` is re-parsed
	// from the classifier's message text, NOT from `arf.sourceIsp`. Named for where
	// it comes from so it cannot be confused with the forwarded provenance below.
	const ispFromMessage = ispFromComplaintMessage(arf.message);
	const effects: BounceEffect[] = [];

	if (arf.organizationId) {
		effects.push({
			kind: 'circuit_breaker_outcome',
			orgId: arf.organizationId,
			outcome: 'complained',
		});
	}

	effects.push({
		kind: 'metric_inc',
		metric: 'fbl_complaint',
		isp: ispFromMessage,
		attributed: arf.originalMessageId ? 'yes' : 'no',
	});

	// Per-campaign attribution (from the original message's `Feedback-ID`). This
	// runs independently of org attribution: a complaint that carries a campaign
	// id but no org id used to fall through to only the flat `total` counter and
	// never enter any rate window. Now it gets its own per-campaign counter AND
	// is rate-tracked (the record effect alerts on crossing 0.3%).
	if (arf.campaignId) {
		effects.push({
			kind: 'metric_inc',
			metric: 'fbl_complaint_by_campaign',
			campaign: arf.campaignId,
			isp: ispFromMessage,
		});
		effects.push({
			kind: 'campaign_complaint_record',
			campaignId: arf.campaignId,
			organizationId: arf.organizationId,
		});
	}

	// Surface the complaint to Convex when we have ANY attribution handle.
	// Preferred: the original Message-ID (attributes to the exact send).
	// Fallback (RFC 5965 §3.2): the complained recipient address, used to
	// suppress by email when the Message-ID is redacted (e.g. Gmail FBL).
	// Without this fallback a redacted complaint would only bump a metric and
	// never reach the blocklist/reputation path — silently inflating the
	// complaint rate past the Gmail <0.3% threshold.
	const reportedDomain = safeReportedDomain(arf.reportedDomain);
	const reportSourceIsp = safeSourceIsp(arf.sourceIsp);

	if (arf.originalMessageId || arf.recipient) {
		effects.push({
			kind: 'notify_convex',
			event: {
				event: 'complained',
				...(arf.originalMessageId ? { messageId: arf.originalMessageId } : {}),
				...(arf.recipient ? { recipient: arf.recipient } : {}),
				organizationId: arf.organizationId,
				message: arf.message,
				// RFC 5965 `Reported-Domain` (OUR sending/DKIM domain) plus the
				// resolved feedback-loop ISP. Convex uses the pair to keep a
				// DKIM-domain-based feedback-loop enrollment (Yahoo's CFL) marked
				// live. Both are BOUNDED here, not downstream: the reported domain
				// is internet-controlled ARF text, and an oversized value that
				// failed the webhook event validator would drop the whole
				// complaint — a complaint must always reach the blocklist.
				...(reportedDomain ? { reportedDomain } : {}),
				...(reportSourceIsp ? { sourceIsp: reportSourceIsp } : {}),
				timestamp: Date.now(),
			},
		});
	}

	effects.push({ kind: 'fbl_stats_record' });

	return { effects };
}

function reduceDsnAttributed(
	attempt: Extract<BounceAttempt, { kind: 'dsn_attributed' }>
): OutcomeReduction {
	const { bounce } = attempt;
	return {
		effects: [
			{
				kind: 'notify_convex',
				event: {
					event: 'bounced',
					messageId: bounce.originalMessageId,
					organizationId: bounce.organizationId,
					bounceType: bounce.bounceType,
					// A DSN refusing our sending identity: Convex keeps the address.
					...(bounce.bounceCause === 'sender' ? { bounceCause: 'sender' as const } : {}),
					message: bounce.message,
					timestamp: Date.now(),
				},
			},
		],
	};
}

function reduceDsnUnattributed(): OutcomeReduction {
	return {
		effects: [{ kind: 'metric_inc', metric: 'unattributed_bounce' }],
	};
}

function reduceMailbox(
	attempt: Extract<BounceAttempt, { kind: 'mailbox' }>,
	ctx: BasePhaseCtx
): OutcomeReduction {
	const { parsed, rawBuffer, spfResult, envelopeFromDomain, dkimSigningDomain, returnPath } = ctx;
	const {
		mailbox,
		rcptTo,
		attachments,
		toAddrs,
		ccAddrs,
		bccAddrs,
		references,
		dkimResult,
		dmarcResult,
		dmarcPolicy,
		arcCv,
		arcSealerDomain,
		arcAttestsOriginalPass,
	} = attempt;

	const deliveryId = `mb-${parsed.messageId ?? Date.now()}-${rcptTo}`;

	return {
		effects: [
			{
				kind: 'notify_convex',
				event: {
					event: 'inbound.mailbox.received',
					messageId: parsed.messageId,
					organizationId: mailbox.organizationId,
					message: `Postbox delivery from ${addressText(parsed.from)} to ${rcptTo}`,
					mailboxPayload: {
						deliveryId,
						recipientAddress: rcptTo,
						rawBytesBase64: rawBuffer.toString('base64'),
						from: firstAddress(parsed.from) ?? '',
						to: [...toAddrs],
						cc: [...ccAddrs],
						bcc: [...bccAddrs],
						replyTo: firstAddress(parsed.replyTo),
						// SMTP envelope sender (RFC 5321 MAIL FROM). `''` for the
						// null sender (`<>`) of a DSN/bounce — the Convex vacation
						// hook keys its RFC 3834 §2 anti-backscatter skip off this,
						// not the spoofable `From:` header.
						returnPath: returnPath ?? '',
						subject: parsed.subject ?? '(no subject)',
						textBody: parsed.text ?? undefined,
						htmlBody: parsed.html !== false ? (parsed.html ?? undefined) : undefined,
						messageId: parsed.messageId ?? deliveryId,
						inReplyTo: parsed.inReplyTo?.replace(/[<>]/g, '') ?? undefined,
						references,
						date: parsed.date ? parsed.date.getTime() : undefined,
						dkimResult,
						dmarcResult,
						dmarcPolicy,
						// Verified ARC verdict (RFC 8617, Sealed Mail A5). Convex applies
						// the trusted-forwarder override against its editable allow-list —
						// the MTA only reports the cryptographic verdict.
						arcCv,
						arcSealerDomain,
						arcAttestsOriginalPass,
						attachments: attachments.map((att) => ({
							filename: att.filename,
							contentType: att.contentType,
							size: att.size,
							contentId: att.contentId,
							partIndex: att.partIndex,
						})),
						// RFC 8601 auth verdict. SPF (`onMailFrom`, threaded via the
						// session → ctx), DKIM, and DMARC (both in `onData` over the
						// raw bytes — see `dkimResult` / `dmarcResult` above) are all
						// computed inbound here. ARC / spam / virus are still left
						// undefined (not verified inbound yet) rather than trusting an
						// attacker-suppliable Authentication-Results header; Convex
						// stores whatever is present and routes spam verdicts to the
						// Spam folder.
						spfResult,
						// DMARC alignment inputs (envelope MAIL FROM domain + DKIM d=
						// domain), stored beside the verdicts on `mailMessages` so a
						// later impersonation heuristic need not re-parse the .eml.
						envelopeFromDomain,
						dkimSigningDomain,
					},
					timestamp: Date.now(),
				},
			},
			{
				kind: 'mailbox_quota_bump',
				address: rcptTo,
				deltaBytes: rawBuffer.length,
			},
		],
	};
}

function reduceEndpointForward(
	attempt: Extract<BounceAttempt, { kind: 'endpoint_forward' }>,
	ctx: BasePhaseCtx
): OutcomeReduction {
	return {
		effects: [
			{
				kind: 'forward_to_endpoint',
				route: attempt.route,
				parsed: ctx.parsed,
				rcptTo: attempt.rcptTo,
				// RFC 8601 inbound auth verdicts + DMARC alignment inputs, threaded
				// to the external endpoint's webhook payload beside the message so a
				// downstream consumer can show an honest sender badge. All optional.
				auth: {
					spfResult: ctx.spfResult,
					dkimResult: ctx.dkimResult,
					dmarcResult: ctx.dmarcResult,
					dmarcPolicy: ctx.dmarcPolicy,
					envelopeFromDomain: ctx.envelopeFromDomain,
					dkimSigningDomain: ctx.dkimSigningDomain,
				},
			},
		],
	};
}

/** `systemMailbox` for the payload, present only on the built-in route. */
function systemMailboxField(route: InboundRoute): { systemMailbox?: SystemMailbox } {
	const systemMailbox = systemMailboxOfRoute(route);
	return systemMailbox ? { systemMailbox } : {};
}

function reduceInboundAccept(
	attempt: Extract<BounceAttempt, { kind: 'inbound_accept' }>,
	ctx: BasePhaseCtx
): OutcomeReduction {
	const {
		parsed,
		rawBuffer,
		spfResult,
		dkimResult,
		dmarcResult,
		dmarcPolicy,
		envelopeFromDomain,
		dkimSigningDomain,
		arcCv,
		arcSealerDomain,
		arcAttestsOriginalPass,
	} = ctx;
	const { route, rcptTo, attachments, headers } = attempt;
	const effects: BounceEffect[] = [];

	// Attachment METADATA — the bytes ride `rawBytesBase64` below, as whole raw
	// MIME, exactly as the personal-mailbox route has always sent them. This
	// used to emit one `stage_attachment` effect per attachment instead,
	// copying each base64 body into Redis for an hour under
	// `mta:inbound-att:<messageId>:<index>` so the payload could carry a
	// `redisKey` pointing at it — and nothing ever fetched one.
	//
	// `partIndex` is the MIME walk position, the same `String(index)` semantics
	// `resolveRoute`/`extractAttachmentAt` speak, so a reader can address the
	// exact part rather than guessing from a filename two parts may share.
	const attachmentMeta = attachments.map((att) => ({
		filename: att.filename,
		contentType: att.contentType,
		size: att.size,
		partIndex: String(att.index),
	}));

	const referencesString = Array.isArray(parsed.references)
		? parsed.references.join(' ')
		: (parsed.references ?? undefined);

	effects.push({
		kind: 'notify_convex',
		event: {
			event: 'inbound.received',
			messageId: parsed.messageId,
			organizationId: route.organizationId,
			message: `Inbound from ${addressText(parsed.from)} to ${rcptTo}`,
			inboundPayload: {
				from: firstAddress(parsed.from) ?? '',
				to: rcptTo,
				subject: parsed.subject ?? '(no subject)',
				textBody: parsed.text ?? undefined,
				htmlBody: parsed.html !== false ? (parsed.html ?? undefined) : undefined,
				headers: { ...headers },
				date: parsed.date?.toISOString(),
				messageId: parsed.messageId ?? undefined,
				inReplyTo: parsed.inReplyTo?.replace(/[<>]/g, '') ?? undefined,
				references: referencesString,
				// The whole message, so Convex can seal the raw `.eml`, run the
				// inbound malware scan over it and re-extract attachment parts.
				// Mirrors the personal-mailbox payload's field of the same name.
				rawBytesBase64: rawBuffer.toString('base64'),
				// RFC 8601 inbound auth verdicts (SPF/DKIM/DMARC + published policy),
				// computed in `onData` and threaded through the ctx. The AI-inbox
				// path used to DROP these before persisting; now they ride to
				// `inboundMessages` so the reader can show an honest sender badge.
				// Absent verdicts stay absent (renders "unknown", never "pass").
				spfResult,
				dkimResult,
				dmarcResult,
				dmarcPolicy,
				// The domains SPF and DKIM authenticated, so the receiver can
				// check alignment against the `From:` rather than trusting a bare
				// pass that may have authenticated the attacker's own domain.
				envelopeFromDomain,
				dkimSigningDomain,
				// The verified ARC chain (RFC 8617). A forwarder the operator
				// trusts, sealing a valid chain that attests the ORIGINAL passed,
				// is what rescues a DMARC fail on forwarded mail — and the
				// receiving side cannot make that call without the triple. The
				// personal-mailbox payload has always carried it; this route saw
				// only the bare `fail` and refused to file such a message's
				// attachments under the sender who really sent them.
				arcCv,
				arcSealerDomain,
				arcAttestsOriginalPass,
				attachments: attachmentMeta,
				...systemMailboxField(route),
			},
			timestamp: Date.now(),
		},
	});

	return { effects };
}
