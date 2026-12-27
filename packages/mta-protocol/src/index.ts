/**
 * `@owlat/mta-protocol` — the Convex <-> MTA wire contract.
 *
 * Five conversations, each declared exactly once here and imported by BOTH
 * ends: the send intake (`send.ts`), the last-mile routing decision
 * (`routingDecision.ts`), the IP-reputation snapshot (`ipReputation.ts`), the
 * webhook events the MTA reports outcomes with (`webhookEvent.ts`), the
 * blocklist-access setting (`dnsblAccess.ts`, subpath only) and the pre-send
 * content-screening preview (`contentScreening.ts`, subpath only). Every MTA -> API
 * request carries the signature header pair from `signature.ts`, signed by the
 * MTA with `signer.ts` (both subpath only; the signer is Node-only).
 *
 * Types, pure validators and the request signer only — no I/O, no third-party
 * dependencies, and no app imports in either direction. This package does NOT merge the two routing
 * brains (Convex governance vs. the MTA's breakers/pools/leases); it makes
 * their conversation impossible to drift.
 *
 * ON THE ONE DEPENDENCY — the aim is a zero-dependency leaf,
 * and this is a leaf — nothing in `packages/` imports it, only the two apps do
 * — but it does depend on `@owlat/shared`. That is deliberate: the wire is
 * STATED IN TERMS OF the shared vocabularies (`DeliveryDomain`,
 * `GovernedRoutingContext`, the destination-provider taxonomy (declared exactly
 * once), the IP readiness verdicts), and a package that re-declared
 * any of them to buy literal zero-dependency status would trade one duplication
 * for a worse one.
 *
 * The dependency runs one way and one way only: nothing in `packages/` may
 * import this package. That is not left to good intentions — the
 * `@owlat/shared` direction is a cycle `bun install`, knip and `tsc` all accept
 * in silence, and any other `packages/` importer would not even cycle — so
 * `scripts/check-cross-package-imports.sh` asserts it over every workspace
 * manifest and source file on every `bun run lint`.
 *
 * Runtime imports here are taken from `@owlat/shared`'s SUBPATHS, never its
 * barrel: the barrel re-exports modules that pull `tldts` (~1MB of public-suffix
 * data), and the Convex bundle would carry it for the sake of one guard.
 */

export type {
	MtaRoutingReentry,
	MtaSendAccepted,
	MtaSendAttachment,
	MtaSendContentAccepted,
	MtaSendContentRequest,
	MtaSendErrorCode,
	MtaSendRefused,
	MtaSendRequest,
	MtaSendRequestDraft,
	MtaSendResponse,
} from './send';
export {
	ATTACHMENTS_UNSUPPORTED_ERROR,
	MAX_SEND_CONTENT_BYTES,
	MTA_SEND_ERROR_CODES,
	isMtaSendErrorCode,
} from './send';

export type {
	MtaDeferOrigin,
	MtaDeferReason,
	MtaOptInRelayReason,
	MtaRelayDecisionReason,
	MtaRoutingDecision,
	MtaRoutingDecisionRequest,
	MtaRoutingDecisionRequestKey,
	MtaRoutingDecisionResponse,
	MtaRoutingLeaseGrant,
} from './routingDecision';
export {
	MTA_ACCEPTED_RELAY_REASONS_HEADER,
	MTA_DEFER_REASON_ORIGIN,
	MTA_OPT_IN_RELAY_REASONS,
	MTA_RELAY_ALLOWED_REASON,
	MTA_RELAY_DECISION_REASONS,
	MTA_ROUTING_DECISION_REQUEST_KEYS,
	MTA_ROUTING_DECISION_REQUEST_OPTIONAL_KEYS,
	acceptedRelayReasonsHeader,
	isMtaRelayDecisionReason,
	mtaDeferReasonOrigin,
	readAcceptedRelayReasons,
} from './routingDecision';

export type {
	GooglePostmasterComplianceEvent,
	GooglePostmasterDomainAuthorizationEvent,
	GooglePostmasterStatsEvent,
	GooglePostmasterWebhookEvent,
	MtaWebhookEventDraft,
	MtaWebhookEventFields,
	MtaWebhookEventType,
	MtaWebhookPayloads,
	PostmasterComplianceCheck,
	PostmasterDeliveryError,
	ValidatedMtaWebhookEvent,
} from './webhookEvent';
export {
	MTA_WEBHOOK_EVENT_TYPES,
	MTA_WEBHOOK_MESSAGE_MAX_LENGTH,
	POSTMASTER_MAX_COMPLIANCE_CHECKS,
	POSTMASTER_MAX_DELIVERY_ERROR_CATEGORIES,
	POSTMASTER_TOKEN,
	isMtaWebhookEvent,
} from './webhookEvent';

export type { MtaIpReputationPayload } from './ipReputation';
export { normalizeIpReputationPayload } from './ipReputation';
