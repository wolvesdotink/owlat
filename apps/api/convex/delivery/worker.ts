'use node';

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalAction } from '../_generated/server';
import {
	getUnsubscribeUrl,
	getListUnsubscribeHeader,
	getSeedProbeListUnsubscribeHeader,
	getSeedProbeFooterUrls,
} from './unsubscribe';
import { getPreferenceUrl } from './preferences';
import { transformHtml } from './sendComposition/transform';
import type { FooterUrls } from '@owlat/email-renderer/send-footer';
import { composeForSend, type CampaignComposeInput, type ComposeInput } from './sendComposition';
import { resolveAttachments } from './attachmentFetch';
import { assertMarketingOneClickHeaders, type EmailPurpose } from './marketingCompliance';
import {
	dispatchGovernedEmail,
	governedIdempotencyKey,
	type DispatchRef,
} from './governedDispatch';
import { armForTransportLabel } from './sendAssignments';
import {
	envelopeInputValidator,
	isSeedShadowEnvelope,
	retryStateValidator,
	type WorkerEnvelopeInput,
} from './workerEnvelope';
import { sendWorkerOutcomeValidator, type SendWorkerOutcome } from './workerOutcome';
import {
	marketingDispatchRecipient,
	refusedOutcome,
	sendingHoldOutcome,
	transactionalDispatchRecipient,
	type MarketingDispatchVerdict,
} from './marketingDispatchGate';

/**
 * Email Worker Action for Workpool-based Email Sending
 *
 * This module provides:
 * - sendSingleEmail: Internal action that sends one email via provider
 *
 * The workpool completion handler is the Send completion (module) at
 * `delivery/sendCompletion.ts` — it must live in a non-Node file because
 * mutations cannot run in Node.js runtime.
 *
 * Used by both transactional and campaign email pools.
 */

// ─── Worker envelope input ───────────────────────────────────────────────
// The discriminated union the workpool passes to `sendSingleEmail`. Carries
// per-kind composition data plus routing fields (`to`, `from`, `replyTo`,
// `providerType`). The worker turns this into a `ComposeInput` for the
// per-kind composer, then dispatches the composed envelope.

/** Preserve legacy automation envelopes that predate the messageType field. */
export function resolveWorkerMessageType(
	envelopeInput: WorkerEnvelopeInput
): 'campaign' | 'transactional' | 'automation' {
	if (envelopeInput.kind === 'campaign') return 'campaign';
	return (
		envelopeInput.messageType ??
		(envelopeInput.emailPurpose === 'marketing' ? 'automation' : 'transactional')
	);
}

/**
 * Who the RFC 8058 one-click pair on a MARKETING non-campaign send (an
 * automation step) belongs to. `none` for every other envelope: campaigns carry
 * the pair via the composer, and transactional/agent 1:1 mail must NOT carry it.
 * The HMAC token is built here so the Node-only crypto in
 * `getListUnsubscribeHeader` stays in the Node worker runtime.
 */
export function resolveTransactionalListUnsubscribe(
	envelopeInput: WorkerEnvelopeInput
): ListUnsubscribeResolution {
	if (
		envelopeInput.kind !== 'transactional' ||
		envelopeInput.listUnsubscribe !== true ||
		!envelopeInput.convexSiteUrl
	) {
		return { scope: 'none' };
	}
	// A seed probe on the automation stream is marketing-shaped mail with no
	// contact to unsubscribe, and the RFC 8058 pair is exactly the kind of
	// feature a filter weighs — dropping it would measure a materially different
	// message than the one being measured, and would fail
	// `assertMarketingOneClickHeaders` besides. Same header shape as a
	// subscriber's, minted against the probe's own token namespace, so it can no
	// more reach a contact record than the campaign shadow copy's can.
	if (envelopeInput.seedProbeId !== undefined) {
		return {
			scope: 'seedProbe',
			header: getSeedProbeListUnsubscribeHeader(
				envelopeInput.convexSiteUrl,
				envelopeInput.organizationId ?? '',
				envelopeInput.seedProbeId
			),
			footer: getSeedProbeFooterUrls(
				envelopeInput.convexSiteUrl,
				envelopeInput.organizationId ?? '',
				envelopeInput.seedProbeId
			),
		};
	}
	if (envelopeInput.contactId === undefined) return { scope: 'none' };
	return {
		scope: 'contact',
		contactId: envelopeInput.contactId,
		header: getListUnsubscribeHeader(envelopeInput.convexSiteUrl, envelopeInput.contactId),
	};
}

