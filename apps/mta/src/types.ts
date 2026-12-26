/**
 * Core types for the owlat-mta service
 */

import type { MtaRoutingReentry } from '@owlat/mta-protocol';
import type { DeliveryDomain, GovernedMessageType } from '@owlat/shared';
import type { BounceCause } from '@owlat/shared/smtpBlockCategories';
import type { SmtpPhase } from '@owlat/smtp-client';
import type { DestinationProviderKey } from '@owlat/shared/deliverabilityRouting';
import type { FblSourceIspToken } from './bounce/fblProcessor.js';
import type { SystemMailbox } from './inbound/systemMailboxes.js';

// ============ Email Job Types ============

export interface EmailJob {
	/** Owlat internal message ID for correlation (becomes providerMessageId in Convex) */
	messageId: string;
	/** Stable identity of the initial GroupMQ intake reservation. Absent on retained legacy jobs. */
	intakeReceiptId?: string;
	/** Unique bounded work identity; provider correlation remains messageId. */
	workAttemptId?: string;
	/**
	 * The intake's `x-owlat-correlation` header, validated. Echoed on every
	 * webhook this job emits and bound to its log lines; it keys nothing else.
	 * Absent on jobs whose producer sent none and on retained legacy jobs.
	 */
	correlationId?: string;
	/** Durable predecessor→successor handoff promoted when a deferred job starts. */
	deferHandoffId?: string;
	/**
	 * Stable identity of this job's defer chain, carried verbatim across every
	 * re-enqueue. One retry ladder owns ONE handoff receipt slot keyed by this,
	 * rather than a fresh four-day key per deferral. Absent on the first attempt
	 * (the root derives it) and on jobs enqueued before chains existed.
	 */
	deferChainId?: string;
	/** Recipient email address */
	to: string;
	/** Sender email address */
	from: string;
	/** Email subject line */
	subject: string;
	/** HTML content */
	html: string;
	/** Plain text content (auto-generated from HTML if omitted) */
	text?: string;
	/**
	 * Postbox-only complete PGP/MIME message. When present the SMTP sender uses
	 * these exact bytes instead of rebuilding MIME from `html`/`text`.
	 */
	sealedMimeBase64?: string;
	/**
	 * The finished message in the shared store (`queue/contentStore.ts`). When
	 * present the SMTP sender signs and sends those bytes; `subject`, `html` and
	 * `text` are what content screening reads.
	 */
	contentId?: string;
	/** Optional reply-to address */
	replyTo?: string;
	/** Optional custom headers */
	headers?: Record<string, string>;
	/**
	 * Optional MIME attachments, only for a few small files: internally-generated
	 * mail (e.g. TLS-RPT aggregate reports per RFC 8460 §5.3) and system mail. The
	 * files of tenant mail are in `storedAttachments`. `contentBase64` is the raw attachment bytes
	 * base64-encoded so the job survives JSON serialization through Redis.
	 */
	attachments?: EmailAttachment[];
	/** Files kept in the shared store (`queue/contentStore.ts`) as {@link EmailAttachment}[] JSON. */
	storedAttachments?: { contentId: string; count: number; bytes: number };
	/** IP pool for routing: transactional (time-sensitive) or campaign (bulk) */
	ipPool: IpPoolType;
	/**
	 * Queue lane, set by the MTA from the authenticated intake (never read from
	 * the request body). `postbox` and `system` give that mail its own GroupMQ
	 * group per domain; `transactional` and `bulk` mark governed mail on the other
	 * type's pool; absent means the shared `{ipPool}:{domain}` group. It is carried
	 * on the job so a defer re-enqueue lands back on the same lane.
	 */
	queueLane?: QueueLane;
	/** Organization ID for circuit breaker and webhook correlation */
	organizationId: string;
	/** Authenticated production-vs-member-preview effect domain. */
	deliveryDomain?: DeliveryDomain;
	/**
	 * Convex asked for a signed `mailto:` target in front of the message's HTTPS
	 * `List-Unsubscribe` one (`smtp/send/compose.ts`). Governed intake only.
	 */
	listUnsubscribeMailto?: true;
	/**
	 * The governed stream the message belongs to. Only campaign and automation
	 * mail is withdrawn when its recipient unsubscribes
	 * (`intelligence/marketingOptOut.ts`). Absent on Postbox and system mail and
	 * on jobs retained from before the field existed.
	 */
	messageType?: GovernedMessageType;
	/** Engagement score 0-100 from Convex contact activity (for priority ordering) */
	engagementScore?: number;
	/** Domain for DKIM signing */
	dkimDomain: string;
	/**
	 * Convex's statement that `dkimDomain` is a sending domain registered with
	 * this MTA, so the message must not leave unsigned. Absent ⇒ the historic
	 * rule: sign when a key resolves, otherwise send unsigned.
	 */
	requireDkimSignature?: boolean;
	/**
	 * Wall-clock ms when the message was *first* enqueued. Set on the initial
	 * `queue.add` and carried verbatim across every defer re-enqueue so the
	 * worker can enforce a max-message-age give-up (RFC 5321 §4.5.4.1) that
	 * survives re-queues. Absent on legacy jobs — the worker falls back to the
	 * GroupMQ `ReservedJob.timestamp` of the current attempt.
	 */
	firstEnqueuedAt?: number;
	/**
	 * Epoch ms after which the message must not be delivered any more, whatever
	 * its age. Absent means only the age limit applies.
	 */
	deliverBy?: number;
	/**
	 * How many times a receiver has deferred this message (a retryable 4xx or
	 * every MX host failing), carried across defer re-enqueues. Self-throttle
	 * defers never reached the receiver and do not count. The retry delay
	 * escalates with it (`dispatch/retryEscalation.ts`). Absent means none.
	 */
	remoteDeferrals?: number;
	/**
	 * This message's refusal reached the ramp (`dispatch/outcomeClassifiedResponse.ts`).
	 * Carried across defer re-enqueues, but lost when a governed message goes back to Convex.
	 */
	refusalReported?: true;
	/** Authenticated last-mile routing lease issued by this MTA. */
	routingLease?: {
		token: string;
		destinationProvider: DestinationProviderKey;
		probe: boolean;
		globalProbe?: boolean;
		ip?: string;
		eligibilityGeneration?: number;
		globalBreakerGeneration?: number;
		providerBreakerGeneration?: number;
		warmingReservation?: {
			ip: string;
			messageId: string;
			utcDate: string;
			expiresAt: number;
		};
	};
	/** Opaque handle to server-side Convex state; contains no tenant content. */
	routingReentryToken?: string;
	/**
	 * Callback material whose canonical digest is authenticated by the token.
	 * Carried verbatim from the intake wire, so it IS the wire's declaration
	 * (`@owlat/mta-protocol`) rather than a structural copy of it.
	 */
	routingReentry?: MtaRoutingReentry;
}

