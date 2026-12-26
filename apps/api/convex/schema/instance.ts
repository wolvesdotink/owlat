import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import {
	jsonPrimitiveRecord,
	mtaStsModeValidator,
	updateStepResultValidator,
} from '../lib/convexValidators';
import { sealPolicyValidator } from '../mail/sealPolicy';
import {
	decisionProviderKindValidator,
	embeddingProviderKindValidator,
	languageProviderKindValidator,
} from '../lib/validators/aiProviderConfig';
import {
	desktopReleaseLineValidator,
	desktopUpdateChannelValidator,
	desktopUpdateModeValidator,
	inboundRawRetentionDaysValidator,
	successOrFailedValidator,
} from '../lib/literalValidators';
import { brandKitValidator, emailThemeValidator } from '../lib/validators/brandKit';
import { inboxStatsValidator } from '../lib/validators/inboxStats';
import {
	reputationCheckHoldValidator,
	reputationTriggerValidator,
} from '../lib/validators/abuseStatus';
import { transactionalSendCapsValidator } from '../lib/validators/transactionalSendCaps';

/**
 * The non-secret MTA health snapshot `delivery/mtaHealth` stores on
 * `instanceSettings`; its `record` mutation takes exactly this shape.
 */
export const mtaHealthSnapshotValidator = v.object({
	status: v.union(v.literal('ok'), v.literal('degraded'), v.literal('unreachable')),
	isRedisConnected: v.optional(v.boolean()),
	isWorkerAlive: v.optional(v.boolean()),
	isDnsReachable: v.optional(v.boolean()),
	isAllIpsBlocked: v.optional(v.boolean()),
	smtpOutbound: v.optional(
		v.object({
			status: v.union(v.literal('ok'), v.literal('degraded')),
			checkedAt: v.number(),
			ips: v.array(
				v.object({
					ip: v.string(),
					status: v.union(v.literal('ok'), v.literal('failed')),
					reason: v.optional(v.string()),
					// Absent from an MTA that predates it; `nat` means the host's NAT,
					// not the MTA, picks the source address.
					sourceBinding: v.optional(v.union(v.literal('bound'), v.literal('nat'))),
				})
			),
		})
	),
	smtpTls: v.optional(
		v.object({
			status: v.union(v.literal('pass'), v.literal('warn'), v.literal('fail')),
			hostname: v.string(),
			isHostnameMatched: v.boolean(),
			validFrom: v.optional(v.number()),
			validTo: v.optional(v.number()),
			reason: v.optional(v.string()),
			checkedAt: v.number(),
		})
	),
	// Sending domains whose mail the MTA is holding because they are owed a DKIM
	// signature and no usable key made one. Absent when nothing is held, and
	// from an MTA that predates the hold. `cause` is the MTA's bounded reason
	// (`no_key`, `unreadable`, `unpublished`, …), kept as a string so a newer
	// MTA's cause still reaches the operator.
	dkimSigningHeld: v.optional(
		v.array(v.object({ domain: v.string(), cause: v.string(), since: v.number() }))
	),
	// The MTA's queue holds too much to take every kind of mail. Absent while it
	// has room, so the changing number of waiting messages does not write the row on
	// every poll, and from an MTA that does not report its limits. `refuses` is the
	// least urgent mail it still turns away: `transactional` includes bulk mail.
	fullQueue: v.optional(
		v.object({
			refuses: v.union(v.literal('bulk'), v.literal('transactional'), v.literal('all')),
			waiting: v.number(),
			// Campaign and automation mail among `waiting`.
			bulkWaiting: v.number(),
			// Refused above this many waiting messages.
			limit: v.number(),
		})
	),
	observedAt: v.number(),
});

/**
 * Instance-administration tables — the deployment-wide singletons an operator
 * configures: instanceSettings, systemUpdates, backupState, aiProviderConfig.
 *
 * Split out of `schema/auth.ts` (which keeps the per-user identity and
 * accountability tables) once that file grew past the ~500 LOC split guideline
 * in apps/api/convex/CONVENTIONS.md.
 *
 * Spread into `defineSchema()` from schema.ts via `...instanceTables`.
 */
