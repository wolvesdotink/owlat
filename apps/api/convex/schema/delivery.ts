import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import { returnPathTables } from './returnPath';
import {
	contentScanFlagValidator,
	deliverabilityStatusValidator,
	messageTypeValidator,
} from '../lib/convexValidators';
import {
	contentScanLevelValidator,
	contentScanResourceTypeValidator,
} from '../lib/validators/contentScan';
import { ipReadinessFieldValidators, warmingPoolsValidator } from '../lib/validators/readiness';
import { deliverabilityRoutingTables } from './deliverabilityRouting';
import {
	deliverabilityAlertRecipientStatusValidator,
	deliverabilityAlertRecipientUnavailableReasonValidator,
	deliverabilityCheckIdSchemaValidator,
} from '../lib/validators/deliveryChecklist';
import {
	blockedEmailReasonValidator,
	healthStatusValidator,
	authResultValidator,
	bounceTypeValidator,
} from '../lib/literalValidators';

/** Field record of `contentScanResults`, shared with the functions that write it. */
export const contentScanResultsFields = {
	resourceType: contentScanResourceTypeValidator,
	resourceId: v.string(), // campaign or transactional email ID
	score: v.number(), // 0-100 spam score
	level: contentScanLevelValidator,
	flags: v.array(contentScanFlagValidator),
	scannedAt: v.number(),
};

/**
 * Fields the MTA reports for one confirmed IPv6 identity/SPF regression. The
 * table adds `createdAt`; `delivery/ipReadinessAlerts.recordRegression` takes
 * exactly these as its args, so the two cannot drift apart.
 */
export const mtaIpReadinessAlertFields = {
	eventId: v.string(),
	ip: v.string(),
	readinessCheck: v.union(v.literal('fcrdns'), v.literal('spf')),
	readinessReason: v.string(),
	eligibilityGeneration: v.number(),
	observedAt: v.number(),
	message: v.string(),
};

/** One address in the `warmingState` snapshot. */
export const warmingIpFields = {
	ip: v.string(),
	phase: v.string(),
	currentDay: v.number(),
	dailyCap: v.number(),
	sentToday: v.number(),
	bounceRate: v.number(),
	deferralRate: v.number(),
	pool: v.string(),
	active: v.boolean(),
	...ipReadinessFieldValidators,
};

/**
 * The `warmingState` row, which is also the args of
 * `delivery/warmingSync.upsertWarmingState`: a field the MTA starts reporting
 * is added here once and reaches both.
 */
export const warmingStateFields = {
	// The MTA's configured IP_POOLS_* lists, verbatim. Optional: rows synced
	// from an MTA that predates the field carry only the per-IP `pool`.
	pools: v.optional(warmingPoolsValidator),
	phase: v.string(), // overall: 'ramp' | 'plateau' | 'graduated'
	totalDailyCap: v.number(), // sum across campaign IPs
	totalSentToday: v.number(),
	ipCount: v.number(),
	ips: v.array(v.object(warmingIpFields)),
	syncedAt: v.number(),
};

/**
 * Delivery + sending-infrastructure tables — blocklist, reputation tracking, content scanning,
 * URL reputation cache, provider routing, provider health, IP warming state.
 *
 * Spread into `defineSchema()` from schema.ts via `...deliveryTables`.
 */