/** The one-click header pair `resolveTransactionalListUnsubscribe` resolved, as headers. */
export function buildTransactionalListUnsubscribe(
	envelopeInput: WorkerEnvelopeInput
): Record<string, string> {
	const resolution = resolveTransactionalListUnsubscribe(envelopeInput);
	if (resolution.scope === 'none') return {};
	return {
		'List-Unsubscribe': resolution.header.listUnsubscribe,
		'List-Unsubscribe-Post': resolution.header.listUnsubscribePost,
	};
}

/** A subscriber's footer: both links are contact-scoped pages on the web app. */
function contactFooterUrls(siteUrl: string, contactId: string): FooterUrls {
	return {
		unsubscribeUrl: getUnsubscribeUrl(siteUrl, contactId),
		preferenceUrl: getPreferenceUrl(siteUrl, contactId),
	};
}

/**
 * The denominator exclusion, enforced structurally rather than by convention: a seed
 * probe is NEVER countable, and a countable Send NEVER carries the probe
 * header. `seedProbeId` and the envelope's countable id (`emailSendId` on a
 * campaign, `sendId` on a transactional one) are mutually exclusive, as are
 * `seedProbeId` and a contact, and `seedProbeId` always travels with its
 * durable ledger reference.
 *
 * Asserted on the composition path, which EVERY envelope — campaign or
 * transactional, real or probe — passes through before dispatch. Both kinds are
 * checked because both now produce probes: the campaign shadow copy for the
 * `campaign` cell, `delivery/seedScheduledProbe.ts` for the other two.
 */
export function assertSeedShadowExclusion(envelopeInput: WorkerEnvelopeInput): void {
	if (!isSeedShadowEnvelope(envelopeInput)) return;
	const countableSendId =
		envelopeInput.kind === 'campaign' ? envelopeInput.emailSendId : envelopeInput.sendId;
	const contactId =
		envelopeInput.kind === 'campaign'
			? envelopeInput.contactInfo.contactId
			: envelopeInput.contactId;
	if (countableSendId !== undefined || contactId !== undefined) {
		throw new Error('A seed probe must not carry a countable Send or a contact.');
	}
	if (envelopeInput.seedProbeRef === undefined) {
		throw new Error('A seed probe must carry its probe ledger reference.');
	}
}

interface ListUnsubscribePair {
	listUnsubscribe: string;
	listUnsubscribePost: string;
}

/**
 * Who the RFC 8058 one-click pair on a CAMPAIGN message belongs to.
 *
 * Three genuinely different cases, and the discriminant says which: a real
 * subscriber's contact-scoped token; a seed shadow copy's PROBE-scoped token
 * (same header shape, its own token namespace, no contact to unsubscribe — the
 * pre-dispatch marketing gate and Gmail/Yahoo's bulk-sender rules require the
 * pair on every campaign-shaped message, and a probe without it would measure
 * a materially different message); or neither, when there is no site URL to
 * build one against.
 *
 * A probe's footer is resolved with its header because both are minted from
 * the same probe token: the footer cannot be the contact footer, as a probe has
 * no contact.
 */
type ListUnsubscribeResolution =
	| { scope: 'none' }
	| { scope: 'contact'; contactId: string; header: ListUnsubscribePair }
	| { scope: 'seedProbe'; header: ListUnsubscribePair; footer: FooterUrls };

export function resolveListUnsubscribeHeader(
	envelopeInput: Extract<WorkerEnvelopeInput, { kind: 'campaign' }>
): ListUnsubscribeResolution {
	const convexSiteUrl = envelopeInput.convexSiteUrl;
	if (convexSiteUrl === undefined) return { scope: 'none' };
	const seedProbeId = envelopeInput.seedProbeId;
	if (seedProbeId !== undefined) {
		return {
			scope: 'seedProbe',
			// A shadow copy always carries its organization (it is cloned from a
			// campaign envelope inside that org's enqueue transaction). The `?? ''`
			// keeps the header present rather than dropping the RFC 8058 pair a
			// campaign-shaped message must carry: an unattributable token simply
			// records nothing when exercised.
			header: getSeedProbeListUnsubscribeHeader(
				convexSiteUrl,
				envelopeInput.organizationId ?? '',
				seedProbeId
			),
			footer: getSeedProbeFooterUrls(
				convexSiteUrl,
				envelopeInput.organizationId ?? '',
				seedProbeId
			),
		};
	}
	const contactId = envelopeInput.contactInfo.contactId;
	if (contactId === undefined) return { scope: 'none' };
	return {
		scope: 'contact',
		contactId,
		header: getListUnsubscribeHeader(convexSiteUrl, contactId),
	};
}

