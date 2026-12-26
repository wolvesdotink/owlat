import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import { softDeleteFields } from '../lib/validators/softDelete';
import {
	dataVariablesRecord,
	dataVariableExamplesValidator,
	dataVariablesSchemaValidator,
	emailTemplateTypeValidator,
} from '../lib/convexValidators';
import { sendStatusValidator } from '../lib/literalValidators';
import { sendTrackingFields } from '../lib/validators/send';
import { htmlRenderStateValidator } from '../lib/validators/templates';

/**
 * Email template + send tables — media assets, marketing/transactional templates,
 * reusable blocks, version snapshots, share links, and per-recipient
 * transactional sends.
 *
 * Cascade: a deleted `emailTemplates` row sits in Recently deleted with its
 * `emailTemplateVersions` rows for 30 days; the purge deletes both
 * (`emailTemplates/deletion.ts`, the single delete site).
 *
 * Spread into `defineSchema()` from schema.ts via `...templateTables`.
 */
export const templateTables = {
	// Media Assets - persistent media library for uploaded images
	mediaAssets: defineTable({
		storageId: v.id('_storage'),
		filename: v.string(),
		mimeType: v.string(),
		fileSize: v.number(),
		width: v.optional(v.number()),
		height: v.optional(v.number()),
		url: v.string(),
		// The PNG or JPEG of a picture some mail apps do not show (SVG, WebP),
		// which emails use in place of the file. On this row and not one of its
		// own, so it shares the picture's name, access and deletion.
		emailCopy: v.optional(
			v.object({
				storageId: v.id('_storage'),
				url: v.string(),
				mimeType: v.string(),
				fileSize: v.number(),
				width: v.number(),
				height: v.number(),
			})
		),
		alt: v.optional(v.string()),
		tags: v.optional(v.array(v.string())),
		uploadedBy: v.string(),
		searchableText: v.optional(v.string()),
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index('by_created_at', ['createdAt'])
		.index('by_storage_id', ['storageId'])
		.searchIndex('search_media', {
			searchField: 'searchableText',
			filterFields: [],
		}),

	// Email Templates - reusable email designs for campaigns and transactional emails
	emailTemplates: defineTable({
		name: v.string(),
		subject: v.string(),
		previewText: v.optional(v.string()), // Preview text shown in inbox
		// Whether the email goes out without dark-mode styles. Absent: as the
		// brand kit says (`instanceSettings.brandKit.isLightOnly`).
		isLightOnly: v.optional(v.boolean()),
		content: v.string(), // JSON string for editor state
		htmlContent: v.optional(v.string()), // Rendered HTML for sending
		// text/plain alternative shipped beside `htmlContent` (RFC 2046 §5.1.4).
		// Pre-generated from `content` at save time by the same renderer that
		// produces `htmlContent`, so the send path never re-walks the blocks.
		plainTextContent: v.optional(v.string()),
		// The author's hand-written text/plain body. When set it IS
		// `plainTextContent`; when absent the generated body is used. Kept as its
		// own column so the editor can tell "overridden" from "generated" and
		// offer a revert.
		plainTextOverride: v.optional(v.string()),
		// Hand-written text/plain bodies of languages that are not the default,
		// by language code. `plainTextOverride` belongs to the default language
		// alone, so a change of default moves it here and brings the new
		// default's back (`setDefaultLanguagePatch`). Never sent from here.
		parkedPlainText: v.optional(v.record(v.string(), v.string())),
		type: emailTemplateTypeValidator,
		status: v.union(v.literal('draft'), v.literal('published')),
		publishedAt: v.optional(v.number()),
		// For transactional emails: whether to show unsubscribe link
		showUnsubscribe: v.optional(v.boolean()),
		// Multi-language support
		// Default language for this email (e.g., "en", "de", "fr")
		defaultLanguage: v.optional(v.string()),
		// Available translation language codes (e.g., ["en", "de", "fr"])
		supportedLanguages: v.optional(v.array(v.string())),
		// Translations keyed by language code (JSON string)
		// Structure: { "de": { "subject": "...", "previewText": "...", "blocks": {...} }, ... }
		// Default language content is stored in main subject/previewText/content fields
		translations: v.optional(v.string()),
		// Pre-rendered HTML translations keyed by language code (JSON string)
		// Structure: { "de": { "htmlContent": "...", "subject": "..." }, ... }
		// Published when template is published with translations
		htmlTranslations: v.optional(v.string()),
		// IDs of saved blocks currently linked in this template's content
		linkedBlockIds: v.optional(v.array(v.string())),
		// Denormalized search field: "name subject" for full-text search
		searchableText: v.optional(v.string()),
		// `name` folded for the list's name sort (emailTemplates/listing.ts
		// `templateNameSortKey`): an index on `name` itself orders by code
		// point, so "Zebra" would sort before "apple". Written with `name`;
		// absent on older rows until `0077_backfill_template_name_sort_key` fills it.
		nameSortKey: v.optional(v.string()),
		// Schema version for `content` (EditorBlock[]). Bump on block shape change.
		contentBlockVersion: v.optional(v.number()),
		// Editor-content revision: advanced by every write to the fields an
		// editor save derives its payload from, so a save built on an older
		// revision is refused (lib/contentRevision.ts). Absent = 0.
		contentRevision: v.optional(v.number()),
		// Renderer engine version that produced `htmlContent`. Bump when rendering output changes materially.
		rendererVersion: v.optional(v.number()),
		// Saved-block rerender state.
		htmlRenderState: v.optional(htmlRenderStateValidator),
		// Marks rows inserted by /seed/demo so they can be wiped on reset.
		seedTag: v.optional(v.string()),
		// Recently deleted (lib/softDelete.ts): a deleted template keeps its row
		// and version history until the 30-day purge (emailTemplates/deletion.ts).
		...softDeleteFields,
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index('by_status', ['status'])
		// Browse indexes for the Listing engine. `deletedAt` leads so a live read
		// pins it to undefined inside the range (Recently deleted rows are never
		// read), and the Recently deleted list and purge read `[0, cutoff)` from
		// the same index. updatedAt is the default browse order; the compound
		// serves type-filtered browse and the per-type counts index-natively.
		// The created and name pairs serve the list's other sorts the same way,
		// so every sort pages in order on the server, filtered by type or not.
		.index('by_deleted_at_and_updated_at', ['deletedAt', 'updatedAt'])
		.index('by_deleted_at_and_type_and_updated_at', ['deletedAt', 'type', 'updatedAt'])
		.index('by_deleted_at_and_created_at', ['deletedAt', 'createdAt'])
		.index('by_deleted_at_and_type_and_created_at', ['deletedAt', 'type', 'createdAt'])
		.index('by_deleted_at_and_name_sort_key', ['deletedAt', 'nameSortKey'])
		.index('by_deleted_at_and_type_and_name_sort_key', ['deletedAt', 'type', 'nameSortKey'])
		.searchIndex('search_templates', {
			searchField: 'searchableText',
			filterFields: ['type', 'status', 'deletedAt'],
		}),

	// Email Template Versions - persisted snapshot history for one template.
	// The editor's undo stack is session-scoped (packages/email-builder
	// `useHistory`); these rows survive the tab. Written only by
	// `emailTemplates/versions.ts`, capped at VERSION_HISTORY_LIMIT per
	// template (oldest evicted), kept while the template is in Recently deleted
	// and purged with it by `emailTemplates/deletion.ts`.
	emailTemplateVersions: defineTable({
		templateId: v.id('emailTemplates'),
		// What produced the snapshot: an editor save, a publish, a campaign
		// send firing against this template, or a co-editing conflict (the
		// shared draft just before someone's change to a block was replaced,
		// emailCoediting/sessions.ts).
		trigger: v.union(
			v.literal('save'),
			v.literal('publish'),
			v.literal('send'),
			v.literal('conflict')
		),
		// SNAPSHOT — the template's editor state at capture time. Never updated;
		// rewriting one would falsify the record of what was published/sent.
		content: v.string(), // JSON string for editor state (EditorBlock[])
		name: v.string(),
		subject: v.string(),
		previewText: v.optional(v.string()),
		isLightOnly: v.optional(v.boolean()),
		// Schema version for `content` (EditorBlock[]), copied from the template.
		contentBlockVersion: v.optional(v.number()),
		// UTF-8 byte length of `content`, so the history panel can show a size
		// without shipping every snapshot body to the client.
		contentBytes: v.number(),
		// Fingerprint of name+subject+content; a capture whose fingerprint AND
		// trigger match the previous snapshot is skipped instead of stored twice.
		contentHash: v.string(),
		// BetterAuth user id, or a `system:*` sentinel for scheduler-fired sends.
		createdBy: v.string(),
		createdAt: v.number(),
		// `send` rows only: when the newest send of exactly this snapshot
		// started. A repeated send of unchanged content is deduplicated into
		// the existing row and moves this forward; the snapshot fields above
		// stay as captured. Absent means the send at `createdAt` was the last.
		lastSentAt: v.optional(v.number()),
	})
		.index('by_template_and_created_at', ['templateId', 'createdAt'])
		// The newest snapshot of one trigger, for the review step's "changed
		// since the last send" without reading the rest of the history.
		.index('by_template_and_trigger_and_created_at', ['templateId', 'trigger', 'createdAt']),

	// Email Blocks - reusable content blocks for email templates
	emailBlocks: defineTable({
		name: v.string(),
		description: v.optional(v.string()),
		content: v.string(), // JSON string for block content
		usageCount: v.number(), // Number of times this block has been used
		seedTag: v.optional(v.string()),
		createdAt: v.number(),
		updatedAt: v.number(),
	}),

	// Share Links - expiring preview links for email templates
	shareLinks: defineTable({
		// Polymorphic FK: targetType discriminates which of the two id fields is set.
		// Mutations MUST set targetType and enforce the xor invariant at write time.
		targetType: v.union(v.literal('emailTemplate'), v.literal('transactionalEmail')),
		emailTemplateId: v.optional(v.id('emailTemplates')),
		transactionalEmailId: v.optional(v.id('transactionalEmails')),
		token: v.string(), // nanoid(24)
		htmlContent: v.string(), // Snapshot at creation time
		// Renderer engine version that produced `htmlContent`; needed when the renderer changes.
		rendererVersion: v.optional(v.number()),
		subject: v.string(),
		previewText: v.optional(v.string()),
		expiresAt: v.number(), // createdAt + 48h
		createdBy: v.string(), // BetterAuth user ID
		revokedAt: v.optional(v.number()),
		createdAt: v.number(),
	})
		.index('by_token', ['token'])
		.index('by_email_template', ['emailTemplateId'])
		.index('by_transactional_email', ['transactionalEmailId']),

	// Transactional Emails - API-triggered email templates with variable support
	transactionalEmails: defineTable({
		name: v.string(),
		slug: v.string(), // Unique identifier, used for API identification
		subject: v.string(),
		previewText: v.optional(v.string()), // Preview text shown in inbox, as on `emailTemplates`
		isLightOnly: v.optional(v.boolean()), // Without dark-mode styles, as on `emailTemplates`
		content: v.string(), // JSON string for editor state
		htmlContent: v.optional(v.string()), // Rendered HTML for sending
		// text/plain alternative + author override, exactly as on `emailTemplates`.
		plainTextContent: v.optional(v.string()),
		plainTextOverride: v.optional(v.string()),
		// JSON schema defining expected data variables
		// Example: { "orderNumber": "string", "totalAmount": "number" }
		dataVariablesSchema: v.optional(dataVariablesSchemaValidator),
		// Variables a caller may leave out: they render empty, or as their
		// fallback. A variable not listed here that the content uses without a
		// fallback must be supplied (`transactional/dispatchContent.ts`).
		optionalDataVariables: v.optional(v.array(v.string())),
		// Sample values per variable for the editor preview and test sends, never
		// used by a real send (`@owlat/shared/dataVariableExamples`).
		dataVariableExamples: v.optional(dataVariableExamplesValidator),
		// Sends of this template are not held to the per-recipient cap (one fixed
		// internal address, such as a shop's new-order notification). The per-key
		// daily cap still applies.
		isRecipientCapExempt: v.optional(v.boolean()),
		status: v.union(
			v.literal('draft'),
			v.literal('published'),
			v.literal('pending_review') // Held for admin approval (content scan flagged as suspicious)
		),
		publishedAt: v.optional(v.number()),
		// Whether to show unsubscribe link in the email (default: false for transactional)
		showUnsubscribe: v.optional(v.boolean()),
		// This template's own sender, ahead of the transactional sender and the
		// default sender. Unset uses the transactional sender. Written only by
		// `transactional/sender.ts`, which refuses an unverified domain.
		fromName: v.optional(v.string()),
		fromEmail: v.optional(v.string()),
		// Multi-language support (same as emailTemplates)
		// Default language for this email (e.g., "en", "de", "fr")
		defaultLanguage: v.optional(v.string()),
		// Available translation language codes (e.g., ["en", "de", "fr"])
		supportedLanguages: v.optional(v.array(v.string())),
		// Translations keyed by language code (JSON string)
		// Structure: { "de": { "subject": "...", "previewText": "...", "blocks": {...} }, ... }
		// Default language content is stored in main subject/previewText/content fields
		translations: v.optional(v.string()),
		// Pre-rendered HTML translations keyed by language code (JSON string)
		// Structure: { "de": { "htmlContent": "...", "subject": "..." }, ... }
		// Published when template is published with translations
		htmlTranslations: v.optional(v.string()),
		// IDs of saved blocks currently linked in this email's content
		linkedBlockIds: v.optional(v.array(v.string())),
		// File attachments stored as JSON string
		// Structure: [{ id, filename, storageId, url, contentType, fileSize, mediaAssetId? }]
		attachments: v.optional(v.string()),
		// Denormalized search field: "name subject slug" for full-text search
		searchableText: v.optional(v.string()),
		// Schema version for `content` (EditorBlock[]). Bump on block shape change.
		contentBlockVersion: v.optional(v.number()),
		// Editor-content revision: advanced by every write to the fields an
		// editor save derives its payload from, so a save built on an older
		// revision is refused (lib/contentRevision.ts). Absent = 0.
		contentRevision: v.optional(v.number()),
		// Renderer engine version that produced `htmlContent`. Bump when rendering output changes materially.
		rendererVersion: v.optional(v.number()),
		// Schema version for `attachments` JSON. Bump on shape change.
		attachmentsVersion: v.optional(v.number()),
		// Schema version for `translations` / `htmlTranslations` JSON. Bump on shape change.
		translationsVersion: v.optional(v.number()),
		// AGGREGATED [transactionalTemplateSends] — total transactional sends
		// enqueued against this template. Bumped atomically with the
		// `transactionalSends` insert in `transactional/dispatch.ts`. The list
		// page reads this directly instead of N+1 scanning `transactionalSends`
		// per template.
		sendCount: v.optional(v.number()),
		// Saved-block rerender state.
		htmlRenderState: v.optional(htmlRenderStateValidator),
		// Marks rows inserted by /seed/demo so they can be wiped on reset.
		seedTag: v.optional(v.string()),
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index('by_slug', ['slug'])
		.index('by_status', ['status'])
		.index('by_updated_at', ['updatedAt'])
		.searchIndex('search_transactional', {
			searchField: 'searchableText',
			filterFields: [],
		}),

	// Transactional Sends - tracks individual non-campaign email sends and their
	// status. Generalized beyond strictly transactional sends: `kind`
	// discriminates the non-campaign sources (transactional API, automation
	// step, agent approved-reply, team follow-up) so all of them flow through the same Send
	// lifecycle (blocklist on hard bounce, sendingReputation denominator, etc.).
	// SendRef stays two-armed (campaign | transactional); this row's `kind`
	// distinguishes the non-campaign sources downstream.
	transactionalSends: defineTable({
		// Which non-campaign source produced this Send. `transactional` is the
		// public transactional API; `automation` is an automation email step;
		// `agent_reply` is an approved agent-drafted inbox reply; `team_reply` is
		// a person's follow-up on an already-answered Team inbox thread; `test` is a
		// member-only preview that needs a durable Send for governed MTA re-entry
		// but is excluded from customer analytics and suppression effects.
		kind: v.union(
			v.literal('transactional'),
			v.literal('automation'),
			v.literal('agent_reply'),
			v.literal('team_reply'),
			v.literal('test')
		),
		// Set for `kind: 'transactional'` (the template-backed API send). Optional
		// because automation/agent sends carry their own provenance + pre-rendered
		// subject/html instead of a template id.
		transactionalEmailId: v.optional(v.id('transactionalEmails')),
		// Provenance for `kind: 'automation'` — the owning automation.
		automationId: v.optional(v.id('automations')),
		// Intake idempotency key for `kind: 'automation'`: the step run that
		// produced this Send. A retried or recovered email step re-enters the
		// intake with the same step run, and the intake returns the existing row
		// instead of inserting a second Send. Absent on rows written before the
		// key existed.
		automationStepRunId: v.optional(v.id('automationStepRuns')),
		// Provenance for `kind: 'agent_reply'` — the inbound message being replied
		// to. The Send completion module drives that inbound message to
		// `sent`/`failed` once the worker outcome lands.
		inboundMessageId: v.optional(v.id('inboundMessages')),
		// Provenance for `kind: 'team_reply'` — the follow-up it carries. The Send
		// lifecycle drives that follow-up to `sent`/`failed` (inbox/followUps.ts).
		followUpId: v.optional(v.id('inboxFollowUps')),
		// Pre-rendered subject for automation/agent sends (which have no template
		// id to read it from). Surfaces in the email_sent contact-activity row.
		subject: v.optional(v.string()),
		// Recipient information
		email: v.string(), // Recipient email address
		contactId: v.optional(v.id('contacts')), // Optional link to contact if they exist
		// The From address a template API send resolved at intake. Reputation
		// feedback for the Send is booked against this address's domain, so a
		// transactional subdomain keeps its own record. Absent on other kinds.
		fromEmail: v.optional(v.string()),
		// Resolved recipient language for this send. Populated at intake by
		// the Transactional send intake (module) from the request → contact →
		// template-default fallback chain. Stored on the row so
		// analytics queries see it, not only the API response.
		language: v.optional(v.string()),
		// Data variables that were used for this send. Removed by the retention
		// sweep once the send is done (`transactional/sendDataRetention.ts`).
		dataVariables: v.optional(dataVariablesRecord),
		// What the retention sweep keeps of `dataVariables`: the names, so the
		// send page can still say what the caller supplied.
		dataVariableNames: v.optional(v.array(v.string())),
		// When the retention sweep passed this row. Absent until then, which is
		// what its index walks.
		dataVariablesRedactedAt: v.optional(v.number()),
		// Provider information
		providerMessageId: v.optional(v.string()), // Message ID from email provider (Resend)
		// Highest accepted MTA pre-network routing handoff enqueued for this Send.
		mtaRoutingReentryAttempt: v.optional(v.number()),
		// Current status of this email send. Transactional sends
		// now pre-create in `queued` (symmetric with campaign sends) so the
		// worker-completion path goes through the Send lifecycle for both
		// kinds; `failed` rows persist once the worker errors.
		status: sendStatusValidator,
		// When the row was queued. Optional here, required on `emailSends`.
		queuedAt: v.optional(v.number()),
		// sentAt … deletedBy: the tracking columns shared with emailSends.
		...sendTrackingFields,
		// Storage IDs of attachment blobs, captured at queue time and cleaned
		// up via the `attachment_cleanup` sendLifecycle effect on terminal
		// worker outcomes (sent / failed).
		attachmentStorageIds: v.optional(v.array(v.string())),
	})
		.index('by_transactional_email', ['transactionalEmailId'])
		// The data-variable retention sweep: template sends it has not passed yet,
		// oldest first.
		.index('by_kind_data_variables_redacted', ['kind', 'dataVariablesRedactedAt'])
		// The public send list (`transactional/sendList.ts`): live sends of one
		// kind, newest first, alone or by recipient, status or both. `deletedAt`
		// leads with the kind so an erased send never takes a place in a page, and
		// each filter is one range, so a page reads no row it then drops.
		.index('by_kind_deleted', ['kind', 'deletedAt'])
		.index('by_kind_deleted_email', ['kind', 'deletedAt', 'email'])
		.index('by_kind_deleted_status', ['kind', 'deletedAt', 'status'])
		.index('by_kind_deleted_email_status', ['kind', 'deletedAt', 'email', 'status'])
		// The "Outgoing mail" page (`delivery/outgoing.ts`): live sends newest first,
		// all of them or one status, so a page reads no erased row.
		.index('by_deleted_at', ['deletedAt'])
		.index('by_deleted_at_and_status', ['deletedAt', 'status'])
		.index('by_contact', ['contactId'])
		.index('by_provider_message_id', ['providerMessageId'])
		// Answers "does this inbound message already have a send?" as a point
		// lookup. The stuck-approved reconciler used to infer that from a bounded
		// scan of all queued sends, which unrelated volume could starve.
		.index('by_inbound_message_status', ['inboundMessageId', 'status'])
		// Thread brief erasure: every Send that answered a received message, in creation order.
		.index('by_inbound_message', ['inboundMessageId'])
		// Thread brief erasure: every Send of a team follow-up, in creation order.
		.index('by_follow_up', ['followUpId'])
		// Point lookup for the automation intake's step-run idempotency key.
		.index('by_automation_step_run', ['automationStepRunId'])
		// The lost-send sweep (`delivery/stuckSendSweep.ts`); see `emailSends`.
		.index('by_status_provider_first_attempt', ['status', 'providerMessageId', 'firstAttemptAt'])
		// The sweep's no-feedback pass: queued Sends by first attempt, whatever
		// their provider id, of which it ends only the ones holding one.
		.index('by_status_first_attempt', ['status', 'firstAttemptAt']),
};