export const instanceTables = {
	// Instance Settings - app-specific settings for this Owlat instance
	instanceSettings: defineTable({
		// Timezone for scheduling (e.g., "America/New_York", "Europe/London")
		timezone: v.optional(v.string()),
		// Default sender information
		defaultFromName: v.optional(v.string()),
		defaultFromEmail: v.optional(v.string()),
		// The transactional sender: what template API sends go out from when the
		// template names none. Unset falls back to the default sender above.
		// Written only by `transactional/sender.ts`, which refuses an address
		// that is not on a verified sending domain.
		transactionalFromName: v.optional(v.string()),
		transactionalFromEmail: v.optional(v.string()),
		// Campaign senders are a curated list (see `campaignSenders`). When this
		// is on, campaign sends may also use any from-address on a VERIFIED
		// sending domain, not just the curated list. Defaults to OFF for everyone
		// (admins included) — the curated list is the safe default. The
		// verified-domain hard gate still applies in both branches.
		isCustomCampaignSendersAllowed: v.optional(v.boolean()),
		// Email theme settings: the brand kit's primary colour, body font,
		// background and width. Written by `workspaces/brandKit.ts`.
		emailTheme: v.optional(emailThemeValidator),
		// The rest of the brand kit (secondary, text and link colours, swatches,
		// heading font, button style, logo, footer). Unset until an admin saves
		// the brand kit; written only by `workspaces/brandKit.ts`.
		brandKit: v.optional(brandKitValidator),
		// Workspace logo, shown on the public pages (sign-in, unsubscribe,
		// preferences, invitations) instead of the Owlat mark. Written only by
		// `workspaces/branding.ts`. The dark variant is optional: without it the
		// light logo is drawn on a light plate in dark mode, so a logo made for
		// white backgrounds never disappears.
		logoStorageId: v.optional(v.id('_storage')),
		logoDarkStorageId: v.optional(v.id('_storage')),
		// Durable one-shot latch for `POST /seed/admin`. Set the moment the admin
		// seed succeeds and checked (in addition to the "any user exists?" probe)
		// before seeding is allowed again. The user-existence check alone re-arms
		// if every user is later deleted; this latch survives that, so a second
		// unauthenticated bootstrap can't create a fresh owner on a de-populated
		// instance. Unset on installs that predate the latch — harmless, because
		// those already have users and fail the existence check.
		adminSeedCompletedAt: v.optional(v.number()),
		// Instance is moving from another email platform. DEFAULT FALSE — Owlat is
		// its own platform by default. When true, first-login onboarding offers a
		// mail import; when false the welcome flow is a pure fresh-start and exposes
		// no import surface. Admin-gated write, member-readable via `settings.get`.
		isMigrationMode: v.optional(v.boolean()),
		// MTA-STS publishing posture (RFC 8461) for INBOUND mail to this
		// deployment. `none` (or unset) publishes no policy — byte-identical to
		// today. `testing` publishes a policy whose failures are only reported;
		// `enforce` requires senders to use verified TLS to a listed MX. The MX
		// host is the deployment's own EHLO_HOSTNAME; the policy body + id are
		// derived by `@owlat/shared/mtaStsPolicy`. Admin-gated write via
		// `settings.update`, served publicly by the `getMtaStsPolicy` query.
		mtaStsMode: v.optional(mtaStsModeValidator),
		// Sealed Mail org-level sealing policy: `auto`
		// seals whenever every recipient has a usable pinned key, `ask` defers to
		// the composer opt-in, `off` never seals. Unset ⇒ `auto`. Admin-gated
		// write via `workspaces/settings.update`.
		sealPolicy: v.optional(sealPolicyValidator),
		// Plaintext SMTP is rejected by default with 550 5.7.10. Owners/admins
		// may explicitly disable the floor for compatibility with legacy senders.
		isInboundTlsRequired: v.optional(v.boolean()),
		// DEEP BODY SEARCH. When on, delivery writes a ~8KB
		// normalized excerpt to `mailMessages.searchBody` and mail search reads the
		// `search_message_bodies` index instead of the 200-character `snippet` one.
		// That WIDENS the sealed-at-rest plaintext carve-out, so it is opt-in:
		// unset ⇒ off ⇒ byte-identical to the snippet-only behaviour. Flipping it
		// back to false schedules a sweep that clears every excerpt already
		// written. Admin-gated write via `workspaces/settings.update`.
		isBodySearchIndexingEnabled: v.optional(v.boolean()),
		// How long the shared inbox keeps a received message's FILES: the sealed
		// raw `.eml` on `inboundMessages` and the attachment blobs captured out of
		// it into `semanticFiles`. Unset ⇒ `DEFAULT_INBOUND_RAW_RETENTION_DAYS`.
		// Past the horizon the daily sweep in `maintenance/retention.ts`
		// releases the BYTES ONLY — the message row, its sender, subject, bodies,
		// attachment metadata and verdicts are all retained, and a released
		// `semanticFiles` row keeps its summary, extracted text and embedding so
		// retrieval still works. Admin-gated write via `workspaces/settings.update`.
		inboundRawRetentionDays: v.optional(inboundRawRetentionDaysValidator),
		// Trusted ARC forwarders: domains whose validated ARC seal
		// (RFC 8617) we honour to RESCUE a DMARC fail on inbound forwarded mail —
		// a mailing-list / forwarding message that broke DKIM but whose sealer
		// attests the original passed skips Spam-routing instead of false-failing.
		// Unset ⇒ the code falls back to `DEFAULT_TRUSTED_ARC_FORWARDERS` from
		// `@owlat/shared/arcTrust`; an explicit `[]` disables the override entirely.
		// Admin-gated write via `settings.update`, editable in Settings → Delivery.
		trustedArcForwarders: v.optional(v.array(v.string())),
		// THE RAMP CONTROLLER'S GLOBAL KILL SWITCH — the named mitigation for
		// controller complexity. When true, every ramp cell is PINNED at its
		// current share: the hourly controller still evaluates and still audits, so
		// an operator can watch what it WOULD have done, but it writes no share.
		// Honoured before every other rule, including the hard stops — a paused
		// controller changes nothing in either direction. Unset ⇒ running.
		isRampControllerPaused: v.optional(v.boolean()),
		// WHAT THE RELAY CHARGES, so the Independence screen can show the spend it
		// has replaced this month. THE PRICE IS THE OPERATOR'S, NEVER OURS: unset is
		// the ordinary state and the screen simply says what it would take to show
		// the figure — a rate the product invented would be quoted back at us as
		// fact. Minor units (cents, pence, yen) per THOUSAND messages, paired with
		// an ISO-4217 code so the number is formatted with its own currency's
		// exponent rather than a hardcoded 100. Admin-gated write via
		// `settings.update`; read by `delivery/rampIndependence`.
		relayMinorUnitsPerThousand: v.optional(v.number()),
		relayCurrency: v.optional(v.string()),
		// Volume caps of the transactional send API. Unset ⇒ the defaults in
		// `transactional/sendCapsPolicy.ts`. Admin-gated write via `transactional/sendCapSettings`.
		transactionalSendCaps: v.optional(transactionalSendCapsValidator),
		// DEPRECATED (plan 2.4): the flag map and plugin capability grants live on
		// the `featureFlagSettings` singleton (schema/instanceHotRows.ts), so
		// gate reads never share a document with counter writers. Still
		// dual-written by `lib/featureFlagSettings.ts` so a rollback reads current
		// flags; read only as the pre-backfill fallback. Narrow in a later release.
		featureFlags: v.optional(v.record(v.string(), v.boolean())),
		pluginCapabilityGrants: v.optional(v.record(v.string(), v.record(v.string(), v.boolean()))),
		// Operator-configured settings values for each bundled plugin, keyed by the
		// `plugin.<id>` flag key then by the plugin's settings-schema field key.
		// SECRET-kind field values are stored here server-side and NEVER returned to
		// the client — the settings overview query redacts them to a presence
		// boolean. Cleared wholesale when a plugin's settings are reset (or when a
		// removed plugin's residual config is purged); independent of the capability
		// grants above. Admin-gated writes via `plugins/settings`.
		pluginSettings: v.optional(v.record(v.string(), jsonPrimitiveRecord)),
		// DEPRECATED (plan 2.4): counters and telemetry moved to their own
		// `instanceCounters` rows (schema/instanceHotRows.ts, `lib/instanceCounters.ts`).
		// No longer written; read only as the pre-backfill fallback. These are
		// deliveryTestLastSucceededAt, mtaHealth, contactCount,
		// transactionalSendCount, dailySendCount(+ResetAt), inboxStats, openThreads.
		deliveryTestLastSucceededAt: v.optional(v.number()),
		mtaHealth: v.optional(mtaHealthSnapshotValidator),
		contactCount: v.optional(v.number()),
		transactionalSendCount: v.optional(v.number()),
		// Anti-abuse: organization status for spam/abuse prevention.
		// The legacy `throttled` literal is dropped — it
		// never gated anything in the Abuse gate (module), so callers
		// treated it as `warned`. The MTA circuit breaker's path now
		// targets `warned` instead.
		abuseStatus: v.optional(
			v.union(
				v.literal('clean'), // Normal operation
				v.literal('warned'), // Warning issued, still operational
				v.literal('suspended'), // All sending blocked, account accessible
				v.literal('banned') // Account fully disabled
			)
		),
		abuseStatusReason: v.optional(v.string()),
		abuseStatusChangedAt: v.optional(v.number()),
		abuseStatusChangedBy: v.optional(v.string()), // admin user ID or 'system'
		// When sending last stopped (suspended or banned), while it stays stopped:
		// the sending hold alert's id, so its resolve names the alert its raise
		// named even after a suspension turns into a ban.
		sendingStoppedAt: v.optional(v.number()),
		// The metric the reputation check suspended or warned on, only while the
		// status is one the check set. Absent (an admin's, the MTA's, a legacy
		// row): never lifted automatically. See `analytics/reputationResume.ts`.
		abuseStatusTrigger: v.optional(reputationTriggerValidator),
		// A platform admin's lift: these triggers do not suspend again until then.
		reputationCheckHold: v.optional(reputationCheckHoldValidator),
		// On: a check-imposed suspension waits for a platform admin. Absent: off.
		isSendingResumeManual: v.optional(v.boolean()),
		// Anti-abuse: sending tier for new account warmup
		sendingTier: v.optional(
			v.union(
				v.literal('new'), // 0-7 days: 50 emails/day
				v.literal('warming'), // 7-30 days: 500 emails/day
				v.literal('established'), // 30-90 days: 5,000 emails/day
				v.literal('trusted') // 90+ days: unlimited
			)
		),
		dailySendCount: v.optional(v.number()),
		dailySendCountResetAt: v.optional(v.number()),
		// DEPRECATED (plan 2.4): see the counters note above.
		inboxStats: v.optional(inboxStatsValidator),
		// SERVER-MANAGED DESKTOP UPDATES. What connected Owlat desktop apps are
		// offered when they ask this instance which version to install. Absent —
		// the ordinary state — means `latest` on the `stable` channel with no
		// defer window, which is what the app used to get straight from GitHub.
		// The server can only choose among releases GitHub already published and
		// this instance already cached; bundles stay signed with a key no server
		// holds, so a policy can withhold an update but never substitute one.
		// Admin-gated write via `desktop/updates.updatePolicy` (`settings:manage`).
		desktopUpdates: v.optional(
			v.object({
				// `latest` serves the newest eligible cached release, `pinned` serves
				// exactly `pinnedVersion`, `paused` serves nothing.
				mode: desktopUpdateModeValidator,
				// `prerelease` additionally admits `vX.Y.Z-rc.N` tags.
				channel: desktopUpdateChannelValidator,
				// Required when mode is `pinned`; validated against the cache at write
				// time, so the policy can never point at a release nobody has.
				pinnedVersion: v.optional(v.string()),
				// Optional floor. Recorded here and surfaced to clients; ENFORCEMENT
				// (the blocking "update required" prompt) is not built yet.
				requiredVersion: v.optional(v.string()),
				// Hold a release back until `publishedAt + deferHours`. 0..168.
				deferHours: v.optional(v.number()),
				// Audit line for the admin page.
				updatedAt: v.number(),
				updatedBy: v.string(), // auth user id
			})
		),
		// DEPRECATED (plan 2.4): see the counters note above.
		openThreads: v.optional(v.number()),
		createdAt: v.number(),
		updatedAt: v.optional(v.number()),
	}),

	// System updates — tracks upstream release checks and the history of
	// in-app updates applied on this instance. Populated by
	// apps/api/convex/maintenance/updates.ts and maintenance/releaseCheck.ts.
	//
	// Two kinds of documents share this table:
	//   - kind='latestCheck'   — cached result of the last GitHub release poll
	//   - kind='updateRun'     — one row per update attempt (success or failure)
	systemUpdates: defineTable({
		kind: v.union(v.literal('latestCheck'), v.literal('updateRun')),

		// ── Fields for kind='latestCheck' ──
		latestVersion: v.optional(v.string()), // e.g. "0.2.1"
		releaseNotes: v.optional(v.string()), // markdown body from GitHub
		publishedAt: v.optional(v.number()), // release publish time (epoch ms)
		checkedAt: v.optional(v.number()), // when we last polled (epoch ms)
		error: v.optional(v.string()), // populated if poll/update failed

		// ── Fields for kind='updateRun' ──
		versionFrom: v.optional(v.string()),
		versionTo: v.optional(v.string()),
		startedAt: v.optional(v.number()),
		finishedAt: v.optional(v.number()),
		// `superseded` is a run that was still open when a LATER update was
		// dispatched. At most one run may be `running` at a time — see
		// `recordUpdateStart`, which retires the open ones before opening its
		// own. It is deliberately not `failed`: the rollout it describes may
		// well have succeeded, it is only no longer the run this instance is
		// living through, and nobody is left who can say how it ended.
		status: v.optional(
			v.union(
				v.literal('running'),
				v.literal('success'),
				v.literal('failed'),
				v.literal('superseded')
			)
		),
		// Last time the admin tab following this rollout confirmed it was still
		// under way (`recordUpdateActivity`). Members' shells only read a drop as
		// "update in progress" while this keeps advancing, because a `running`
		// row on its own may be an orphan whose rollout ended long ago.
		lastActivityAt: v.optional(v.number()),
		// Per-step result blob returned by the updater sidecar.
		steps: v.optional(updateStepResultValidator),
		// User who initiated the update (auth user ID)
		initiatedBy: v.optional(v.string()),
	})
		.index('by_kind_and_checkedAt', ['kind', 'checkedAt'])
		.index('by_kind_and_startedAt', ['kind', 'startedAt'])
		// Retiring the still-open runs on every dispatch reads them by status;
		// without this it would scan every run this instance ever recorded.
		.index('by_kind_and_status', ['kind', 'status']),

	// Desktop release cache — what GitHub has published on the two desktop-
	// bearing release lines (`v*` and `desktop-v*`), so the manifest route can
	// answer a connected app from cached rows instead of calling GitHub on every
	// check. Populated by the `desktop-releases-refresh` cron and the admin
	// "Check now" button (apps/api/convex/desktop/updates.ts); pruned to the
	// newest 30 release rows.
	//
	// Two kinds of documents share this table, following the `systemUpdates`
	// precedent:
	//   - kind='release'      — one row per cached release
	//   - kind='latestCheck'  — singleton recording the last refresh attempt
	desktopReleases: defineTable({
		kind: v.union(v.literal('release'), v.literal('latestCheck')),

		// ── Fields for kind='release' ──
		tag: v.optional(v.string()), // 'v0.4.6' | 'desktop-v0.4.7'
		version: v.optional(v.string()), // '0.4.6'
		line: v.optional(desktopReleaseLineValidator),
		isPrerelease: v.optional(v.boolean()),
		publishedAt: v.optional(v.number()), // release publish time (epoch ms)
		notes: v.optional(v.string()), // GitHub release body, for the admin page
		// The release's `latest.json` as VERBATIM JSON TEXT, not a Convex object:
		// the manifest route serves it byte-for-byte, so platform keys a future
		// tauri-action adds round-trip untouched. Validated before it is stored
		// (version matches the tag, every platform has a URL + signature, every
		// URL host is on the GitHub allow-list).
		manifest: v.optional(v.string()),
		fetchedAt: v.optional(v.number()),

		// ── Fields for kind='latestCheck' (singleton) ──
		checkedAt: v.optional(v.number()),
		error: v.optional(v.string()), // e.g. 'rate_limited'
	})
		.index('by_kind_and_version', ['kind', 'version'])
		// The refresh upserts by TAG: the unified `v0.4.7` and a desktop hot-fix
		// `desktop-v0.4.7` are two releases with two signed bundles, and keying on
		// the version would make them overwrite each other on every refresh.
		.index('by_kind_and_tag', ['kind', 'tag'])
		.index('by_kind_and_checkedAt', ['kind', 'checkedAt']),

	// Operator-recorded backup plan for a self-hosted deployment. The Convex
	// backend runs in a container and cannot introspect the host's systemd
	// timer / cron entry (installed by `owlat backup-schedule enable`) or the
	// ./backups directory, so it CANNOT truthfully claim to have read the live
	// schedule. Instead this deployment-wide singleton records the operator's
	// own attestation of the daily-backup schedule plus any manual run they log
	// after running `scripts/backup.sh`. The Settings → Backups panel reads it
	// back and always shows the exact CLI commands to run on the host, so the
	// state here is honest ("recorded by you"), never a fabricated live reading.
	// Populated by apps/api/convex/maintenance/backups.ts. One row per deployment.
	backupState: defineTable({
		// Whether the operator confirms the daily backup schedule is installed
		// on the host. Drives the self-host onboarding "Set up backups" pointer
		// (SelfHostOnboardingBanner.vue), which hides once this is true.
		isScheduleEnabled: v.boolean(),
		// Last manual backup the operator logged after running scripts/backup.sh.
		lastRunAt: v.optional(v.number()),
		lastRunStatus: v.optional(successOrFailedValidator),
		// Audit: who last changed this record (auth user email) and when.
		updatedAt: v.number(),
		updatedBy: v.optional(v.string()),
	}),

	// Pluggable AI providers (bring-your-own-key) — PER-ORG SINGLETON (single-org
	// per deployment; at most one row). Records the admin's choice of AI backend
	// across TWO DECOUPLED PLANES:
	//
	//   • LANGUAGE plane (all text generation) — `languageProviderKind` selects a
	//     registered adapter (hosted OpenAI/Anthropic/Google/OpenRouter via an
	//     encrypted key, OR the local OpenAI-compatible adapter via
	//     `languageBaseUrl` and NO key). `modelFast`/`modelCapable` are the per-tier
	//     model ids.
	//   • EMBEDDING plane (knowledge graph / semantic search) — resolved
	//     INDEPENDENTLY. `embeddingProviderKind` defaults to `'local'` so retrieval
	//     works under any language choice; a hosted embedder (OpenAI) is an override
	//     carrying its own key envelope.
	//
	// SECRETS AT REST: the language key (and optional hosted-embedder key) are
	// stored ONLY as an AES-256-GCM envelope (secretCiphertext/Iv/AuthTag +
	// EnvelopeVersion), exactly like `externalMailAccounts`, encrypted in a `'use
	// node'` action with `lib/credentialCrypto`. All envelope columns are OPTIONAL
	// — a local provider needs no key. Queries NEVER return the envelope, only
	// `keyPreview` + a "configured" boolean. Decrypt happens only at call time
	// inside a Node action. Env `LLM_*` remains the deployment fallback when this
	// row is absent; a present row wins.
	//
	// `embeddingModelVersion` is the dimension guard: it is bumped whenever the
	// embedding model/provider changes so stale vectors are never silently mixed
	// with new-model vectors (callers re-index on a version change). Writes go
	// through the secure-by-default admin gate + `recordAuditLog`.
	aiProviderConfig: defineTable({
		// ── LANGUAGE plane ──
		languageProviderKind: languageProviderKindValidator,
		// Base-URL override — required for the local OpenAI-compatible adapter
		// (Ollama/vLLM/llama.cpp); unset for hosted providers using their default.
		languageBaseUrl: v.optional(v.string()),
		modelFast: v.string(),
		modelCapable: v.string(),
		// Language-provider API key envelope (absent for local, keyless providers).
		secretCiphertext: v.optional(v.string()),
		secretIv: v.optional(v.string()),
		secretAuthTag: v.optional(v.string()),
		secretEnvelopeVersion: v.optional(v.number()),
		// Non-secret masked preview of the language key (e.g. `sk-…a1b2`) for the UI.
		keyPreview: v.optional(v.string()),
		// ── EMBEDDING plane (resolved independently; local by default) ──
		embeddingProviderKind: embeddingProviderKindValidator,
		embeddingModel: v.optional(v.string()),
		// Dimension guard — bumped on any embedding model/provider change.
		embeddingModelVersion: v.number(),
		// Hosted-embedder API key envelope (only when embeddingProviderKind is hosted).
		embeddingSecretCiphertext: v.optional(v.string()),
		embeddingSecretIv: v.optional(v.string()),
		embeddingSecretAuthTag: v.optional(v.string()),
		embeddingSecretEnvelopeVersion: v.optional(v.number()),
		embeddingKeyPreview: v.optional(v.string()),
		// ── DECISION plane (the third plane; opt-in, and OPTIONAL IN EVERY COLUMN) ──
		// An install that never chose a decision provider stores none of these, and
		// `lib/decisionProvider.ts` then resolves DEFAULT_DECISION_KIND ('llm') —
		// the language-backed adapter, i.e. exactly the behaviour it had before this
		// plane existed. That is why nothing below is required and why no existing
		// row needs a migration: an upgrade changes nothing until an operator opens
		// the AI-provider page and enters their own key.
		decisionProviderKind: v.optional(decisionProviderKindValidator),
		// The single model id (this plane has no fast/capable tiers). Unset ⇒ the
		// adapter's pinned default — never an alias, so a vendor cannot move the
		// model underneath a threshold that decides whether we send mail.
		decisionModel: v.optional(v.string()),
		// API-origin override, for an operator fronting the vendor with a proxy.
		// Unset ⇒ the adapter's own origin.
		decisionBaseUrl: v.optional(v.string()),
		// The operator's master switch for the one fallback hop onto the language
		// plane when the decision plane fails. Unset ⇒ OFF: the hop re-routes onto
		// a model that costs 24 to 50 times more, on a path fed by strangers
		// sending us email, so it is never on by default.
		isDecisionFallbackEnabled: v.optional(v.boolean()),
		// Decision-provider API key envelope (absent for the language-backed
		// adapter, which borrows the language plane's key). Written and cleared in
		// lockstep with the preview below by `aiRouting/providerConfig._persistConfig`.
		decisionSecretCiphertext: v.optional(v.string()),
		decisionSecretIv: v.optional(v.string()),
		decisionSecretAuthTag: v.optional(v.string()),
		decisionSecretEnvelopeVersion: v.optional(v.number()),
		// Non-secret masked preview of the decision key for the UI.
		decisionKeyPreview: v.optional(v.string()),
		// Bumped by every write of the row (absent on rows written before it:
		// read as 0). The decision plane's cache, rung and claim compare it, not
		// `updatedAt`, which two saves in one millisecond share.
		configRevision: v.optional(v.number()),
		updatedAt: v.number(),
	}),
};