export const deliveryTables = {
	...returnPathTables,

	// Blocked Emails — addresses that must not be sent to, so a bounce, a
	// complaint, a manual block or a sunset decision cannot cost us reputation.
	blockedEmails: defineTable({
		email: v.string(), // The blocked email address (normalized to lowercase)
		/**
		 * Why the address is blocked — `BLOCK_REASONS` in lib/literalValidators.ts:
		 *   · `bounced` — hard bounce, the address does not exist;
		 *   · `complained` — the recipient marked a message as spam;
		 *   · `manual` — added to the blocklist by hand;
		 *   · `unengaged` — sunset policy, see contacts/sunsetPolicy.ts.
		 */
		reason: blockedEmailReasonValidator,
		// Bounce type classification (hard = permanent, soft = temporary)
		bounceType: v.optional(bounceTypeValidator),
		// Optional notes for manual blocks
		notes: v.optional(v.string()),
		// Polymorphic FK: sourceType discriminates which source-id field is set.
		// Optional because manual blocks (reason='manual') have no source.
		sourceType: v.optional(v.union(v.literal('emailSend'), v.literal('transactionalSend'))),
		sourceEmailSendId: v.optional(v.id('emailSends')),
		sourceTransactionalSendId: v.optional(v.id('transactionalSends')),
		// Timestamps
		createdAt: v.number(),
	})
		.index('by_email', ['email'])
		.index('by_reason', ['reason']),

	// Sending Reputation — rolling 30-day accumulation of delivery events into
	// per-day buckets, owned by the **Sending reputation (module)** at
	// `analytics/sendingReputation.ts`. One scope-discriminated
	// table: `scope: 'org'` rows carry `domain: undefined`; `scope: 'domain'`
	// rows carry the sending domain. Bounce/complaint rate + risk level are
	// derived on read by the module's `summarize` — never stored.
	//
	// Each (scope, domain, day) bucket is SHARDED into `shardKey` 0..N-1 rows so
	// a high-volume campaign's per-recipient events spread their writes across N
	// rows instead of read-modify-writing one daily document N times (Convex OCC
	// write-hotspot). `summarize` sums across all shards for the window, so the
	// shard split is invisible to readers. The single index serves the org
	// window (eq scope), a domain window (eq scope+domain), the per-scope cron
	// sweep, and cleanup — `shardKey` trails the prefix so all those prefix
	// queries are unaffected.
	sendingReputation: defineTable({
		scope: v.union(v.literal('org'), v.literal('domain')),
		domain: v.optional(v.string()), // set iff scope === 'domain'
		periodStart: v.number(), // UTC start-of-day bucket (epoch ms)
		shardKey: v.number(), // 0..N-1 write shard within the (scope, domain, day) bucket
		totalSent: v.number(),
		totalDelivered: v.number(),
		totalBounced: v.number(),
		totalHardBounced: v.number(),
		totalComplaints: v.number(),
		// Breakdowns of the totals above, absent until the first event of their kind.
		// Absent reads strictly: marketing mail, refused for the recipient's sake.
		senderHardBounced: v.optional(v.number()), // hard bounces our own IP or domain caused
		transactionalSent: v.optional(v.number()),
		transactionalHardBounced: v.optional(v.number()), // without the sender-caused ones
		transactionalComplaints: v.optional(v.number()),
		lastCalculatedAt: v.number(),
	}).index('by_scope_domain_period_shard', ['scope', 'domain', 'periodStart', 'shardKey']),

	// Delivery snapshots — one per-day roll-up of the org's rolling sending
	// reputation, written by the daily `write delivery snapshot` cron
	// (analytics/reputationSnapshots.ts). Gives the Delivery health page a
	// history to draw its 30-day delivery-rate trend from; `summarize` derives
	// only the *current* rolling window, so without these persisted points there
	// is no time series to chart. Single-deployment = single org, so no org key
	// (mirrors `warmingState`). The cron prunes rows older than ~90 days, keeping
	// this table bounded to a small, chartable window.
	deliverySnapshots: defineTable({
		periodStart: v.number(), // UTC start-of-day bucket (epoch ms) — one row per day
		deliveryRate: v.number(), // delivered / sent over the rolling window (0..1)
		bounceRate: v.number(), // bounced / sent (0..1)
		complaintRate: v.number(), // complaints / sent (0..1)
		sentCount: v.number(), // total sent in the rolling window at snapshot time
		createdAt: v.number(),
	}).index('by_period', ['periodStart']),

	// Idempotency receipts for MTA accepted-delivery observations. The MTA may
	// retry a webhook after a response is lost; this receipt prevents a retry
	// from inflating the Gmail 24-hour volume rollup. Cleanup retains 48 hours.
	gmailDeliveryReceipts: defineTable({
		providerMessageId: v.string(),
		acceptedAt: v.optional(v.number()),
		ingestedAt: v.optional(v.number()),
		// Deprecated compatibility field for rows written before acceptedAt and
		// ingestedAt were separated. New writes leave it unset; cleanup removes
		// legacy rows through the retained index during the migration window.
		observedAt: v.optional(v.number()),
	})
		.index('by_message_id', ['providerMessageId'])
		.index('by_ingested_at', ['ingestedAt'])
		.index('by_observed_at', ['observedAt']),

	// Hot-path accepted-delivery volume. Provider message ids deterministically
	// spread writes across shards so a high-volume domain does not contend on one
	// document under Convex optimistic concurrency control.
	gmailVolumeBuckets: defineTable({
		primaryDomain: v.string(),
		hourStart: v.number(),
		shardKey: v.number(),
		deliveredCount: v.number(),
		seedTag: v.optional(v.string()),
	})
		.index('by_domain_hour_shard', ['primaryDomain', 'hourStart', 'shardKey'])
		.index('by_hour', ['hourStart']),

	// Asynchronously materialized, fixed-width hourly totals per primary domain.
	// Dashboard reads use the deliveredCount index and a documented top-domain cap
	// instead of scanning every domain × hour × shard bucket. The hourly cleanup
	// refreshes inactive rows so the index sheds expired hours without new mail.
	gmailDomainVolumeRollups: defineTable({
		primaryDomain: v.string(),
		hourlyCounts: v.array(
			v.object({
				hourStart: v.number(),
				deliveredCount: v.number(),
			})
		),
		deliveredCount: v.number(),
		windowRefreshedAt: v.number(),
		seedTag: v.optional(v.string()),
	})
		.index('by_domain', ['primaryDomain'])
		.index('by_delivered_count', ['deliveredCount', 'primaryDomain'])
		.index('by_window_refreshed_at', ['windowRefreshedAt']),

	// Stable per-domain coalescing seam for asynchronous rollup refreshes. Hot
	// delivery writes only read an existing job; the first write after a refresh
	// creates and schedules the next one.
	gmailDomainVolumeRollupJobs: defineTable({
		primaryDomain: v.string(),
		scheduledAt: v.number(),
	})
		.index('by_domain', ['primaryDomain'])
		.index('by_scheduled_at', ['scheduledAt']),

	// Google Postmaster Tools tables live in `schema/postmaster.ts`.

	// Bounded histogram of real RFC 8058 POST processing latency. The one-click
	// handler records one sample after the unsubscribe mutation has completed;
	// the dashboard derives p95 over the retained 30-day daily buckets.
	unsubscribeLatencyBuckets: defineTable({
		periodStart: v.number(),
		bucketCounts: v.array(v.number()),
		totalSamples: v.number(),
		lastRecordedAt: v.number(),
	}).index('by_period', ['periodStart']),

	// Content Scan Results - audit trail for pre-send content scanning
	contentScanResults: defineTable(contentScanResultsFields).index('by_resource', [
		'resourceType',
		'resourceId',
	]),

	// URL Reputation Cache - cached verdicts from Google Safe Browsing API
	urlReputationCache: defineTable({
		urlHash: v.string(), // SHA-256 of normalized URL
		verdict: v.union(v.literal('safe'), v.literal('malicious'), v.literal('suspicious')),
		source: v.string(), // 'google_safe_browsing'
		threats: v.optional(v.array(v.string())),
		checkedAt: v.number(),
		expiresAt: v.number(), // 24h for clean, 1h for flagged
	}).index('by_url_hash', ['urlHash']),

	// Provider Routes - which email provider per message type; one entry per
	// configured send transport kind, see the `providerType` comment below
	providerRoutes: defineTable({
		messageType: messageTypeValidator,
		strategy: v.union(
			v.literal('single'), // Use one provider only
			v.literal('priority_failover'), // Try providers in order, failover on error
			v.literal('workload_split'), // Split traffic by weight across providers
			v.literal('adaptive_mix') // Deterministic per-recipient split by the cell's share
		),
		// Ordered list of providers for this route
		providers: v.array(
			v.object({
				// A `SendTransportKind` (`@owlat/shared`): a catalog core kind or a
				// `plugin.<pluginId>.<localId>`. Deliberately NOT re-listed here — the
				// column stays an open string and the union has one
				// declaration, which is the catalog.
				providerType: v.string(),
				weight: v.optional(v.number()), // For workload_split: traffic percentage (0-100)
				isEnabled: v.boolean(), // Whether this provider is active in the route
			})
		),
		// Optional IP pool override (for MTA provider)
		ipPool: v.optional(v.string()),
		// Explicit relay escape hatch. The relay must also be an enabled route
		// entry and is re-verified for the From-domain at every route decision.
		deliverabilityFallback: v.optional(
			v.object({
				isEnabled: v.boolean(),
				relayProviderType: v.string(),
				isWarmupOverflowEnabled: v.boolean(),
			})
		),
		// Timestamps
		createdAt: v.number(),
		updatedAt: v.number(),
	}).index('by_message_type', ['messageType']),

	...deliverabilityRoutingTables,

	// Provider Health - tracks email provider health for failover decisions
	providerHealth: defineTable({
		// A `SendTransportKind` (`@owlat/shared`), stored open
		// — see `providerRoutes.providers[].providerType` above.
		providerType: v.string(),
		status: healthStatusValidator,
		// Rolling metrics
		recentSuccesses: v.number(),
		recentFailures: v.number(),
		successRate: v.number(), // 0-1 ratio
		avgLatencyMs: v.number(),
		// Timestamps
		lastCheckedAt: v.number(),
		lastErrorAt: v.optional(v.number()),
		consecutiveFailures: v.number(),
	}).index('by_provider_type', ['providerType']),

	// Durable, idempotent operator alerts for confirmed IPv6 identity/SPF
	// regressions. Retained for 90 days and exposed only through an admin query.
	mtaIpReadinessAlerts: defineTable({
		...mtaIpReadinessAlertFields,
		createdAt: v.number(),
	})
		.index('by_event_id', ['eventId'])
		.index('by_observed_at', ['observedAt']),

	// IP warming state — cached from MTA's /ip-reputation endpoint every 5 minutes
	warmingState: defineTable(warmingStateFields),

	// Immutable observations produced by Deliverability Center validators.
	// Checklist state is reduced from these rows; no table stores a mutable
	// "completed" flag, so a caller cannot manufacture a green item.
	deliverabilityEvidence: defineTable({
		organizationId: v.string(),
		itemId: deliverabilityCheckIdSchemaValidator,
		scopeKind: v.union(v.literal('deployment'), v.literal('domain')),
		targetKey: v.string(),
		domainId: v.optional(v.id('domains')),
		attemptId: v.string(),
		validator: v.string(),
		status: deliverabilityStatusValidator,
		observedValues: v.array(v.string()),
		observedValuesVersion: v.optional(v.number()),
		diagnostic: v.string(),
		observedAt: v.number(),
		createdAt: v.number(),
	})
		.index('by_org_target_item_status_observed', [
			'organizationId',
			'targetKey',
			'itemId',
			'status',
			'observedAt',
		])
		.index('by_org_attempt', ['organizationId', 'attemptId'])
		.index('by_observed_at', ['observedAt']),

	// One fenced orchestration row per target/check. The immutable evidence row
	// remains the result; this row owns retry timing and stale-worker rejection.
	deliverabilityVerificationState: defineTable({
		organizationId: v.string(),
		itemId: deliverabilityCheckIdSchemaValidator,
		targetKey: v.string(),
		domainId: v.optional(v.id('domains')),
		attemptId: v.string(),
		generation: v.number(),
		retryIndex: v.number(),
		nextCheckAt: v.optional(v.number()),
		leaseToken: v.string(),
		leaseExpiresAt: v.number(),
		currentEvidenceId: v.optional(v.id('deliverabilityEvidence')),
		// When the check was last found not to apply to the deployment. A pass
		// observed before it is no baseline for a regression alert: it judged a
		// send path the deployment stopped using in between.
		notApplicableAt: v.optional(v.number()),
		updatedAt: v.number(),
	})
		.index('by_org_target_item', ['organizationId', 'targetKey', 'itemId'])
		.index('by_current_evidence', ['currentEvidenceId'])
		.index('by_domain_id', ['domainId']),

	// Deduplicated operator incidents when a confirmed pass regresses.
	deliverabilityRegressionAlerts: defineTable({
		organizationId: v.string(),
		identity: v.string(),
		itemId: deliverabilityCheckIdSchemaValidator,
		targetKey: v.string(),
		domainId: v.optional(v.id('domains')),
		previousEvidenceId: v.id('deliverabilityEvidence'),
		regressedEvidenceId: v.id('deliverabilityEvidence'),
		observedAt: v.number(),
		message: v.string(),
		emailNotificationState: v.union(
			v.literal('pending'),
			v.literal('sent'),
			v.literal('unavailable')
		),
		emailNotifiedAt: v.optional(v.number()),
		// Bounded compaction receipt for departed-recipient rows. Current admins
		// remain exact rows; historical outcomes are folded here before eviction.
		compactedRecipientOutcomes: v.optional(
			v.object({
				sent: v.number(),
				transportOutcomeUnknown: v.number(),
				deliveryFailed: v.number(),
				unavailable: v.number(),
				cancelled: v.number(),
				earliestSentAt: v.optional(v.number()),
			})
		),
		emailDirectoryAttemptCount: v.optional(v.number()),
		// The alert is about the transport its own email leaves through (a
		// blocking server check while system mail goes out over the built-in
		// MTA): "sent" then means accepted by that transport, not delivered.
		isEmailOnAffectedTransport: v.optional(v.boolean()),
		// What the channels that do not use the mail path did with the alert:
		// in-app notices written (one per admin whose switch is on) and what
		// the push services answered for them. Absent means not attempted.
		inAppNoticeCount: v.optional(v.number()),
		pushDeliveredCount: v.optional(v.number()),
		pushFailedCount: v.optional(v.number()),
		pushHeldCount: v.optional(v.number()),
		// The `deliverability.alert_raised` deliveries, one per subscribed
		// webhook; their rows say whether the operator's endpoint got it.
		webhookDeliveryLogIds: v.optional(v.array(v.id('webhookDeliveryLogs'))),
		acknowledgedAt: v.optional(v.number()),
		resolvedAt: v.optional(v.number()),
		// Absent when the check passed again or an admin resolved the alert.
		resolvedReason: v.optional(v.literal('not_applicable')),
		createdAt: v.number(),
	})
		.index('by_org_identity', ['organizationId', 'identity'])
		.index('by_org_resolved_observed', ['organizationId', 'resolvedAt', 'observedAt'])
		.index('by_org_target_item_resolved', ['organizationId', 'targetKey', 'itemId', 'resolvedAt'])
		.index('by_previous_evidence_resolved', ['previousEvidenceId', 'resolvedAt'])
		.index('by_regressed_evidence_resolved', ['regressedEvidenceId', 'resolvedAt'])
		.index('by_domain_id', ['domainId'])
		.index('by_resolved_at', ['resolvedAt'])
		.index('by_observed_at', ['observedAt']),

	// Stable per-user delivery identity for one regression alert. Mutable email
	// addresses are resolved immediately before sending and never persisted.
	deliverabilityAlertRecipients: defineTable({
		organizationId: v.string(),
		alertId: v.id('deliverabilityRegressionAlerts'),
		userId: v.string(),
		status: deliverabilityAlertRecipientStatusValidator,
		attemptCount: v.number(),
		attemptToken: v.optional(v.string()),
		attemptStartedAt: v.optional(v.number()),
		nextAttemptAt: v.optional(v.number()),
		sentAt: v.optional(v.number()),
		unavailableReason: v.optional(deliverabilityAlertRecipientUnavailableReasonValidator),
	})
		.index('by_alert', ['alertId'])
		.index('by_user', ['userId']),

	deliverabilityAlertRecipientReceipts: defineTable({
		organizationId: v.string(),
		alertId: v.id('deliverabilityRegressionAlerts'),
		userId: v.string(),
		outcome: v.union(v.literal('sent'), v.literal('transport_outcome_unknown')),
		sentAt: v.optional(v.number()),
		createdAt: v.number(),
	})
		.index('by_alert_and_user', ['alertId', 'userId'])
		.index('by_alert', ['alertId'])
		.index('by_user', ['userId']),

	// Honest end-to-end probe seam. A row starts at `sending`, moves to
	// `awaiting_inbound` only after the real outbound provider accepts it, and
	// reaches `passed` solely from a correlated inbound-auth observation.
	deliverabilityLoopbackAttempts: defineTable({
		organizationId: v.string(),
		attemptId: v.string(),
		domainId: v.id('domains'),
		domain: v.string(),
		correlationTokenHash: v.string(),
		status: v.union(
			v.literal('sending'),
			v.literal('awaiting_inbound'),
			v.literal('passed'),
			v.literal('failed'),
			v.literal('timed_out')
		),
		providerMessageId: v.optional(v.string()),
		spf: v.optional(authResultValidator),
		dkim: v.optional(authResultValidator),
		dmarc: v.optional(authResultValidator),
		dkimSelector: v.optional(v.string()),
		tlsVersion: v.optional(v.string()),
		sendingIp: v.optional(v.string()),
		ptr: v.optional(v.string()),
		detail: v.optional(v.string()),
		startedAt: v.number(),
		completedAt: v.optional(v.number()),
		expiresAt: v.number(),
	})
		.index('by_org_attempt', ['organizationId', 'attemptId'])
		.index('by_org_domain_started', ['organizationId', 'domainId', 'startedAt'])
		.index('by_token_hash', ['correlationTokenHash'])
		.index('by_completed_at', ['completedAt'])
		.index('by_expires_at', ['expiresAt']),
};