export function buildComposeInput(envelopeInput: WorkerEnvelopeInput): ComposeInput {
	// The denominator exclusion, ahead of the per-kind split: both kinds carry probes now,
	// so asserting it inside one branch would leave the other unchecked.
	assertSeedShadowExclusion(envelopeInput);
	if (envelopeInput.kind === 'transactional') {
		// The unsubscribe footer. Marketing mail (an automation step) gets it
		// whenever it gets the one-click header pair: the bulk-sender rules and
		// CAN-SPAM want a visible opt-out in the body as well. A scheduled seed
		// probe on that stream renders it against its own probe token, so it stays
		// the same message. Other transactional mail gets it only when the
		// template opted in (`showUnsubscribe`). Either way a contact's footer
		// needs the web app's `siteUrl` to point at.
		const oneClick = resolveTransactionalListUnsubscribe(envelopeInput);
		const footerContactId =
			oneClick.scope === 'contact'
				? oneClick.contactId
				: envelopeInput.showUnsubscribe === true
					? envelopeInput.contactId
					: undefined;
		const footer =
			oneClick.scope === 'seedProbe'
				? oneClick.footer
				: footerContactId !== undefined && envelopeInput.siteUrl
					? contactFooterUrls(envelopeInput.siteUrl, footerContactId)
					: undefined;
		return {
			kind: 'transactional',
			template: envelopeInput.template,
			dataVariables: envelopeInput.dataVariables,
			isComposed: envelopeInput.isComposed,
			attachmentRefs: envelopeInput.attachmentRefs,
			autoSubmittedType: envelopeInput.autoSubmittedType,
			unsubscribeUrl: footer?.unsubscribeUrl,
			preferenceUrl: footer?.preferenceUrl,
			footerLanguage: envelopeInput.footerLanguage,
			senderAddress: envelopeInput.senderAddress,
			organizationId: envelopeInput.organizationId,
			feedbackStream:
				resolveWorkerMessageType(envelopeInput) === 'automation' ? 'automation' : 'txn',
			// The join key between this send and the IMAP observation. Absent on
			// every envelope bound for a real recipient; without it a scheduled
			// probe would be mailed and never found again.
			seedProbeId: envelopeInput.seedProbeId,
		};
	}

	// Campaign — prebuild the HMAC URLs (Node-only) before the composer slots
	// them into the envelope's headers and transformConfig.
	//
	// Every audience, topic or segment, gets the `List-Unsubscribe` header pair
	// and the in-body footer: both are contact-scoped (the RFC 8058 endpoint
	// removes the contact across every topic, and the footer copy names no
	// topic), and Gmail/Yahoo's bulk-sender rules want both on any bulk mail.
	const listUnsubscribe = resolveListUnsubscribeHeader(envelopeInput);
	const listUnsubscribeHeader =
		listUnsubscribe.scope === 'none' ? undefined : listUnsubscribe.header;

	// The in-body footer, for a subscriber's copy and for a seed shadow copy
	// alike. A probe has no contact and no `siteUrl`, but it MUST still render
	// the footer: it is a feature filters weigh, and its absence would make the
	// probe a materially different message than the one being measured. The probe
	// footer is keyed by the opaque probe id, so it can no more reach a contact
	// record than the header pair can. A subscriber's footer needs only the
	// contact and `siteUrl`, not the header's `convexSiteUrl`.
	const contactId = envelopeInput.contactInfo.contactId;
	const footer =
		listUnsubscribe.scope === 'seedProbe'
			? listUnsubscribe.footer
			: contactId !== undefined && envelopeInput.siteUrl
				? contactFooterUrls(envelopeInput.siteUrl, contactId)
				: undefined;

	// Tracking is keyed by the Send for real mail and by the opaque probe id for
	// a shadow copy; the shipped `/t/o` and `/t/c` handlers reject a probe id by
	// name (`isSeedProbeId`) and record nothing for it.
	const trackingBaseUrl =
		(envelopeInput.emailSendId ?? envelopeInput.seedProbeId) && envelopeInput.convexSiteUrl
			? (envelopeInput.trackingBaseUrl ?? envelopeInput.convexSiteUrl)
			: undefined;

	const composeInput: CampaignComposeInput = {
		kind: 'campaign',
		template: envelopeInput.template,
		contactInfo: envelopeInput.contactInfo,
		audienceType: envelopeInput.audienceType,
		emailSendId: envelopeInput.emailSendId,
		campaignId: envelopeInput.campaignId,
		organizationId: envelopeInput.organizationId,
		unsubscribeUrl: footer?.unsubscribeUrl,
		preferenceUrl: footer?.preferenceUrl,
		footerLanguage: envelopeInput.footerLanguage,
		senderAddress: envelopeInput.senderAddress,
		gmailPromotionMarkup: envelopeInput.gmailPromotionMarkup,
		listUnsubscribeHeader,
		// RFC 2919 List-Id — the orchestrator pre-builds it from the topic +
		// sending domain (`getListIdHeader`) and threads it through the envelope.
		// Segment campaigns carry none. Forwarded verbatim to the composer.
		listId: envelopeInput.listId,
		trackingBaseUrl,
		viewInBrowserUrl: envelopeInput.viewInBrowserUrl,
		// Seed shadow copies only — stamps `X-Owlat-Seed-Probe`. Absent on every
		// envelope bound for a real recipient.
		seedProbeId: envelopeInput.seedProbeId,
	};
	return composeInput;
}

