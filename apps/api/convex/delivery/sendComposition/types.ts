/**
 * Send composition (module) — shared types and the discriminated input union.
 *
 * Mirrors the per-kind-module-with-registry pattern of Block module, Step
 * module, Contact activity module, Webhook event module, and Integration
 * import provider adapter module. The `kind` literal discriminates the
 * registry's compile-time `satisfies` check; adding a sixth kind is a
 * one-folder change.
 */

import type { Id } from '../../_generated/dataModel';
import type { FeedbackStreamType } from './feedbackId';
import type { FooterContent } from '@owlat/email-renderer/send-footer';
import type { TransformConfig } from './transform';
import type { ContactPropertyValue } from '../../lib/validators/contacts';

export type SendCompositionKind =
	| 'campaign'
	| 'transactional'
	| 'test'
	| 'archive_snapshot'
	| 'automation';

export type AttachmentRef = {
	filename: string;
	contentType?: string;
	url: string;
	// Set for a blob in this deployment's own storage (a Team inbox reply's
	// attachment): the worker reads the bytes directly instead of fetching `url`.
	storageId?: Id<'_storage'>;
};

/**
 * The rendered content every composer works from.
 *
 * `plainTextContent` is the template's pre-generated (or author-overridden)
 * text/plain body — see `schema/templates.ts`. It travels with the html so the
 * text part can carry the block document's real structure (headings, list
 * markers, `label (url)` links) instead of a regex strip of the html.
 * Producers that have no template row omit it and `composeForSend` derives the
 * text part from the html as before.
 */
export type SendTemplate = {
	subject: string;
	htmlContent: string;
	plainTextContent?: string;
};

export type ComposeOutput = {
	subject: string;
	html: string;
	/**
	 * Plain-text alternative (RFC 2046 §5.1.4), resolved by `composeForSend`:
	 * the template's `plainTextContent` (author override, else the body
	 * generated from the block document) when it has one, otherwise a strip of
	 * the *untracked* `html` above. Either way the producer passes this to the
	 * provider so the `text/plain` part is clean content — NOT a regex strip of
	 * the tracked HTML (which would carry `/t/c/` redirect links and is one
	 * tweak from leaking the tracking-pixel URL). Populated centrally in
	 * `composeForSend`, so per-kind composers do not set it.
	 */
	text: string;
	headers: Record<string, string>;
	attachmentRefs: AttachmentRef[];
	transformConfig: TransformConfig | null;
};

/**
 * The per-kind composer return shape: everything in `ComposeOutput` except the
 * `text` alternative. `composeForSend` derives `text` from the untracked `html`
 * centrally, so individual composers never produce it.
 */
export type ComposerOutput = Omit<ComposeOutput, 'text'>;

/**
 * Contact-info inputs accepted by composers that personalize against a
 * contact (campaign, test, automation). Index signature is required so the
 * shape is assignable to `Record<string, unknown>` — `personalize` accepts
 * arbitrary variable keys. A contact's own properties go into `properties`,
 * where they cannot replace a built-in field.
 */
export type ContactInfo = {
	contactId?: Id<'contacts'>;
	email: string;
	firstName?: string;
	lastName?: string;
	properties?: readonly ContactPropertyValue[];
	[key: string]: unknown;
};

/**
 * Campaign composer input. The unsubscribe / preference / List-Unsubscribe
 * URL fields are pre-built by the caller — they require HMAC (Node-only) so
 * the producer builds them once before composing. The composer slots them
 * into the headers and transformConfig.
 */
export type CampaignComposeInput = {
	kind: 'campaign';
	template: SendTemplate;
	contactInfo: ContactInfo;
	audienceType?: 'topic' | 'segment';
	emailSendId?: Id<'emailSends'>;
	// Gmail FBL granularity — when both are present the campaign composer emits
	// a `Feedback-ID` header (`campaign:<campaignId>:<audienceType>:<senderId>`)
	// so spam complaints aggregate per campaign in Postmaster Tools. The
	// `organizationId` anchors a stable SenderId across the whole mail stream.
	campaignId?: Id<'campaigns'>;
	// The BetterAuth org id (a string, single-org-per-deployment). Anchors the
	// stable Feedback-ID SenderId; not a Convex table id.
	organizationId?: string;
	// Pre-built URLs (caller owns HMAC)
	unsubscribeUrl?: string;
	preferenceUrl?: string;
	// The footer's language (the body's) and the sender's postal address; both
	// render only when the footer does. See `sendFooter.ts`.
	footerLanguage?: string;
	senderAddress?: string;
	// The campaign's Gmail promotion, added to the head of the finished html.
	gmailPromotionMarkup?: string;
	listUnsubscribeHeader?: {
		listUnsubscribe: string;
		listUnsubscribePost: string;
	};
	// Pre-built RFC 2919 `List-Id` header value for a topic campaign (e.g.
	// `"Topic Name" <topic-<id>.<sending-domain>>`). Built by the orchestrator
	// from the campaign's topic + sending domain via `getListIdHeader`; the
	// composer slots it verbatim into `headers['List-Id']`. Omitted for segment
	// audiences (no single topic to identify) and any campaign without it.
	listId?: string;
	// Tracking
	trackingBaseUrl?: string;
	viewInBrowserUrl?: string;
	// Deliverability seed probe id. Present ONLY on a shadow copy addressed to
	// an operator-owned seed mailbox; the composer stamps it as
	// `X-Owlat-Seed-Probe` so the IMAP poller can find the message again. The
	// value is opaque (no recipient/campaign PII), and a shadow copy carries no
	// `emailSendId`/`contactId`, so it can never reach a real recipient.
	seedProbeId?: string;
};

