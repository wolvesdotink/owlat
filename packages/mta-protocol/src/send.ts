/**
 * The Convex -> MTA send-intake wire.
 *
 * One body shape serves all three intake routes — `/send` (governed tenant
 * mail), `/send/postbox` (personal mailbox) and `/send/system` (auth mail).
 * They differ in WHICH fields they require and refuse, not in the shape, and
 * the handler's `mode` parameter is what enforces that; so this is one
 * declaration with the per-mode rules stated on the fields.
 *
 * Both sides of the wire are bound to it: the MTA's handler
 * (`apps/mta/src/routes/send.ts`) and the four producers in Convex — the
 * dispatch adapter (`lib/sendProviders/mta/index.ts`), the Postbox send
 * (`mail/outbound.ts`), the mailbox forward (`mail/forwardDelivery.ts`) and the
 * vacation auto-reply (`mail/deliveryHooks.ts`). Without it their only contract
 * would be that all five were edited by the same hand, and the two fields only
 * the Postbox producers set (`sealedMimeBase64`, `allowedFromAddresses`) would have
 * no typed producer at all.
 */

import {
	ROUTING_LEASE_UNREADABLE_CODE,
	type DeliveryDomain,
	type GovernedIpPool,
	type GovernedMessageType,
} from '@owlat/shared/routingDispatch';

/**
 * The callback material a bounded routing attempt carries, whose canonical
 * digest is authenticated by `routingReentryToken`.
 *
 * Carried, never re-derived: `retryState` must stay byte-identical to the
 * snapshot Convex issued or the callback digest stops matching. That is also
 * why it travels back out unchanged on the `routing.reentry` webhook event.
 */
export interface MtaRoutingReentry {
	envelopeInput: unknown;
	retryState: {
		attempt: number;
		startedAt: number;
		idempotencyKey: string;
		workAttemptId?: string;
		acceptanceReconciliation?: boolean;
	};
}

/** One file on a `/send` or `/send/system` message, its bytes in base64. */
export interface MtaSendAttachment {
	filename: string;
	/** Full MIME type, parameters included (`text/calendar; method=REQUEST`). */
	contentType: string;
	contentBase64: string;
}

/** The POST body of `/send`, `/send/postbox` and `/send/system`. */
export interface MtaSendRequest {
	messageId: string;
	workAttemptId?: string;
	routingReentryToken?: string;
	routingReentry?: MtaRoutingReentry;
	to: string;
	from: string;
	subject: string;
	html: string;
	text?: string;
	/** Postbox-only complete PGP/MIME bytes, base64-encoded. */
	sealedMimeBase64?: string;
	/**
	 * Postbox-only: the id {@link MtaSendContentAccepted} answered for the
	 * finished message. The MTA signs and sends those bytes; `subject`, `html` and
	 * `text` are then read by content screening only, so they must be the
	 * message's own.
	 */
	contentId?: string;
	/**
	 * The files of a `/send` message, or the few small ones of a `/send/system`
	 * message (a booking's `.ics` invite). `/send/postbox` refuses them: its files
	 * are part of the finished message. An MTA from before `/send` took files
	 * answers {@link ATTACHMENTS_UNSUPPORTED_ERROR}.
	 */
	attachments?: MtaSendAttachment[];
	replyTo?: string;
	headers?: Record<string, string>;
	ipPool: GovernedIpPool;
	organizationId: string;
	messageType?: GovernedMessageType;
	deliveryDomain?: DeliveryDomain;
	/**
	 * Unvalidated JSON — the MTA reads it through `readEngagementScore`, never
	 * raw. Typed `unknown` ON THE WIRE on purpose: a producer that sends garbage
	 * must be rejected by the reader, not trusted by the type.
	 */
	engagementScore?: unknown;
	dkimDomain: string;
	/**
	 * Set by Convex when `dkimDomain` is a sending domain registered with the
	 * MTA. The MTA then never sends the message unsigned: with no usable key it
	 * defers it (internal hold, not a bounce) until a key signs it or the message
	 * ages out. Absent ⇒ sign when a key resolves, otherwise send unsigned. Every
	 * intake accepts it; only the governed producer sets it.
	 */
	requireDkimSignature?: boolean;
	/**
	 * Postbox-only: the allowed-from set for the originating mailbox.
	 * Convex computes this at dispatch time (`resolveAllowedFromAddresses`)
	 * and passes it in so the MTA can refuse forged-From requests without
	 * a Convex round-trip. Lowercase canonical addresses.
	 *
	 * Shared-inbox send-as (a teammate replying under their own personal
	 * identity) is covered automatically: Convex keys this set on the SENDING
	 * mailbox, so the sanctioned cross-mailbox identity is already present here
	 * and every other address stays blocked. No MTA-side special-casing needed.
	 */
	allowedFromAddresses?: string[];
	/**
	 * Governed only. Set by a Convex that processes `unsubscribed` feedback
	 * events, on a marketing message whose `List-Unsubscribe` carries a
	 * one-click target. The MTA then adds a signed `mailto:` target on its own
	 * return-path host in front of the HTTPS one. An MTA without the feature
	 * ignores the field, so the header stays HTTPS-only.
	 */
	listUnsubscribeMailto?: boolean;
	/**
	 * Epoch ms. The MTA gives up on the message then, sooner than its own age
	 * limit would, because what it says no longer holds (a link that expires). An
	 * MTA without the feature ignores the field and keeps to its age limit.
	 */
	deliverBy?: number;
	/** Opaque lease token returned by POST /send/decision. */
	routingLease?: string;
	allowWarmupOverflow?: boolean;
}