/** The durable reference a governed dispatch of this envelope is bound to. */
function dispatchRefFor(envelopeInput: WorkerEnvelopeInput): DispatchRef | undefined {
	if (envelopeInput.kind === 'campaign' && envelopeInput.emailSendId) {
		return { kind: 'campaign', id: envelopeInput.emailSendId };
	}
	// A seed probe's durable reference is its probe ledger row: enough for a
	// stable idempotency key and an authenticated re-entry token, and
	// deliberately not a Send. Checked ahead of `sendId` on either kind — the
	// exclusion above already refuses an envelope carrying both, so the order
	// only decides which error a malformed probe would produce, and this one
	// keeps the probe arm unreachable-by-a-countable-send by construction.
	if (envelopeInput.seedProbeRef) return { kind: 'seedProbe', id: envelopeInput.seedProbeRef };
	if (envelopeInput.kind === 'transactional' && envelopeInput.sendId) {
		return { kind: 'transactional', id: envelopeInput.sendId };
	}
	return undefined;
}

/**
 * Internal action to send a single email via configured provider.
 * Called by workpool for each queued email.
 *
 * Args shrink to a single `envelopeInput` discriminated union; per-kind
 * composition (subject + html personalize, headers, transform config)
 * lives in `delivery/sendComposition/`. The worker stays policy-agnostic
 * and applies whatever the composer hands back.
 */
