import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import { webhookPayloadValidator } from '../lib/convexValidators';
import {
	bounceCauseValidator,
	bounceTypeValidator,
	unresolvedFeedbackSuppressionValidator,
} from '../lib/literalValidators';
import { webhookEventValidator, subscribableWebhookEventValidator } from '../webhooks/events';

/**
 * Webhook tables — outbound notifications + delivery log + raw inbound payloads.
 *
 * Spread into `defineSchema()` from schema.ts via `...webhookTables`.
 *
 * Event literals come from `../webhooks/events`. Adding a new event is a
 * one-place change in that catalog — the schema validators, the
 * lib/validators re-export, and the endpoints.ts mutation args all derive
 * from it.
 */
export const webhookTables = {
	// Webhooks - notify external systems about events
	webhooks: defineTable({
		name: v.string(), // User-friendly name for the webhook
		url: v.string(), // The URL to send webhook notifications to
		// Events to subscribe to — subscribable subset (excludes `test`).
		events: v.array(subscribableWebhookEventValidator),
		// Secret for HMAC signature verification
		secret: v.string(),
		// Whether the webhook is active
		isActive: v.boolean(),
		// Marks rows inserted by /seed/demo so they can be wiped on reset.
		seedTag: v.optional(v.string()),
		// Timestamps
		createdAt: v.number(),
		updatedAt: v.number(),
	}).index('by_active', ['isActive']),

	// Webhook Delivery Logs - tracks webhook delivery attempts for debugging
	webhookDeliveryLogs: defineTable({
		webhookId: v.id('webhooks'),
		// Event — includes `test` for dashboard test fires.
		event: webhookEventValidator,
		// Payload that was sent — typed shape; see docs/webhook-payloads.md for per-event variants.
		payload: webhookPayloadValidator,
		// Webhook contract version for this payload; bumping is a breaking change for receivers.
		payloadVersion: v.optional(v.number()),
		// Delivery attempt information
		attemptNumber: v.number(), // 1, 2, or 3
		maxAttempts: v.number(), // Total attempts allowed (typically 3)
		// Delivery status
		status: v.union(
			v.literal('pending'),
			v.literal('success'),
			v.literal('failed'),
			v.literal('retrying')
		),
		// HTTP response details
		httpStatusCode: v.optional(v.number()),
		responseBody: v.optional(v.string()), // Truncated if too long
		// Error information
		errorMessage: v.optional(v.string()),
		// Timing
		scheduledAt: v.number(), // When delivery was scheduled
		attemptedAt: v.optional(v.number()), // When delivery was attempted
		nextRetryAt: v.optional(v.number()), // When next retry is scheduled
		completedAt: v.optional(v.number()), // When delivery completed (success or final failure)
		// Duration of the request in milliseconds
		durationMs: v.optional(v.number()),
		// Attempt identity. Every scheduled attempt (first try, retry, or a
		// reconciler recovery) bumps the sequence, and an invocation whose
		// sequence no longer matches the row is a stale duplicate and does
		// nothing. Absent on rows written before attempts were tracked.
		attemptSeq: v.optional(v.number()),
		// The scheduler job carrying the current attempt, written in the same
		// mutation that persisted the row state, so the reconciler can tell a
		// queued/running attempt from one that was lost.
		scheduledFunctionId: v.optional(v.id('_scheduled_functions')),
		// When the current attempt was claimed by its invocation. A second
		// invocation of the same attempt sees this and backs off.
		attemptClaimedAt: v.optional(v.number()),
		// Past this instant a non-terminal row whose attempt is no longer queued
		// or running is overdue and gets re-scheduled. Cleared on completion.
		recoverAfter: v.optional(v.number()),
		// How many times the reconciler re-issued a lost attempt; bounded so an
		// attempt that crashes every time ends as `failed` instead of looping.
		recoveryCount: v.optional(v.number()),
	})
		.index('by_webhook', ['webhookId'])
		// Delivery-stats reads one webhook's logs over a recent window; the
		// compound index range-scans that window instead of collecting every
		// log the webhook ever produced and filtering in memory.
		.index('by_webhook_and_scheduled_at', ['webhookId', 'scheduledAt'])
		.index('by_status', ['status'])
		// Retention cleanup range-scans one status for rows older than a cutoff;
		// the compound index seeks straight to the old tail instead of scanning
		// every row of that status.
		.index('by_status_and_completed_at', ['status', 'completedAt'])
		// The delivery reconciler range-scans overdue pending/retrying rows.
		.index('by_status_and_recover_after', ['status', 'recoverAfter']),

	// One per deleted webhook whose delivery logs did not fit in the deleting
	// transaction. Deleted after the last of them (`webhooks/deletion.ts`).
	webhookDeletionJobs: defineTable({
		// The id of a webhook that no longer exists.
		webhookId: v.id('webhooks'),
		createdAt: v.number(),
		updatedAt: v.number(),
	}).index('by_updated_at', ['updatedAt']),

	// Webhook Payloads - raw webhook payloads for audit and dispute resolution
	webhookPayloads: defineTable({
		// Wire identifier of the route that accepted the request: an
		// `InboundAdapter['source']` for built-in provider/channel adapters, or the
		// namespaced `SendTransportKind` for a bundled-plugin feedback route. This is
		// WIDER than the send path because channel vendor names live here too.
		// Built-in/channel adapters retain by default and may opt out through
		// `shouldStoreRawPayload`; plugin transports do the inverse and must opt in
		// through their manifest's `storeRawPayload`. Deliberately NOT re-listed here
		//: a fixed literal set silently drops new plugin transports
		// and channels.
		source: v.string(),
		// A JSON string in one of THREE shapes, each discriminable on read:
		//   1. the provider's webhook body verbatim — the default, and the only
		//      shape whose top level is the provider's own;
		//   2. `{truncated: true, originalChars, head}` — a body past the
		//      retention cap in `webhooks/payloads.ts`. Convex caps a document at
		//      1 MiB while the routes accept bodies several times that, and the
		//      oversized insert threw into callers that never fail a webhook over
		//      its audit trail, so the trail vanished for the biggest deliveries;
		//   3. `{version, event, bodyChars, bodySha256, …}` — the bounded delivery
		//      SUMMARY written by the two raw-carrying mail routes,
		//      `mail/webhookHttp.ts` (`source: 'mta-mailbox'`) and
		//      `inbox/inboundWebhookHttp.ts` (`source: 'mta-inbound'`), whose body
		//      IS the message it describes, so retaining it verbatim kept a second
		//      copy of every email for 90 days. A digest answers "did these bytes
		//      arrive" better than a copy does anyway.
		rawPayload: v.string(),
		receivedAt: v.number(),
	})
		.index('by_received_at', ['receivedAt'])
		// Newest payload for one provider — powers the Delivery page's live
		// "last SES event received" line without scanning every source's rows.
		.index('by_source_and_received_at', ['source', 'receivedAt']),

	// Replay defense for the bundled-plugin feedback route
	// (`/webhooks/plugin/<pluginId>`). One row per
	// ACCEPTED delivery, named by a digest of the caller's signature — an HMAC
	// over the signed timestamp and the exact body under a secret only the sender
	// holds, so two requests share a digest exactly when they are the same signed
	// bytes and nobody without the secret can mint a new one.
	//
	// The signature contract's timestamp tolerance is what makes this table small:
	// a captured request stops verifying once it falls outside the tolerance, so a
	// claim only has to outlive that window (`expiresAt`). The exception is a
	// Svix receipt, which names the message rather than the attempt and
	// is kept for the sender's retry window (about two days, `receiptExpiresAt`);
	// even those are bounded by delivery volume. The claim mutation ages
	// expired rows out in bounded batches on its own hot path; because that only
	// runs while deliveries arrive, a daily cron
	// (`webhooks/cleanup.cleanupPluginWebhookDeliveries`) empties what an idle or
	// disabled route leaves behind. A claim is released again when the delivery
	// does not complete, so a provider's redelivery after our failure is accepted
	// rather than mistaken for an attack.
	pluginWebhookDeliveries: defineTable({
		pluginId: v.string(),
		// Namespaced `plugin.<pluginId>.<localId>` transport kind, for attribution.
		transportKind: v.string(),
		// SHA-256 hex naming one delivery, domain-separated by plugin and transport
		// kind (`plugins/inboundSignature.ts`, `deliveryDigestOf`). The
		// parameterized-HMAC arm hashes the verified signature, never storing it,
		// since it is a live MAC under a shared secret. The Svix arm (`v3:message`)
		// hashes the message id and a hash of the body instead, so a re-spelled
		// signature header, a rotated key or a re-signed retry
		// keeps one name. That digest covers no secret and can be predicted, which
		// is harmless: it is only claimed after its delivery verified. Rows written
		// under an earlier Svix version no longer match; that matters for at most
		// twice the tolerance plus a second (about 30 minutes) after the deploy —
		// see the rollout note there.
		deliveryDigest: v.string(),
		claimedAt: v.number(),
		// When the row stops guarding anything and may be swept: the request's
		// window, or for a claim with `receiptExpiresAt` an in-flight lease and,
		// once completed, the receipt's end.
		expiresAt: v.number(),
		// Only on a claim whose digest outlives the request (Svix): how long
		// the receipt must answer for the message once the batch is applied.
		// `complete` moves `expiresAt` to it.
		receiptExpiresAt: v.optional(v.number()),
		// WHETHER THE CLAIMED DELIVERY WAS EVER APPLIED. The claim is taken BEFORE
		// dispatch, so "a row exists" alone cannot tell a batch that has landed from
		// one still in flight — and the two must be answered differently. A second
		// copy of a COMPLETED batch is a lost acknowledgement (200, `duplicate`); a
		// second copy of an IN-FLIGHT one has to be answered retryably, because the
		// first copy may still fail and release its claim, and a provider that has
		// already been told 2xx never redelivers. Optional so rows written before
		// this column existed still deserialize; a missing value reads as
		// `in_flight`, the answer that can only cost a redelivery, never a batch.
		status: v.optional(v.union(v.literal('in_flight'), v.literal('completed'))),
		completedAt: v.optional(v.number()),
	})
		.index('by_delivery_digest', ['deliveryDigest'])
		.index('by_expires_at', ['expiresAt']),

	// Replay claims for single provider EVENTS whose provider gives them no id
	// and signs no timestamp (Mandrill). One row per applied
	// address-keyed or complaint event, keyed by the adapter's `replayKey`
	// (`mandrill:<event>:<msg._id>:<ts ms>`): no address, no payload. Same claim
	// protocol as `pluginWebhookDeliveries` above (in flight, then completed, and
	// released on failure); see `webhooks/inboundEventClaims.ts`.
	//
	// Bounded by construction: an adapter stamps a key only on an event younger
	// than `INBOUND_REPLAY_WINDOW_MS`, so a row expires that window plus one
	// in-flight lease after its event (`expiresAt`) and is swept by the claim hot
	// path and an hourly cron, never while a live run still holds it.
	inboundEventClaims: defineTable({
		replayKey: v.string(),
		// Random per claim; `complete` and `release` require it, so a worker whose
		// claim was taken over cannot touch its successor's.
		token: v.string(),
		eventAt: v.number(),
		claimedAt: v.number(),
		expiresAt: v.number(),
		status: v.union(v.literal('in_flight'), v.literal('completed')),
		completedAt: v.optional(v.number()),
	})
		.index('by_replay_key', ['replayKey'])
		.index('by_expires_at', ['expiresAt']),

	// Durable "this plugin feedback channel is alive" marker, one row per bundled
	// transport kind, stamped when a batch finishes dispatching.
	//
	// WHY IT IS NOT `pluginWebhookDeliveries`: those rows are replay claims and
	// expire inside the signature contract's tolerance window (at most fifteen
	// minutes, or about two days for a Svix receipt), swept by the claim hot path
	// and the cleanup cron. Feedback health is graded over SEVEN DAYS
	// (`PROVIDER_FEEDBACK_STALE_AFTER_MS`), so a claim row can never be the signal.
	//
	// WHY IT IS NOT `webhookPayloads`: that table is raw retention, which a plugin
	// adapter must opt into (`storeRawPayload`, default off). Reading health from
	// it left a working non-retaining channel reporting `awaiting_event` forever.
	// This row holds a timestamp and an attribution — never payload content.
	pluginWebhookFeedbackActivity: defineTable({
		pluginId: v.string(),
		// Namespaced `plugin.<pluginId>.<localId>` transport kind — the same value
		// the send catalog grades an arm under, so the status query can look a
		// transport up by the kind it already holds.
		transportKind: v.string(),
		lastEventAt: v.number(),
	}).index('by_transport_kind', ['transportKind']),

	// Transactional idempotency receipts for MTA campaign complaint alerts.
	// The producer can retry after a lost HTTP response for up to its durable
	// marker horizon; retaining the immutable alert projection lets the API
	// distinguish a truthful replay from an event-id collision without writing
	// a second abuse-status audit row.
	mtaCampaignAlertReceipts: defineTable({
		eventId: v.string(),
		campaignId: v.string(),
		message: v.string(),
		complaintRate: v.number(),
		eventTimestamp: v.number(),
		processedAt: v.number(),
		expiresAt: v.number(),
		transitionApplied: v.union(
			v.literal('transitioned'),
			v.literal('recorded'),
			// The alert was audited and receipted, but severity rules refused the
			// status change (the instance is already suspended or banned).
			v.literal('skipped')
		),
	})
		.index('by_event_id', ['eventId'])
		.index('by_expires_at', ['expiresAt']),

	// Bounces and complaints whose provider message id matched no Send.
	// The dispatcher used to log these and drop them; a row here lets an
	// operator count them and replay them once the id resolves (a late
	// completion, a repair that writes the id back). `webhooks/unresolvedFeedback.ts`
	// owns the table: one row per (message id, kind), replayed by a cron with a
	// short backoff and deleted 90 days after it was first seen.
	//
	// A complaint with NO message id (RFC 5965 redaction) that carried no proof
	// this deployment sent the mail is kept here too, with no
	// `providerMessageId`. There is nothing to replay it by, so it is stored
	// already closed (`resolution: 'no_message_id'`) and only counted.
	//
	// NO PLAINTEXT ADDRESSES. The recipient's address is not stored (an
	// out-of-scope row keeps a hash of it keyed by the message id, see
	// `sendingScope`; a guessed address can be confirmed against it), and neither is the
	// remote server's free-text diagnostic (it often quotes the address). A
	// replay resolves by message id and the Send carries its own recipient; an
	// attributed complaint blocks its address at receive time, from the event in
	// memory. So the contact erasure has nothing to find here.
	unresolvedFeedback: defineTable({
		kind: v.union(v.literal('bounce'), v.literal('complaint')),
		// Absent only on a complaint that arrived without one.
		providerMessageId: v.optional(v.string()),
		// The adapter's `providerType`; `mta` replays through the MTA resolver.
		providerType: v.optional(v.string()),
		bounceType: v.optional(bounceTypeValidator),
		// `sender` when the bounce refused our sending identity, so its replay
		// must not blocklist the address. Absent means the recipient's bounce.
		bounceCause: v.optional(bounceCauseValidator),
		// The SMTP status code read out of the diagnostic (`5.1.1`, or `550`),
		// never the diagnostic text itself.
		bounceStatusCode: v.optional(v.string()),
		// The feedback-provenance tag the event carried, if any. A string, not
		// the shared literal union, so a newer MTA's value is still stored.
		deliveryDomain: v.optional(v.string()),
		// When the provider says the event happened; replayed as the transition time.
		at: v.number(),
		// What happened to the address the event named when it arrived, and why.
		suppression: unresolvedFeedbackSuppressionValidator,
		// Provider redeliveries of the same event bump these instead of adding rows.
		occurrences: v.number(),
		firstSeenAt: v.number(),
		lastSeenAt: v.number(),
		status: v.union(v.literal('open'), v.literal('resolved')),
		// `replayed`: the Send lifecycle applied the event. `refused`: the id
		// resolves now, but the lifecycle refused the edge (a terminal Send), or
		// the Send is not the match an out-of-scope row waits for.
		// `no_message_id`: the event carried no id, so no replay can match it.
		resolution: v.optional(
			v.union(v.literal('replayed'), v.literal('refused'), v.literal('no_message_id'))
		),
		resolvedAt: v.optional(v.number()),
		// Automatic replays spent; an operator replay does not count.
		replayAttempts: v.number(),
		// Absent once the automatic replays are spent or the row resolved.
		nextReplayAt: v.optional(v.number()),
		// Present when the event came from outside this deployment's sending
		// scope: a replay applies it only to a Send through the same
		// provider kind whose recipient hashes to `recipientHash`, an HMAC of the
		// normalized address keyed by the message id. Avoids a plaintext address,
		// but a guessed one can be confirmed against it. Compared, never read back.
		sendingScope: v.optional(v.object({ recipientHash: v.optional(v.string()) })),
	})
		.index('by_message_id_and_kind', ['providerMessageId', 'kind'])
		.index('by_status_and_next_replay', ['status', 'nextReplayAt'])
		.index('by_status_and_first_seen', ['status', 'firstSeenAt'])
		.index('by_first_seen', ['firstSeenAt']),
};
