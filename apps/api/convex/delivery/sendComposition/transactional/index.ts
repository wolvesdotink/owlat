/**
 * Send composition (module) — `transactional` composer.
 *
 * Owns subject + html personalization against `dataVariables`, and merges
 * the input's `attachmentRefs` into the envelope. Emits a `transformConfig`
 * carrying the unsubscribe + preference footer ONLY when the caller supplied
 * the pre-built URLs (template `showUnsubscribe` on + a resolvable contact);
 * otherwise returns `transformConfig: null` — transactional emails do not
 * receive view-in-browser, tracking pixel, or link wrapping.
 *
 * If product later decides transactional emails should carry tracking, the
 * change is a single composer file.
 */

import { SEED_PROBE_HEADER } from '@owlat/shared/seedPlacement';
import { buildFeedbackId } from '../feedbackId';
import { personalize, personalizeBody, withUnsubscribeLink } from '../personalization';
import type { TransformConfig } from '../transform';
import type { ComposerOutput, TransactionalComposeInput } from '../types';

export function composeTransactional(input: TransactionalComposeInput): ComposerOutput {
	const vars = input.dataVariables ?? {};
	const subject = personalize(input.template.subject, vars, { escape: 'header' });
	// The stored body carries the email's conditions and repeats as regions;
	// they resolve against this request's data, as its intake checked them,
	// before its tokens are filled.
	const bodyVars = withUnsubscribeLink(vars, input.unsubscribeUrl);
	const html = input.isComposed
		? personalize(input.template.htmlContent, bodyVars, { escape: 'html' })
		: personalizeBody(input.template.htmlContent, bodyVars, { escape: 'html' }, vars);

	// Gmail FBL: the stream token keeps transactional and automation spam
	// complaints in Postmaster buckets of their own, apart from `campaign` sends.
	const headers: Record<string, string> = {};
	// RFC 3834: machine-generated 1:1 mail is stamped Auto-Submitted so receiving
	// auto-responders (incl. another Owlat instance via isAutomatedMail) suppress
	// replies. `auto-generated` (the default) is for mail not produced in response
	// to a message — system/DOI/transactional and automation sends; an automatic
	// REPLY to a specific inbound message (the agent_reply path) sets
	// `autoSubmittedType: 'auto-replied'` per RFC 3834 §2. Both values are `!= no`,
	// so either keeps the message loop-safe.
	headers['Auto-Submitted'] = input.autoSubmittedType ?? 'auto-generated';
	if (input.organizationId) {
		const feedbackId = buildFeedbackId({
			streamType: input.feedbackStream ?? 'txn',
			organizationId: input.organizationId,
		});
		if (feedbackId) {
			headers['Feedback-ID'] = feedbackId;
		}
	}

	// Deliverability seed probe: the ONE header that distinguishes a scheduled
	// probe from the stream's ordinary mail. Opaque id, no recipient PII, and
	// only ever set by the scheduled-probe builder — a real recipient's envelope
	// never carries `seedProbeId`.
	if (input.seedProbeId) {
		headers[SEED_PROBE_HEADER] = input.seedProbeId;
	}

	// The footer needs BOTH the unsubscribe and preference URLs (matching the
	// transform's `if (unsubscribeUrl && preferenceUrl)` gate). The producer
	// only builds them when the template opts in via `showUnsubscribe`.
	let transformConfig: TransformConfig | null = null;
	if (input.unsubscribeUrl && input.preferenceUrl) {
		transformConfig = {
			unsubscribeUrl: input.unsubscribeUrl,
			preferenceUrl: input.preferenceUrl,
			...(input.footerLanguage ? { footerLanguage: input.footerLanguage } : {}),
			...(input.senderAddress ? { senderAddress: input.senderAddress } : {}),
		};
	}

	return {
		subject,
		html,
		headers,
		attachmentRefs: input.attachmentRefs ?? [],
		transformConfig,
	};
}