export type IpPoolType = 'transactional' | 'campaign';

/**
 * Dedicated GroupMQ lane; see `buildGroupKey` in `queue/groups.ts`. The lane, or
 * the pool without one, also says how urgent the mail is (`queue/mailClass.ts`).
 */
export type QueueLane = 'postbox' | 'system' | 'transactional' | 'bulk';

/** A single MIME attachment carried on an {@link EmailJob}. */
export interface EmailAttachment {
	/** Suggested filename (Content-Disposition). */
	filename: string;
	/** MIME type, e.g. `application/tlsrpt+gzip`. */
	contentType: string;
	/** Raw attachment bytes, base64-encoded. */
	contentBase64: string;
}

export interface EmailJobResult {
	success: boolean;
	/** Raw SMTP response string on success */
	smtpResponse?: string;
	/** Remote message ID from the receiving server's SMTP response */
	remoteMessageId?: string;
	/** Error message on failure */
	error?: string;
	/**
	 * Bounce classification. `'ambiguous'` is the post-DATA drop with no server
	 * reply (AMBIGUOUS_TIMEOUT): the message may already have been accepted,
	 * so it is TERMINAL but must NOT be treated as a hard bounce — no recipient
	 * suppression and no bounce-reputation penalties (see `dispatch/outcome.ts`).
	 * `'held'` is our own wait, with no envelope sent: the source IP lost its
	 * eligibility, or an MX host was behind our own connection limit.
	 */
	bounceType?: 'hard' | 'soft' | 'deferred' | 'ambiguous' | 'held';
	/** SMTP response code */
	smtpCode?: number;
	/** Enhanced status code (e.g., 5.1.1) */
	enhancedCode?: string;
	/**
	 * The protocol phase the server's reply came in. A synthetic refusal about the
	 * recipient (no MX, Null MX, no SMTPUTF8) has none. A reply before RCPT TO is
	 * about our sending identity, never the recipient.
	 */
	smtpPhase?: SmtpPhase;
}

