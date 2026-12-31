/**
 * Audit-log action and resource catalog — single source of truth.
 *
 * The catalog below is the one list of action literals. The `schema/auth.ts`
 * `auditLogs.action` validator, the `lib/validators.ts` `auditActionValidator`
 * and the `lib/auditLog.ts` typed `recordAuditLog` signature all derive from
 * it: validators are derived, the schema imports them, the typed signature
 * uses the derived type. Adding an action is a one-place change.
 *
 * Dashboard activity-feed formatters (currently in
 * `analytics/dashboard.ts`) are intentionally NOT moved here — they cover
 * only 13 of the 58 actions and the central switch is short. Per-action
 * formatter modules can be introduced later if/when the formatter table
 * grows.
 */

import { literalUnion } from '../lib/literalUnion';

// ---------------------------------------------------------------------------
// Action catalog
// ---------------------------------------------------------------------------

const action = <L extends string>(literal: L) => literal;

export const AUDIT_ACTION_LITERALS = [
	// Campaign — lifecycle transitions all fire from
	// `campaigns/lifecycle.ts`.
	action('campaign.created'),
	action('campaign.updated'),
	action('campaign.deleted'),
	action('campaign.restored'),
	action('campaign.purged'),
	action('campaign.sent'),
	action('campaign.scheduled'),
	action('campaign.unscheduled'),
	action('campaign.cancelled'),
	action('campaign.send_started'),
	action('campaign.content_blocked'),
	action('campaign.flagged_for_review'),
	action('campaign.review_approved'),
	action('campaign.review_rejected'),
	action('campaign.send_cancelled'),
	action('campaign.send_paused'),
	action('campaign.send_resumed'),
	// AB test — sibling lifecycle, transitions fire from
	// `campaigns/abTestLifecycle.ts`.
	action('ab_test.enabled'),
	action('ab_test.testing_started'),
	action('ab_test.winner_declared'),
	action('ab_test.disabled'),
	// Contact
	action('contact.created'),
	action('contact.updated'),
	action('contact.deleted'),
	action('contact.imported'),
	// Irreversible merge: the source contact is hard-deleted into the target.
	action('contact.merged'),
	// Sunset policy. Every automatic transition the
	// sunset engine makes is audited, including the ones that only move a
	// contact onto the re-engagement track — a controller that changes a
	// recipient's fate silently is experienced as a bug.
	action('contact.sunset_reengagement'),
	action('contact.sunset_suppressed'),
	action('contact.sunset_resumed'),
	// Operator-driven, one action, and itself audited: the restore path out of
	// an automatic sunset suppression.
	action('contact.sunset_restored'),
	// Operator override toggled on/off for one contact.
	action('contact.sunset_exemption_changed'),
	// Per-topic (or deployment-wide) window/enabled tuning.
	action('contact.sunset_policy_updated'),
	// One aggregated row per sweep tick that suppressed (or refused to suppress)
	// anything. A per-contact row answers "why this address"; only this one can
	// answer "did the engine just act on a hundred people at once, and why".
	action('contact.sunset_sweep_summary'),
	// An operator vouching for the deployment's clock, which re-arms a sweep
	// that stalled because its own freshness stamps had aged past the tolerance.
	// The machine cannot tell "the clock jumped" from "nobody ran this for two
	// months", so a person says which it was — on the record.
	action('contact.sunset_clock_confirmed'),
	// DOI lifecycle admin-attest.
	action('doi.admin_attested'),
	// DOI lifecycle: a new consent episode opened over an earlier confirmation
	// that a global opt-out ended. Keeps the superseded confirmation on the
	// record.
	action('doi.reconfirmation_requested'),
	// Topic
	action('topic.created'),
	action('topic.updated'),
	action('topic.deleted'),
	// Email template — lifecycle transitions all fire from
	// `emailTemplates/lifecycle.ts`.
	action('email_template.created'),
	action('email_template.updated'),
	action('email_template.deleted'),
	action('email_template.restored'),
	action('email_template.purged'),
	action('email_template.published'),
	action('email_template.unpublished'),
	action('email_template.duplicated'),
	// Transactional email — sibling lifecycle, transitions fire from
	// `transactional/lifecycle.ts`.
	action('transactional_email.created'),
	action('transactional_email.updated'),
	action('transactional_email.published'),
	action('transactional_email.unpublished'),
	action('transactional_email.flagged_for_review'),
	action('transactional_email.approved'),
	action('transactional_email.rejected'),
	action('transactional_email.duplicated'),
	action('transactional_email.deleted'),
	// A template's own sender set or cleared (transactional/sender.ts).
	action('transactional_email.sender_updated'),
	// Saved block — row writes from `emailBlocks/module.ts`, plus the
	// terminal-failure callback from the saved-block rerender pool.
	action('email_block.created'),
	action('email_block.updated'),
	action('email_block.duplicated'),
	action('email_block.deleted'),
	action('email_block.rerender_failed'),
	// Automation — lifecycle transitions all fire from
	// `automations/lifecycle.ts`.
	action('automation.created'),
	action('automation.updated'),
	action('automation.deleted'),
	action('automation.restored'),
	action('automation.purged'),
	action('automation.activated'),
	action('automation.paused'),
	action('automation.resumed'),
	action('automation.reverted_to_draft'),
	// Settings + team
	action('settings.updated'),
	// An operator ended a workspace deletion before it completed, lifting its
	// write fence (workspaces/deletion/walker.ts `abort`).
	action('settings.workspace_deletion_aborted'),
	// Team Inbox response targets (SLA) saved: inbox/sla/policy.ts.
	action('settings.inbox_sla_updated'),
	action('settings.inbox_auto_close_updated'),
	// The instance's transactional sender set or cleared (transactional/sender.ts).
	action('settings.transactional_sender_updated'),
	// Transactional send caps saved (transactional/sendCapSettings.ts `update`).
	action('settings.transactional_send_caps_updated'),
	action('settings.relay_limits_updated'),
	action('settings.fallback_provider_updated'),
	// Pluggable AI providers — admin save of the per-org language/embedding
	// backend config (bring-your-own-key). Fired by aiProviderConfig.
	action('ai_provider_config.updated'),
	// The admin removed the stored config and its keys; AI falls back to the env.
	action('ai_provider_config.removed'),
	// AI routing policy saved (aiRouting/policy.ts `update`).
	action('ai_routing_policy.updated'),
	// A mailbox or the Team Inbox excluded from (or readmitted to) hosted
	// decision providers (decision/exclusion.ts).
	action('ai_decision_exclusion.updated'),
	// Embedding provenance: a legacy cohort
	// recorded or revoked (aiRouting/embeddingAttestations.ts), the re-embed
	// job's admin controls (aiRouting/embeddingReembedJobs.ts) and
	// the staged rebuild (aiRouting/embeddingRebuildState.ts).
	action('embedding_cohort.attested'),
	action('embedding_cohort.revoked'),
	action('embedding_reembed.started'),
	action('embedding_reembed.resumed'),
	action('embedding_reembed.cancelled'),
	action('embedding_space.staged'),
	action('embedding_space.activated'),
	action('embedding_space.rolled_back'),
	action('embedding_space.rebuild_cancelled'),
	action('team_member.invited'),
	action('team_member.removed'),
	action('team_member.role_changed'),
	// Admin recovery for the email-verification gate (auth/emailVerificationAdmin.ts):
	// an owner/admin marking a stranded member's email verified out-of-band, and an
	// admin re-sending the verification link. Both are org-scoped and role-gated.
	action('team_member.email_verified'),
	action('team_member.verification_resent'),
	// API + webhooks
	action('api_key.created'),
	action('api_key.revoked'),
	action('api_key.operation_run'),
	action('webhook.created'),
	action('webhook.updated'),
	action('webhook.secret_rotated'),
	action('webhook.deleted'),
	// Sending domain — lifecycle transitions all fire from
	// `domains/lifecycle.ts`.
	action('sending_domain.created'),
	action('sending_domain.registered'),
	action('sending_domain.registration_failed'),
	action('sending_domain.verified'),
	action('sending_domain.verification_failed'),
	action('sending_domain.regenerated'),
	action('sending_domain.dmarc_policy_changed'),
	// Send-only mode: who receives mail for the domain moved between Owlat and
	// the customer's existing provider. Its own literal rather than the generic
	// verification edge, because the status drop to `pending` it causes is a
	// deliberate operator change, not a DNS verification failure.
	action('sending_domain.receiving_mode_changed'),
	action('sending_domain.return_path_changed'),
	action('sending_domain.dkim_rotated'),
	// The optional second DKIM key (Ed25519) added to or removed from a domain.
	action('sending_domain.dkim_key_added'),
	action('sending_domain.dkim_key_removed'),
	// An admin says (or takes back) that a domain is set up at a relay that
	// cannot be asked: domains/relayConfirmation.ts.
	action('sending_domain.relay_confirmed'),
	action('sending_domain.relay_confirmation_removed'),
	action('sending_domain.deleted'),
	// Deliverability seed mailbox — the placement probe's operator-visible
	// hygiene trail (`analytics/seedPlacement.ts`). Advisory only.
	action('seed_mailbox.rotation_reminder'),
	action('seed_mailbox.rotation_acknowledged'),
	// Retiring a seed: the operator disconnects the mailbox (its placement
	// history stays, the stored password does not).
	action('seed_mailbox.disconnected'),
	// Yahoo Complaint Feedback Loop — the guided DKIM-domain enrollment
	// (`domains/yahooCfl.ts`). The reset is the sharp one: it clears the
	// submitted/enrolled dates and downgrades the yahoo cell's complaint
	// measurement to the unsubscribe-rate proxy, a weaker signal on a
	// relative rule rather than Yahoo's own absolute complaint feed.
	action('sending_domain.yahoo_cfl_changed'),
	// Tracking domain — its verified state changed (`domains/trackingDomains.ts`).
	// `verification_failed` is a verified domain's confirmed regression: new
	// sends stop rewriting links to it from then on.
	action('tracking_domain.verified'),
	action('tracking_domain.verification_failed'),
	// Blocklist
	action('blocklist.added'),
	action('blocklist.removed'),
	// A SEND PROVIDER's own suppression list put the address here, not a person
	// and not our own Send lifecycle: a Mandrill `reject` webhook while the
	// reference arm is live, or the one-off carry-over of that list at migration
	// time. Its own literal because `blocklist.added` carries
	// an operator's user id and this one cannot — the actor is a provider, and an
	// address suppressed here was never mailed by us at all, so nothing else in
	// the trail explains why it stopped being mailable.
	action('blocklist.provider_suppressed'),
	// One aggregated row per suppression carry-over IMPORT that changed
	// something. The per-address rows above answer "why
	// is this address suppressed"; only this one answers "did an import just
	// stop us mailing four thousand people at once, and from which provider's
	// list". A re-run that changes nothing writes none of these, exactly like
	// `contact.sunset_sweep_summary`.
	action('blocklist.provider_import_summary'),
	// Segment
	action('segment.created'),
	action('segment.updated'),
	action('segment.deleted'),
	// Abuse-status changes (any source — admin override, MTA circuit breaker,
	// reputation auto-enforcement).
	action('abuse_status_changed'),
	// Deliverability ramp — the AIMD controller applied a decision that CHANGED a
	// cell's durable ramp state: the own-MTA share moved, or a gate breach imposed
	// a fresh freeze and cooldown rung on a cell already sitting on the share
	// floor. Ordinary no-ops are not here; they are audited in `mixDecisions`,
	// which records EVERY evaluation.
	action('deliverability_ramp.decision_applied'),
	// Deliverability ramp — ONE CELL THREW and the tick carried on with the rest.
	// Its own literal rather than a detail on `decision_applied`: an evaluation
	// that failed reached no decision, may have left the cell half-applied, and is
	// the one event here that says the controller is not measuring a cell it
	// believes it is measuring.
	//
	// IT IS THE ONE ROW HERE THAT STORES A THROWN MESSAGE, where the plugin rows
	// below ban raw errors outright, and the difference is whose text it is: a
	// plugin error is third-party output that could carry a storage key, a prompt
	// or a secret, while this throw comes from the controller reading its OWN rows
	// in our own process. It is bounded on the way in (`RAMP_FAILURE_MESSAGE_MAX`)
	// so a cell that fails on every hourly tick cannot grow the table by whatever a
	// stack trace happened to carry.
	action('deliverability_ramp.cell_evaluation_failed'),
	// Deliverability ramp — an OPERATOR moved the ramp by hand. Separate
	// literals from `decision_applied` on purpose: an audit trail that presented a
	// person's pin as the controller's judgement would be actively misleading six
	// weeks later, when the only question anyone has is why a cell stopped moving.
	// `force_advanced` in particular is the one action here that can lose
	// reputation, and it is reachable only behind a typed, consequence-naming
	// confirmation.
	action('deliverability_ramp.cell_paused'),
	action('deliverability_ramp.cell_resumed'),
	action('deliverability_ramp.cell_pinned'),
	action('deliverability_ramp.cell_unpinned'),
	action('deliverability_ramp.force_advanced'),
	action('deliverability_ramp.phase_reset'),
	action('deliverability_ramp.preset_changed'),
	// The two acts that put a cell on the ramp and move it UP it. `cell_enrolled`
	// is the opt-in — before it the cell has no stored share and the shipped
	// boolean governs it — and `phase_promoted` is the ONLY way a phase ceiling
	// ever rises, which is why it is worth being able to find on its own.
	action('deliverability_ramp.cell_enrolled'),
	action('deliverability_ramp.phase_promoted'),
	// Postbox outbound state transitions (per recipient). Fired by the
	// Postbox outbound lifecycle module on every transition.
	action('postbox_outbound_transition'),
	// Postbox draft lifecycle — fired by the Mail draft lifecycle module
	// on every transition of `mailDrafts.state`.
	action('postbox_draft.send_initiated'),
	action('postbox_draft.sent'),
	action('postbox_draft.cancelled'),
	action('postbox_draft.from_revoked'),
	action('postbox_draft.agent_stopped'),
	action('postbox_draft.scan_blocked'),
	action('postbox_draft.seal_consent_required'),
	action('postbox_draft.mailbox_limit'),
	// Platform admin
	action('platform_admin.org_status_changed'),
	action('platform_admin.tier_override'),
	action('platform_admin.content_approved'),
	action('platform_admin.content_rejected'),
	action('platform_admin.waitlist_approved'),
	action('platform_admin.waitlist_rejected'),
	action('platform_admin.admin_added'),
	action('platform_admin.admin_removed'),
	// The one-shot roster bootstrap — the setup user's automatic grant and the
	// org owner's self-claim both land here (`details.via` tells them apart).
	action('platform_admin.bootstrap_granted'),
	// Conversation thread lifecycle — fired by the Conversation thread
	// module on inbound-driven reopen + human status/assignment changes +
	// the draft-status projection.
	action('thread.reopened_by_inbound'),
	action('thread.status_changed'),
	// The auto-close sweep resolved a quiet waiting thread (`inbox/autoClose.ts`).
	action('thread.auto_closed'),
	action('thread.auto_close_changed'),
	action('thread.assigned'),
	action('thread.unassigned'),
	action('thread.draft_status_changed'),
	action('thread.snoozed'),
	action('thread.unsnoozed'),
	action('thread.priority_changed'),
	// Inbound + agent
	action('inbound.received'),
	action('inbound.quarantined'),
	action('inbound.released'),
	action('inbound.retried'),
	action('inbound.draft_approved'),
	action('inbound.draft_rejected'),
	action('inbound.draft_edited'),
	action('inbound.draft_saved'),
	action('inbound.reply_sent'),
	action('inbound.auto_send_cancelled'),
	action('inbound.clarification_answered'),
	action('inbound.update_dismissed'),
	action('inbound.reply_requested'),
	action('inbound.reply_taken_over'),
	action('inbound.follow_up_sent'),
	action('inbound.follow_up_cancelled'),
	action('inbound.sender_blocked'),
	action('agent.config_updated'),
	action('agent.backfill_started'),
	action('agent.backfill_cancelled'),
	// Autonomy trust controls. Kill switch rows come from the retired one-click
	// stop (now the AI replies page's "Draft only", logged as
	// agent.config_updated) and stay readable; demotion-acknowledged clears a
	// per-sender auto-demotion incident alert (autonomy/outcome.ts).
	action('agent.kill_switch'),
	action('agent.demotion_acknowledged'),
	// Knowledge graph — the one-shot edge backfill kicked off by the first
	// false→true toggle of `ai.knowledge.autoLink`. See knowledge/edgeBackfill.ts.
	action('knowledge.edge_backfill_started'),
	action('knowledge.edge_backfill_cancelled'),
	// An owner/admin shared a restricted knowledge entry with members after
	// reviewing it (knowledge/sharing.ts).
	action('knowledge.entry_shared'),
	// Hosted plugin operations. The row's dedicated pluginId and organizationId
	// columns provide attribution; details remain a redacted scalar summary.
	action('plugin.action_completed'),
	action('plugin.action_failed'),
	action('plugin.action_denied'),
	// Tier-2 connected-app lifecycle. Fired from connectedApps/* on every
	// register/enable/disable/revoke/delete and secret rotation. Details carry a
	// redacted scalar summary (pluginId, capability count) — never the secret.
	action('connected_app.registered'),
	action('connected_app.enabled'),
	action('connected_app.disabled'),
	action('connected_app.revoked'),
	action('connected_app.deleted'),
	action('connected_app.secret_rotated'),
] as const;