export const sendSingleEmail = internalAction({
	args: {
		envelopeInput: envelopeInputValidator,
		retryState: v.optional(retryStateValidator),
	},
	// THE GATE ON THE WAY OUT. The workpool surfaces this value to
	// `delivery/sendCompletion.ts` as an untyped `result.returnValue`; declaring
	// the union here is what makes the shape the completion callback matches
	// against something the runtime already refused to let past.
	returns: sendWorkerOutcomeValidator,
	handler: async (ctx, { envelopeInput, retryState }): Promise<SendWorkerOutcome> => {
		// The last gate before dispatch, for MARKETING envelopes (campaigns and
		// automation steps): the address must not be on the blocklist and the
		// contact must still be eligible for marketing (not unsubscribed from
		// everything, not deleted). Both can change after audience resolution or
		// intake — a timezone-scheduled campaign can wait ~24h — and the
		// suppression obligation (CAN-SPAM §316.5, Gmail/Yahoo 2024) holds until
		// the message leaves. Point reads only. Returned, never thrown, so the
		// workpool does not retry; see delivery/marketingDispatchGate.ts.
		// Real transactional mail gets the blocklist half of the same gate.
		//
		// It also HOLDS marketing mail while the deployment's sending is
		// suspended or banned, or its campaign has paused itself: the envelope comes back as a deferral that spends
		// no attempt and is re-entered until the hold is lifted or the
		// delivery deadline passes (see `sendingHoldOutcome`).
		const gateRecipient =
			marketingDispatchRecipient(envelopeInput) ?? transactionalDispatchRecipient(envelopeInput);
		if (gateRecipient) {
			const verdict: MarketingDispatchVerdict | null = await ctx.runQuery(
				internal.delivery.marketingDispatchGate.checkMarketingDispatch,
				gateRecipient
			);
			if (verdict?.kind === 'suppressed') return refusedOutcome(verdict, retryState);
			if (verdict?.kind === 'held') {
				return sendingHoldOutcome({
					hold: verdict.hold,
					envelopeInput,
					retryState,
					idempotencyKey:
						retryState?.idempotencyKey ?? governedIdempotencyKey(dispatchRefFor(envelopeInput)),
					now: Date.now(),
				});
			}
		}

		const composeInput = buildComposeInput(envelopeInput);
		const composed = composeForSend(composeInput);
		const html = composed.transformConfig
			? transformHtml(composed.html, composed.transformConfig)
			: composed.html;

		const resolvedAttachments =
			composed.attachmentRefs.length > 0
				? await resolveAttachments(ctx.storage, composed.attachmentRefs)
				: undefined;

		// Merge any envelope-supplied custom headers (transactional kind only —
		// e.g. In-Reply-To / References for agent replies) onto the composer's
		// headers. The composer's headers win on key collision.
		const envelopeHeaders =
			envelopeInput.kind === 'transactional' ? envelopeInput.headers : undefined;
		// Automation one-click headers are built here; campaigns carry theirs from the composer.
		const marketingHeaders = buildTransactionalListUnsubscribe(envelopeInput);
		const mergedHeaders = {
			...envelopeHeaders,
			...marketingHeaders,
			...composed.headers,
		};
		const emailPurpose: EmailPurpose =
			envelopeInput.kind === 'campaign' ? 'marketing' : envelopeInput.emailPurpose;
		assertMarketingOneClickHeaders(emailPurpose, mergedHeaders);

		const dispatchResult = await dispatchGovernedEmail(ctx, {
			envelopeInput,
			deliveryDomain: envelopeInput.deliveryDomain ?? 'production',
			messageType: resolveWorkerMessageType(envelopeInput),
			to: envelopeInput.to,
			from: envelopeInput.from,
			replyTo: envelopeInput.replyTo,
			providerType: envelopeInput.providerType,
			ipPool: envelopeInput.ipPool,
			organizationId: envelopeInput.organizationId,
			// Producer-supplied recipient engagement score. Rides the envelope so
			// dispatch never point-reads a contact per send; absent for unscored
			// contacts and for sends with no contact record at all.
			engagementScore: envelopeInput.engagementScore,
			// Marketing mail carries the one-click pair (asserted above); the MTA
			// may add a mailto target beside it, a relay never does.
			listUnsubscribeMailto: emailPurpose === 'marketing',
			sendRef: dispatchRefFor(envelopeInput),
			retryState,
			message: {
				subject: composed.subject,
				html,
				// Plain-text alternative derived from the UNTRACKED composer html
				// (the tracking pixel + link rewriting are applied to `html`
				// above) so the text/plain part carries no pixel/redirect URL.
				text: composed.text,
				headers: Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined,
				attachments: resolvedAttachments,
			},
		});

		// Attribute the probe to the arm the route ACTUALLY resolved to. Guessing
		// from the requested `providerType` mis-files every default-routed probe,
		// and the arm is the whole point of a placement observation.
		// `dispatchedAt` is also what makes the probe searchable at all: the poller
		// selects and expires work on it, so a probe that never gets here is never
		// looked for and never classified `missing`.
		if (
			envelopeInput.seedProbeRef !== undefined &&
			envelopeInput.organizationId !== undefined &&
			dispatchResult.kind === 'accepted'
		) {
			await ctx.runMutation(internal.analytics.seedPlacement.recordSeedProbeDispatch, {
				organizationId: envelopeInput.organizationId,
				probeRef: envelopeInput.seedProbeRef,
				// ONE arm split, not a second copy of it. The measurement plane is
				// keyed by arm, so a probe filed under a different rule than the
				// assignment rows use would compare two populations;
				// `armForTransportLabel` defers to the same `armForTransport` the
				// assignment rows are written with, reading the single own-arm
				// declaration.
				transportArm: armForTransportLabel(dispatchResult.providerType),
				now: Date.now(),
			});
		}

		return dispatchResult;
	},
});