// ============ Webhook Event Types ============

// Moved to `webhookEventTypes.ts` and re-exported here so every existing
// `from './types.js'` import keeps working unchanged.
export type {
	GooglePostmasterStatsEvent,
	GooglePostmasterWebhookEvent,
	MtaWebhookEvent,
	MtaWebhookEventType,
} from './webhookEventTypes.js';

/**
 * RFC 8601 inbound authentication verdicts plus the DMARC alignment inputs, as
 * computed by the MTA over the raw bytes at ingest. Every field is optional: a
 * disabled check (or an absent identity) leaves it `undefined`, which the
 * downstream consumer must render as "unknown" — never as a pass.
 */
export interface InboundAuthVerdicts {
	/** SPF result on the SMTP envelope MAIL FROM (RFC 7208 §2.6 keyword). */
	spfResult?: string;
	/** DKIM result on the strongest signature (RFC 6376 / RFC 8601 keyword). */
	dkimResult?: string;
	/** DMARC result binding SPF/DKIM to the From domain (RFC 7489). */
	dmarcResult?: string;
	/** Published DMARC policy (`none`/`quarantine`/`reject`) for the From domain. */
	dmarcPolicy?: string;
	/** DMARC alignment input: the SMTP envelope MAIL FROM domain. */
	envelopeFromDomain?: string;
	/** DMARC alignment input: the d= domain of the passing DKIM signature. */
	dkimSigningDomain?: string;
	/**
	 * ARC chain-validation result (`cv=`, RFC 8617). Only `pass`
	 * is eligible to rescue a DMARC fail. Absent on older MTA builds / no chain.
	 */
	arcCv?: string;
	/** `d=` of the outermost ARC seal — the forwarder vouching for the message. */
	arcSealerDomain?: string;
	/**
	 * Whether the sealer's sealed ARC-Authentication-Results attest the ORIGINAL
	 * message passed DMARC (or carried an aligned, passing SPF/DKIM). Convex only
	 * honours a trusted-forwarder rescue when this is true.
	 */
	arcAttestsOriginalPass?: boolean;
}

/** Personal-mailbox (Postbox) inbound payload — includes raw RFC822 for storage */
export interface MailboxInboundPayload extends InboundAuthVerdicts {
	deliveryId: string;
	recipientAddress: string;
	rawBytesBase64: string;
	from: string;
	to: string[];
	cc: string[];
	bcc: string[];
	replyTo?: string;
	/**
	 * SMTP envelope sender (RFC 5321 MAIL FROM / return-path). `''` for the
	 * null sender (`<>`) of a bounce/DSN. Downstream uses this — not the
	 * spoofable `From:` header — to suppress vacation auto-replies to bounces
	 * (RFC 3834 §2). Optional for backward compatibility with older MTA builds.
	 */
	returnPath?: string;
	subject: string;
	textBody?: string;
	htmlBody?: string;
	messageId: string;
	inReplyTo?: string;
	references?: string;
	date?: number;
	attachments: Array<{
		filename: string;
		contentType: string;
		size: number;
		contentId?: string;
		partIndex: string;
	}>;
	spamScore?: number;
	spamVerdict?: 'ham' | 'spam' | 'quarantine';
	virusVerdict?: 'clean' | 'infected' | 'skipped';
}

/** Parsed inbound email content forwarded to Convex (AI-inbox `inbound.received`) */
export interface InboundEmailPayload extends Pick<
	InboundAuthVerdicts,
	| 'spfResult'
	| 'dkimResult'
	| 'dmarcResult'
	| 'dmarcPolicy'
	// The alignment inputs ride along too: Convex decides whether a From with
	// no published DMARC policy may still be scoped to the contact it claims,
	// and that decision is only worth anything with the authenticated domains
	// in hand.
	| 'envelopeFromDomain'
	| 'dkimSigningDomain'
	// The ARC triple, for the same reason the personal-mailbox payload carries
	// it: a trusted forwarder's valid seal RESCUES a DMARC fail (RFC 8617), and
	// without these three the receiving side sees only the bare `fail` and
	// refuses to file a forwarded message's attachments under its real sender.
	| 'arcCv'
	| 'arcSealerDomain'
	| 'arcAttestsOriginalPass'