/** Hosted operations safe to persist and display in plugin audit metadata. */
export const HOSTED_PLUGIN_OPERATION_LITERALS = [
	'agent.step',
	'automation.step',
	'autonomy.gate',
	'cron.run',
	'draft.strategy',
	'import.provider',
	'llm.generate',
	'storage.delete',
	'storage.get',
	'storage.list',
	'storage.set',
	// The sending-domain identity half of a bundled transport. Its own operation
	// rather than `transport.send`: it is a provider call this deployment makes
	// ABOUT a customer's domain, and recording it as a send would put identity
	// registrations into the row that means messages we sent.
	'transport.domain_identity',
	'transport.feedback',
	'transport.send',
	'webhook.publish',
	'worker.enqueue',
	'worker.run',
] as const;
export type HostedPluginOperationLiteral = (typeof HOSTED_PLUGIN_OPERATION_LITERALS)[number];

// ---------------------------------------------------------------------------
// Resource catalog
// ---------------------------------------------------------------------------

export const AUDIT_RESOURCE_LITERALS = [
	'campaign',
	'contact',
	'topic',
	'email_template',
	'transactional_email',
	'email_block',
	'automation',
	'settings',
	'ai_provider_config',
	'ai_routing_policy',
	'embedding_space',
	'team_member',
	'api_key',
	'webhook',
	'sending_domain',
	'tracking_domain',
	'seed_mailbox',
	'blocklist',
	'segment',
	'platform_admin',
	'instance_settings',
	'deliverability_ramp',
	'inbound_message',
	'agent_config',
	'autonomy_rule',
	'knowledge_config',
	'knowledge_entry',
	'mail_message',
	'conversation_thread',
	'plugin',
	'connected_app',
] as const;

// ---------------------------------------------------------------------------
// Convex validators — derived from the catalogs above, so every caller is
// narrowed to the catalog's literal union.
// ---------------------------------------------------------------------------

export const auditActionValidator = literalUnion(AUDIT_ACTION_LITERALS);

export const auditResourceValidator = literalUnion(AUDIT_RESOURCE_LITERALS);
