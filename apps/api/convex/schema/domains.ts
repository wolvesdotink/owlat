import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import { dmarcPolicyValidator } from '../domains/dmarc';
import {
	dnsRecordsValidator,
	externalReceivingProviderValidator,
	receivingModeValidator,
	verificationResultsValidator,
	yahooCflStoredStateValidator,
} from '../lib/convexValidators';
import { trackingDomainCheckOutcomeValidator } from '../lib/literalValidators';

/**
 * Domain tables — sending domains + per-provider identities + tracking domains.
 * Per-domain reputation now lives in the unified `sendingReputation` table in
 * schema/delivery.ts.
 *
 * Spread into `defineSchema()` from schema.ts via `...domainTables`.
 *
 * Provider-specific identity data (DKIM selectors, tokens) lives
 * in per-provider sibling tables owned by the corresponding **Sending domain
 * provider adapter (module)**, not on the `domains` row itself.
 */
export const domainTables = {
	// Domains - custom sending domains for improved email deliverability
	domains: defineTable({
		domain: v.string(), // The domain name (e.g., "mail.example.com")
		// Verification status — written exclusively by the
		// **Sending domain lifecycle (module)** at `convex/domains/lifecycle.ts`.
		status: v.union(
			v.literal('registering'),
			v.literal('pending'),
			v.literal('verified'),
			v.literal('failed')
		),
		// DNS records the customer must publish (SPF, DKIM, DMARC, MAIL-FROM).
		dnsRecords: dnsRecordsValidator,
		// Per-domain VERP return-path host. Absent ⇒ the domain uses the
		// deployment-global `MTA_RETURN_PATH_DOMAIN` env for its bounce envelope /
		// MAIL FROM — the historic behavior — so existing rows need no backfill.
		// When set, the MTA stamps `bounce+…@<returnPathHost>` for this domain's
		// outbound mail and the generated `mailFrom` SPF record is published on
		// this host instead of the global one. Written only by the **Sending
		// domain lifecycle (module)** (`setReturnPathHost` / `create`) and reflected
		// to the MTA at (re-)registration via the provider adapter. A validated DNS
		// FQDN (packages/shared `normalizeReturnPathHost` — the shared strict
		// return-path validator, identical on the MTA side).
		returnPathHost: v.optional(v.string()),
		// Set when reflecting a changed `returnPathHost` to the MTA PERMANENTLY
		// fails (after the bounded `pushReturnPathHost` retry budget is exhausted).
		// Surfaces the Convex↔MTA divergence — Convex has committed the new host +
		// records but the MTA is still stamping the OLD bounce host, so the
		// published SPF record can never match — rather than letting it hide.
		// Cleared on a successful push or a fresh return-path edit. Written only by
		// the **Sending domain lifecycle (module)**.
		returnPathHostSyncError: v.optional(v.string()),
		// Who accepts INBOUND mail for this domain. Absent ⇒ `'owlat'` — every
		// pre-existing row keeps today's behaviour byte for byte (apex MX +
		// MTA-STS guidance, a TLS-RPT record, an SPF record with our include
		// only), so this ships with no backfill and no migration.
		// `'external'` is the send-only mode: the customer's mail stays on Google
		// Workspace / Microsoft 365, Owlat only SENDS for the domain, and the
		// generated records change accordingly (provider SPF include folded in,
		// no `_smtp._tls` — it solicits reports about inbound TLS, which for this
		// domain terminates at the other provider). Absence is a supported
		// configuration, never a "setup incomplete". Written only by the
		// **Sending domain lifecycle (module)** (`create` / `setReceivingMode`).
		receivingMode: v.optional(receivingModeValidator),
		// Which provider keeps the MX when `receivingMode === 'external'`. Decides
		// the SPF term folded into the apex record (`@owlat/shared/externalReceiving`
		// — one table, shared with the UI). Absent behaves exactly like `'other'`:
		// we have no include to add, so our record is published unchanged and the
		// operator is told to merge it with theirs by hand. Meaningless — and
		// cleared — while `receivingMode` is `'owlat'`.
		externalReceivingProvider: v.optional(externalReceivingProviderValidator),
		// DMARC enforcement policy reflected in the generated `_dmarc` record.
		// Absent (legacy rows) and `'none'` both mean monitor-only; the
		// customer raises it to `'quarantine'`/`'reject'` via the lifecycle's
		// `setDmarcPolicy`. Written only by the **Sending domain lifecycle
		// (module)** alongside `dnsRecords`.
		dmarcPolicy: v.optional(dmarcPolicyValidator),
		// Subdomain DMARC policy reflected in the `sp=` tag (RFC 7489 §6.3).
		// Absent ⇒ the record omits `sp=`, so subdomains inherit the apex `p=`
		// (DMARC's implicit default `sp=p`). Set to `'none'` to keep subdomains
		// in monitor-only while the apex enforces. Written only by the
		// lifecycle's `setDmarcPolicy` alongside `dmarcPolicy`/`dnsRecords`.
		dmarcSubdomainPolicy: v.optional(dmarcPolicyValidator),
		// Staged-rollout percentage reflected in the `pct=` tag (RFC 7489 §6.3),
		// an integer 0–100. Absent ⇒ the record omits `pct=` (full enforcement).
		// Written only by the lifecycle's `setDmarcPolicy`.
		dmarcPct: v.optional(v.number()),
		// Verification results with detailed status per record type
		verificationResults: v.optional(verificationResultsValidator),
		// Provider type that registered this domain: a `SendingDomainProviderKind`
		// (`domains/providers/types.ts`) — the CLOSED primary union, one adapter per
		// kind, and no longer the fixed pair this comment used to name.
		// Stored as an open string for forward-compat
		// only: the union itself stays closed to core kinds on purpose
		// (`isSendingDomainProviderKind`), so a bundled plugin transport proves a
		// domain through `sendingDomainRelayIdentities.providerKind`, never here.
		// The lifecycle dispatches per-provider work through
		// `providers/index.ts:providerFor(kind)` keyed by this field.
		providerType: v.optional(v.string()),
		// Last registration failure message (provider-agnostic). Cleared when
		// the next `registering → pending` succeeds. Replaces the old
		// fields `registrationError` and `sesRegistrationError`.
		lastRegistrationError: v.optional(v.string()),
		// Last conclusive verification timestamp (patched on every
		// `recordVerification` call that reached a verdict, including same-state
		// self-loops; a check the resolver could not answer leaves it).
		lastVerifiedAt: v.optional(v.number()),
		// When the domain was *first* successfully verified. Preserved through
		// later DNS instability — never re-set on subsequent `→ verified`
		// edges.
		verifiedAt: v.optional(v.number()),
		// When a verified domain first failed a check on authoritative DNS
		// evidence. The domain stays `verified` (and keeps sending) until a
		// confirming check at least an hour later fails too; a passing check or
		// any status change clears it. Absent on every other row, so no backfill.
		// Written only by the **Sending domain lifecycle (module)**.
		regressionSuspectedAt: v.optional(v.number()),
		// Relay providers without an identity API at which an admin says this domain
		// is set up. The word of a person, not a proof: it only lets the fallback
		// carry the domain's mail. Written only by `domains/relayConfirmation.ts`.
		confirmedRelayKinds: v.optional(v.array(v.string())),
		// Marks rows inserted by /seed/demo or by dev shortcuts (e.g. force-verify)
		// so they can be wiped on reset. Values: 'demo' | 'dev-forced'.
		seedTag: v.optional(v.string()),
		// Timestamps
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index('by_domain', ['domain'])
		.index('by_status', ['status'])
		.index('by_provider_type', ['providerType']),

	// MTA sending domain identity — 1:0..1 with `domains` (one row per
	// MTA-provider-registered domain). Owned by the **Sending domain provider
	// adapter (module)** at `convex/domains/providers/mta/`. The adapter's
	// `writeIdentity` / `clearIdentity` are the only writers.
	sendingDomainMtaIdentities: defineTable({
		domainId: v.id('domains'),
		dkimSelector: v.string(), // e.g., "s1711234567"
		seedTag: v.optional(v.string()),
		createdAt: v.number(),
		updatedAt: v.number(),
	}).index('by_domain', ['domainId']),

	// SES sending domain identity — 1:0..1 with `domains`. Owned by the
	// **Sending domain provider adapter (module)** at
	// `convex/domains/providers/ses/`.
	sendingDomainSesIdentities: defineTable({
		domainId: v.id('domains'),
		dkimTokens: v.array(v.string()), // 3 DKIM tokens from SES
		verificationToken: v.string(),
		// Relay-specific proof is intentionally separate from the primary
		// domain's DNS/status so an MTA identity and SES identity can coexist.
		dnsRecords: v.optional(dnsRecordsValidator),
		verificationResults: v.optional(verificationResultsValidator),
		// Explicit relay-SPF proof contract. When the owned MTA intentionally
		// emits no apex SPF row, SES uses its verified custom MAIL FROM and the
		// operator's manual primary policy remains outside relay authorization.
		spfProofState: v.optional(
			v.union(v.literal('dns_required'), v.literal('not_applicable_manual_primary'))
		),
		isProviderVerified: v.optional(v.boolean()),
		verifiedAt: v.optional(v.number()),
		createdAt: v.number(),
		updatedAt: v.number(),
	}).index('by_domain', ['domainId']),

	// Yahoo Complaint Feedback Loop (CFL) enrollment — 1:0..1 with `domains`.
	// Yahoo's CFL is DKIM-DOMAIN based (no API, no credential), so the whole
	// integration is a guided operator flow plus this recorded state. The state
	// machine itself is pure and lives in `@owlat/shared/yahooCfl`; this table
	// only persists its record. Written by `domains/yahooCfl.ts`.
	//
	// Absence is a SUPPORTED CONFIGURATION. A domain with no row here is
	// simply `not_started` — the yahoo cell's complaint gate substitutes the
	// CFBL feed or the unsubscribe-rate proxy and carries a confidence
	// caveat. It is never an error and never blocks a send or a promotion.
	yahooCflEnrollments: defineTable({
		// Scoped to the caller's active organization so a report or an operator
		// action can never cross tenants, even though this deployment hosts a
		// single organization today.
		organizationId: v.string(),
		domainId: v.id('domains'),
		// Only the three PERSISTED states. `lapsed` is DERIVED on read from
		// `lastReportAt` + the clock, so no cron
		// and no write are needed to keep it current and it can never go stale.
		state: yahooCflStoredStateValidator,
		// The DKIM domain as submitted to Yahoo (snapshot of the domain name).
		dkimDomain: v.optional(v.string()),
		submittedAt: v.optional(v.number()),
		enrolledAt: v.optional(v.number()),
		// Last Yahoo ARF report observed for this domain — the liveness proof the
		// derived `lapsed` verdict reads. Never rewound by an out-of-order replay.
		lastReportAt: v.optional(v.number()),
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		// Every read is org-scoped: scoping the LOOKUP is what makes a foreign
		// tenant's row invisible rather than merely filtered after the fact.
		.index('by_org_domain', ['organizationId', 'domainId']),

	// Custom Tracking Domains - branded domains for click/open tracking
	// `isVerified` means the CNAME matched AND the host answered this
	// deployment's HTTPS probe (domains/trackingDomainVerdict.ts); sends rewrite
	// links to a domain only while it holds. `verifiedAt` stays set once a
	// domain was ever verified, which keeps it in the daily re-check.
	trackingDomains: defineTable({
		domain: v.string(),
		cnameTarget: v.string(),
		isVerified: v.boolean(),
		verifiedAt: v.optional(v.number()),
		createdAt: v.number(),
		// A verified domain's first failing check, waiting for its confirming one.
		regressionSuspectedAt: v.optional(v.number()),
		// The most recent check and which half of it failed, for the Domains page.
		lastCheck: v.optional(
			v.object({ at: v.number(), outcome: trackingDomainCheckOutcomeValidator })
		),
	}).index('by_domain', ['domain']),

	// Per-domain reputation was folded into the unified, scope-discriminated
	// `sendingReputation` table in schema/delivery.ts — there is no
	// separate `domainReputation` table any more.

	// Inbound SMTP TLS Reports (TLS-RPT, RFC 8460) — aggregate reports OTHER
	// mail servers send us about TLS negotiation when delivering TO our MX,
	// ingested via the `_smtp._tls` `rua=` address the MTA registers as a
	// system inbound route. One row per received report, de-duplicated by the
	// reporting organization plus its `report-id` (RFC 8460 §4.1) so a
	// re-delivered report is idempotent without conflating different reporters.
	// Operator deliverability telemetry — instance infrastructure,
	// not org business data (see lib/nonTenantTables.ts NON_TENANT_TABLES).
	// Written only by `domains/tlsReports.ts:ingest`.
	tlsReports: defineTable({
		// RFC 8460 report-id — unique within the reporting organization.
		reportId: v.string(),
		// Reporting organization (the sender of the report, i.e. our partner).
		organizationName: v.string(),
		// The report's contact-info URI (mailto:/https:), verbatim.
		contactInfo: v.string(),
		// The receiving policy domain this report concerns (normally one of ours).
		policyDomain: v.string(),
		// Reporting window (epoch ms), parsed from the RFC 3339 date-range.
		rangeStartMs: v.number(),
		rangeEndMs: v.number(),
		// Session counts summed across every policy block in the report.
		successCount: v.number(),
		failureCount: v.number(),
		// Per-result-type failure tallies (RFC 8460 §4.4 failure-details).
		failureTypeCounts: v.array(v.object({ type: v.string(), count: v.number() })),
		// When we ingested it.
		receivedAt: v.number(),
	})
		.index('by_reporter_report_id', ['organizationName', 'reportId'])
		.index('by_range_start_ms', ['rangeStartMs']),

	// The system sender domains the env-driven registration has handled, one
	// row per domain, never deleted: a domain on this list is never added
	// again, so one the operator removes stays removed. Written only by
	// `domains/systemSenderDomain.ts`. Deployment state like the migration
	// ledger it continues (see lib/nonTenantTables.ts NON_TENANT_TABLES).
	systemSenderDomains: defineTable({
		domain: v.string(),
		recordedAt: v.number(),
	}).index('by_domain', ['domain']),
};