> {
	from: string;
	to: string;
	subject: string;
	textBody?: string;
	htmlBody?: string;
	headers: Record<string, string>;
	date?: string;
	messageId?: string;
	inReplyTo?: string;
	references?: string;
	/**
	 * The whole message as base64 RFC822 — the same field the personal-mailbox
	 * payload has always carried. Convex seals it into `_storage`, scans it for
	 * malware and re-extracts MIME parts from it, which is how attachment BYTES
	 * become reachable on this route at all.
	 *
	 * Optional because it is additive on a live wire: an MTA that predates it
	 * (or a DLQ event queued before the deploy) simply omits it, and the
	 * receiving side stores the message with no raw blob rather than failing.
	 */
	rawBytesBase64?: string;
	/**
	 * Set only when the built-in `postmaster@`/`abuse@` route accepted the
	 * message (`systemMailboxOfRoute`). Convex keeps such mail to instance
	 * admins and out of the agent, contacts and audiences. Absent on every
	 * other route, an operator's own exact route of the same name included.
	 */
	systemMailbox?: SystemMailbox;
	// Metadata only — the bytes ride `rawBytesBase64` above, not this array.
	// `partIndex` is the MIME walk position `@owlat/shared/mailMime`'s
	// `extractAttachmentAt` addresses a part by; without it a reader can only
	// match on filename, which is ambiguous for two identically-named parts.
	attachments: Array<{
		filename?: string;
		contentType: string;
		size: number;
		partIndex: string;
	}>;
}

// ============ Domain Throttle Types ============

export type { DestinationProviderProfile } from '@owlat/shared/deliverabilityPolicy';

// ============ SMTP Intelligence Types ============

export type SmtpDomainStatus = 'healthy' | 'degraded' | 'blocking';

// ============ Circuit Breaker and Warming Types ============

export type {
	CircuitBreakerState,
	CircuitState,
	WarmingPhase,
	WarmingState,
} from './sendingStateTypes.js';

// ============ IP Pool Types ============

export interface IpPoolConfig {
	transactional: string[];
	campaign: string[];
}

// ============ DKIM Types ============

export interface DkimKeyConfig {
	selector: string;
	privateKey: string;
	/**
	 * Owning organization (the cross-tenant DKIM guard). When set, the key may only
	 * sign for jobs from this organization — see {@link getDkimOptions}. Absent on
	 * legacy keys (registered before ownership was recorded) and on env-seeded
	 * keys, which stay usable by any org until re-registered with an owner.
	 */
	organizationId?: string;
	/**
	 * Set on a key the MTA generated itself (registration, regeneration, manual
	 * rotation): its public half is in no DNS record yet. A send that requires a
	 * signature is held until the MTA has seen the record published once; the
	 * field is then removed. Absent on operator-supplied and DNS-gated rotation
	 * keys, and on every key written before the field existed.
	 */
	awaitingDnsSince?: number;
	/**
	 * The domain's optional second key (Ed25519, RFC 8463), still sealed. Only
	 * `smtp/dkimEd25519.ts` opens it, and nothing about it can hold a send.
	 */
	ed25519?: {
		selector: string;
		sealedPrivateKey: string;
		/** Same meaning as {@link awaitingDnsSince}, for the Ed25519 record. */
		awaitingDnsSince?: number;
	};
}

// ============ Bounce Types ============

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

// ============ Metrics Types ============

export type MetricOutcome = 'delivered' | 'bounced' | 'deferred' | 'rejected' | 'error';

/*
 * DestinationProviderKey is NOT exported from this module — deliberately.
 *
 * Spelling it out here as a second union means a provider added to the shared
 * taxonomy widens the ramp's cell axis on the Convex side while the MTA's own
 * consumers — cell keys, warming dimensions, ISP metrics, profile shaping — keep
 * the old five and never fail to compile. A re-export would have fixed the
 * divergence but left ONE taxonomy behind TWO doors, with no rule for which to
 * use: the next person widening the taxonomy greps
 * `@owlat/shared/deliverabilityRouting` for its consumers and silently misses
 * every file that typed itself through `types.js`. So every MTA consumer now
 * imports the type from the one module that declares it, and this file only
 * consumes it (`MtaRoutingSignal.destinationProvider`) like any other.
 */