/**
 * The prose an MTA without file support on `/send` refuses such a post with. It
 * sends no code, so this is how a backend that was deployed first tells "not
 * yet" from a refused message.
 */
export const ATTACHMENTS_UNSUPPORTED_ERROR = 'attachments are only accepted on /send/system';

/** The largest finished message the MTA stores and sends, in bytes. */
export const MAX_SEND_CONTENT_BYTES = 25 * 1024 * 1024;

/**
 * The POST body of `/send/content`: one finished RFC 822 message for every
 * recipient of a Postbox send, uploaded once and named by its id in the
 * `/send/postbox` posts that follow.
 *
 * An MTA without the route answers 404, which is how a backend that was
 * deployed first learns that it must not post a `contentId` yet: that MTA would
 * ignore the field and send a message without its files.
 */
export interface MtaSendContentRequest {
	/** The `messageId` of every `/send/postbox` post that will name this content. */
	messageIds: string[];
	mimeBase64: string;
}

export interface MtaSendContentAccepted {
	success: true;
	contentId: string;
}

/**
 * The body as a PRODUCER holds it, before the intake has judged it.
 *
 * Exactly one field differs. `organizationId` is required ON THE WIRE — the
 * intake refuses a request without it and scopes the presented credential by it
 * — but Convex's dispatch adapter carries it in per-send extras, which are
 * optional on the module contract. Minting a placeholder to satisfy the type
 * would put a byte on the wire the MTA has never seen; admitting the gap here
 * leaves the intake's own check the thing that decides, which is where that
 * decision has always lived.
 */
export type MtaSendRequestDraft = Omit<MtaSendRequest, 'organizationId'> & {
	organizationId?: string;
};

/**
 * Every machine-readable code the intake attaches to a refusal.
 *
 * The MTA answers these beside a human-readable `error`; Convex's adapter reads
 * `INTAKE_PENDING` off the 409 body to decide the attempt's acceptance is
 * UNKNOWN rather than failed, and classifies the routing codes as a deferral
 * that must resolve a fresh decision.
 *
 * "Every" is meant literally, and was not: `ROUTING_LEASE_UNREADABLE` has been
 * on the wire since the lease revalidation gained it (`apps/mta/src/routes/
 * sendRoutingLease.ts`), but the union that claimed to list the codes did not
 * carry it — so the one refusal it names was the one refusal the handler could
 * not answer through the typed `refuse()` helper, and wrote raw instead. It is
 * IMPORTED from `@owlat/shared/routingDispatch` rather than re-typed, because
 * the string is already shared for the reason that matters most here: Convex
 * compares the 409 body's code against it by value, not through this list, so a
 * second spelling of it would not throw anywhere — the deferral would just quietly land in the `governed`
 * bucket that halts a cell at 25%.
 */
export const MTA_SEND_ERROR_CODES = [
	'ROUTING_LEASE_REQUIRED',
	ROUTING_LEASE_UNREADABLE_CODE,
	'ROUTING_DECISION_EXPIRED',
	'ROUTING_DECISION_CHANGED',
	'GLOBAL_SAFETY_DEFER',
	'INTAKE_PENDING',
	'CONTENT_STORE_FULL',
] as const;

export type MtaSendErrorCode = (typeof MTA_SEND_ERROR_CODES)[number];

const SEND_ERROR_CODES = new Set<string>(MTA_SEND_ERROR_CODES);

/**
 * Recognise one answered refusal code. A `Set`, so no inherited key matches.
 *
 * Like `isMtaRelayDecisionReason` in `./routingDecision`, this exists so the
 * READER's list and the accept-list are the same list: the adapter narrows a
 * refusal body
 * through this before comparing against `INTAKE_PENDING`, so a code dropped
 * from {@link MTA_SEND_ERROR_CODES} stops compiling at the comparison instead
 * of quietly never matching again.
 */
export function isMtaSendErrorCode(code: unknown): code is MtaSendErrorCode {
	return typeof code === 'string' && SEND_ERROR_CODES.has(code);
}

/**
 * The accepted answer. `id` is the caller's own `messageId` echoed back — the
 * stable provider/VERP correlation id — never the queue identity, which is
 * attempt-scoped and returned separately as `workAttemptId`. `deduplicated`
 * marks an attempt whose durable intake receipt was already accepted.
 */
export interface MtaSendAccepted {
	success: true;
	id: string;
	workAttemptId?: string;
	deduplicated?: boolean;
}

/** The refused answer, on every non-2xx status the intake returns. */
export interface MtaSendRefused {
	error: string;
	code?: MtaSendErrorCode;
	retryAfterMs?: number;
}

export type MtaSendResponse = MtaSendAccepted | MtaSendRefused;