export type TransactionalComposeInput = {
	kind: 'transactional';
	template: SendTemplate;
	dataVariables?: Record<string, unknown>;
	// The template is an email composed before (an automation step, a reply, a
	// test send), with a contact's values in it. Its regions are resolved, so
	// anything that still looks like a region marker came from such a value.
	isComposed?: boolean;
	attachmentRefs?: AttachmentRef[];
	// RFC 3834 Auto-Submitted classification. The transactional composer is the
	// collapse point for several 1:1 producers (system/DOI mail, automation
	// steps, and agent 1:1 replies). `auto-generated` (the default when omitted)
	// is for mail NOT produced in response to a specific message; an automatic
	// REPLY to a specific inbound message (the agent_reply path) must instead
	// stamp `auto-replied` (RFC 3834 §2 + §5). Either value is `!= no`, so both
	// stay loop-safe under `isAutomatedMail`. Threaded from the producer rather
	// than hardcoded by kind because all of these collapse to this one composer.
	autoSubmittedType?: 'auto-generated' | 'auto-replied';
	// Pre-built unsubscribe + preference footer URLs (caller owns HMAC). Set
	// only when the template's `showUnsubscribe` flag is on and the send has a
	// resolvable contact; the composer slots them into the transform config so
	// the worker appends the unsubscribe footer. Omitted → no footer (default).
	unsubscribeUrl?: string;
	preferenceUrl?: string;
	// The footer's language (the body's) and the sender's postal address; both
	// render only when the footer does. See `sendFooter.ts`.
	footerLanguage?: string;
	senderAddress?: string;
	// Gmail FBL granularity — when present the transactional composer emits a
	// `Feedback-ID` header on `feedbackStream`, so its spam complaints aggregate
	// apart from the `campaign` stream's.
	// The BetterAuth org id (a string) anchors the stable SenderId.
	organizationId?: string;
	// `automation` for an automation step, which shares this composer; `txn`
	// when omitted.
	feedbackStream?: Exclude<FeedbackStreamType, 'campaign'>;
	// Deliverability seed probe id. Present ONLY on a scheduled probe addressed
	// to an operator-owned seed mailbox (`delivery/seedScheduledProbe.ts`); the
	// composer stamps it as `X-Owlat-Seed-Probe` so the IMAP poller can find the
	// message again. Same opaque value and same header as the campaign shadow
	// copy's — one join key for one poller, not a second one per stream.
	seedProbeId?: string;
};

export type TestComposeInput = {
	kind: 'test';
	template: SendTemplate;
	sampleContact: Record<string, unknown>;
	// What stands in for the custom properties the sample contact has no value
	// for. Text only: a condition is decided on the sample contact, since a real
	// send knows no custom property there either.
	propertyPlaceholders?: readonly ContactPropertyValue[];
	// A marketing preview carries the footer and the one-click header pair a
	// real send carries, with links that change nothing (see
	// `delivery/testPreviewLinks.ts`). Omitted for a transactional or block
	// preview, which goes out without either.
	footer?: FooterContent;
	/** As on the campaign variant: a test shows what recipients get. */
	gmailPromotionMarkup?: string;
	listUnsubscribeHeader?: {
		listUnsubscribe: string;
		listUnsubscribePost: string;
	};
};

export type ArchiveSnapshotComposeInput = {
	kind: 'archive_snapshot';
	template: SendTemplate;
};

export type AutomationComposeInput = {
	kind: 'automation';
	template: SendTemplate;
	contactInfo: ContactInfo;
	// Pre-built List-Unsubscribe header (caller owns HMAC). Omitted → no header.
	// The automation step itself passes none: the worker adds the pair (and the
	// footer) to the delivered envelope.
	listUnsubscribeHeader?: {
		listUnsubscribe: string;
		listUnsubscribePost: string;
	};
};

export type ComposeInput =
	| CampaignComposeInput
	| TransactionalComposeInput
	| TestComposeInput
	| ArchiveSnapshotComposeInput
	| AutomationComposeInput;

export type ComposeInputForKind<K extends SendCompositionKind> = Extract<ComposeInput, { kind: K }>;
