/**
 * Send composition (module) — `campaign` composer.
 *
 * Full envelope composition for kind: 'campaign'. Owns subject + html
 * personalization, List-Unsubscribe header assembly, and the transform
 * config (view-in-browser, tracking pixel, link-wrapping base, unsubscribe
 * + preference footer URLs).
 *
 * Topic and segment audiences get the same unsubscribe footer and the same
 * `List-Unsubscribe` header pair when the caller supplies them. Both are
 * contact-scoped: the footer copy names no topic, and the RFC 8058 one-click
 * endpoint removes the contact across all topics, so either is correct for a
 * computed segment. Only `List-Id` is topic-only (see below).
 */

import { SEED_PROBE_HEADER } from '@owlat/shared/seedPlacement';
import { buildFeedbackId } from '../feedbackId';
import {
	contactConditionValues,
	contactVariables,
	personalize,
	personalizeBody,
	withUnsubscribeLink,
} from '../personalization';
import { getTrackingPixelUrl } from '../trackingUrl';
import type { TransformConfig } from '../transform';
import type { CampaignComposeInput, ComposerOutput } from '../types';

export function composeCampaign(input: CampaignComposeInput): ComposerOutput {
	const variables = contactVariables(input.contactInfo);
	const subject = personalize(input.template.subject, variables, { escape: 'header' });
	const html = personalizeBody(
		input.template.htmlContent,
		withUnsubscribeLink(variables, input.unsubscribeUrl),
		{ escape: 'html' },
		contactConditionValues(input.contactInfo)
	);

	// Campaign mail is bulk, machine-generated marketing. RFC 2076 / Gmail &
	// Yahoo 2024 bulk-sender rules: stamp Precedence: bulk so receiving MTAs
	// and auto-responders treat it as bulk, and Auto-Submitted: auto-generated
	// (RFC 3834 §5) so auto-responders (incl. another Owlat instance via
	// isAutomatedMail) suppress replies and don't form loops.
	const headers: Record<string, string> = {
		Precedence: 'bulk',
		'Auto-Submitted': 'auto-generated',
	};
	// List-Unsubscribe is emitted for ALL audiences (topic AND segment) when the
	// caller supplies the pre-built header — the one-click endpoint removes by
	// contactId across every topic, so it is valid for computed segments too.
	if (input.listUnsubscribeHeader) {
		headers['List-Unsubscribe'] = input.listUnsubscribeHeader.listUnsubscribe;
		headers['List-Unsubscribe-Post'] = input.listUnsubscribeHeader.listUnsubscribePost;
	}
	// List-Id (RFC 2919): the stable mailing-list handle for a TOPIC campaign,
	// pre-built by the orchestrator (`getListIdHeader`) from the topic id/name +
	// sending domain. Segment campaigns supply none — a computed segment has no
	// single list identity to advertise. Emitted verbatim when supplied.
	if (input.listId) {
		headers['List-Id'] = input.listId;
	}

	// Gmail FBL: per-campaign granularity on the `campaign` stream. Emitted
	// whenever a stable sender anchor (organizationId) is available; the
	// campaignId lands in field 2 so complaints aggregate per campaign.
	if (input.organizationId) {
		const feedbackId = buildFeedbackId({
			streamType: 'campaign',
			organizationId: input.organizationId,
			campaignId: input.campaignId,
			audienceType: input.audienceType,
		});
		if (feedbackId) {
			headers['Feedback-ID'] = feedbackId;
		}
	}

	// Deliverability seed probe: the ONLY header that distinguishes a shadow
	// copy from the real send it mirrors. Opaque id, no recipient or campaign
	// PII, and only ever set by the seed shadow-copy builder — a real
	// recipient's envelope never carries `seedProbeId`.
	if (input.seedProbeId) {
		headers[SEED_PROBE_HEADER] = input.seedProbeId;
	}

	const transformConfig: TransformConfig = {};

	if (input.viewInBrowserUrl) {
		transformConfig.viewInBrowserUrl = input.viewInBrowserUrl;
	}

	if (input.unsubscribeUrl && input.preferenceUrl) {
		transformConfig.unsubscribeUrl = input.unsubscribeUrl;
		transformConfig.preferenceUrl = input.preferenceUrl;
		if (input.senderAddress) transformConfig.senderAddress = input.senderAddress;
	}

	// Labels the view-in-browser link and the footer's links; set only with one
	// of them, so it alone never sends the html through the transform.
	if (
		input.footerLanguage &&
		(transformConfig.viewInBrowserUrl || transformConfig.unsubscribeUrl)
	) {
		transformConfig.footerLanguage = input.footerLanguage;
	}

	// A seed shadow copy has no `emailSendId` (that is what keeps it out of
	// every denominator) but must still carry the tracking pixel and the
	// wrapped redirect links a subscriber's copy carries — those are exactly the
	// features spam filters weigh, so a probe without them measures a different
	// message. It therefore tracks under its OPAQUE PROBE ID, which the shipped
	// `/t/o` and `/t/c` handlers reject BY NAME via `isSeedProbeId` — note that
	// the generic `isValidConvexId` shape check does NOT reject it — so a probe
	// open or click can never enter a campaign's open/click rate.
	const trackingId = input.emailSendId ?? input.seedProbeId;
	if (trackingId && input.trackingBaseUrl) {
		transformConfig.trackingPixelUrl = getTrackingPixelUrl(input.trackingBaseUrl, trackingId);
		transformConfig.trackedLinkBase = {
			siteUrl: input.trackingBaseUrl,
			emailSendId: trackingId,
		};
	}

	const hasTransform = Object.keys(transformConfig).length > 0;

	return {
		subject,
		html,
		headers,
		attachmentRefs: [],
		transformConfig: hasTransform ? transformConfig : null,
	};
}
