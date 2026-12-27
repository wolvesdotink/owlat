import { type Infer, v } from 'convex/values';
import { dataVariablesRecord } from '../lib/convexValidators';
import { contactPropertyValuesValidator } from '../lib/validators/contacts';

export const attachmentRefValidator = v.object({
	filename: v.string(),
	contentType: v.optional(v.string()),
	url: v.string(),
	// Own-storage blob: read directly, never fetched (see `AttachmentRef`).
	storageId: v.optional(v.id('_storage')),
});

/** Strict durable work payload. This is also the re-entry snapshot boundary. */
export const envelopeInputValidator = v.union(
	v.object({
		kind: v.literal('campaign'),
		deliveryDomain: v.optional(v.literal('production')),
		to: v.string(),
		from: v.string(),
		replyTo: v.optional(v.string()),
		providerType: v.optional(v.string()),
		ipPool: v.optional(v.string()),
		template: v.object({
			subject: v.string(),
			htmlContent: v.string(),
			// Pre-generated (or author-overridden) text/plain body from the
			// template row; `composeForSend` ships it as the text alternative.
			plainTextContent: v.optional(v.string()),
		}),
		contactInfo: v.object({
			contactId: v.optional(v.id('contacts')),
			email: v.string(),
			firstName: v.optional(v.string()),
			lastName: v.optional(v.string()),
			// Only the custom properties the email uses, and only those with a value.
			properties: v.optional(contactPropertyValuesValidator),
		}),
		audienceType: v.optional(v.union(v.literal('topic'), v.literal('segment'))),
		emailSendId: v.optional(v.id('emailSends')),
		campaignId: v.optional(v.id('campaigns')),
		organizationId: v.optional(v.string()),
		siteUrl: v.optional(v.string()),
		convexSiteUrl: v.optional(v.string()),
		trackingBaseUrl: v.optional(v.string()),
		viewInBrowserUrl: v.optional(v.string()),
		listId: v.optional(v.string()),
		engagementScore: v.optional(v.number()),
		// The footer's language (the body's) and the sender's postal address
		// (`@owlat/email-renderer/send-footer`). Not recipient data: a seed shadow copy
		// keeps both.
		footerLanguage: v.optional(v.string()),
		senderAddress: v.optional(v.string()),
		// The campaign's Gmail promotion (`campaigns/gmailPromotion.ts`), the same
		// for every recipient: a seed shadow copy keeps it too.
		gmailPromotionMarkup: v.optional(v.string()),
		// Deliverability SEED PROBE marker. Set ONLY on a shadow copy addressed
		// to an operator-owned seed mailbox (see `delivery/seedShadowCopy.ts`);
		// the campaign composer stamps it as `X-Owlat-Seed-Probe` so the IMAP
		// poller can find the message again. An opaque id — never a recipient
		// address, contact id, or campaign name — and never present on an
		// envelope bound for a real recipient.
		seedProbeId: v.optional(v.string()),
		// The probe's durable ledger row. Present exactly when `seedProbeId` is:
		// it is the shadow copy's dispatch reference (the governed boundary needs
		// a durable, org-scoped id for its idempotency key and re-entry token),
		// and it is deliberately NOT an `emailSends` row — no Send lifecycle, no
		// completion handler, no stat shard, no reputation event.
		seedProbeRef: v.optional(v.id('seedPlacementProbes')),
	}),
	v.object({
		kind: v.literal('transactional'),
		deliveryDomain: v.optional(v.union(v.literal('production'), v.literal('member_test'))),
		messageType: v.optional(v.union(v.literal('transactional'), v.literal('automation'))),
		emailPurpose: v.union(v.literal('marketing'), v.literal('transactional')),
		to: v.string(),
		from: v.string(),
		replyTo: v.optional(v.string()),
		providerType: v.optional(v.string()),
		ipPool: v.optional(v.string()),
		sendId: v.optional(v.id('transactionalSends')),
		template: v.object({
			subject: v.string(),
			htmlContent: v.string(),
			// Pre-generated (or author-overridden) text/plain body from the
			// template row; `composeForSend` ships it as the text alternative.
			plainTextContent: v.optional(v.string()),
		}),
		dataVariables: v.optional(dataVariablesRecord),
		// See `TransactionalComposeInput.isComposed`.
		isComposed: v.optional(v.boolean()),
		attachmentRefs: v.optional(v.array(attachmentRefValidator)),
		headers: v.optional(v.record(v.string(), v.string())),
		autoSubmittedType: v.optional(v.union(v.literal('auto-generated'), v.literal('auto-replied'))),
		showUnsubscribe: v.optional(v.boolean()),
		contactId: v.optional(v.id('contacts')),
		siteUrl: v.optional(v.string()),
		organizationId: v.optional(v.string()),
		listUnsubscribe: v.optional(v.boolean()),
		convexSiteUrl: v.optional(v.string()),
		engagementScore: v.optional(v.number()),
		// As on the campaign variant; rendered only when the footer is.
		footerLanguage: v.optional(v.string()),
		senderAddress: v.optional(v.string()),
		// Deliverability SEED PROBE marker, exactly as on the campaign variant
		// above and for exactly the same reason: the `transactional` and
		// `automation` cells are measured by a SCHEDULED probe
		// (`delivery/seedScheduledProbe.ts`) rather than by a shadow of a real
		// send, because there is no per-recipient transaction to clone from. Same
		// opaque id, same `X-Owlat-Seed-Probe` header, same ledger row.
		//
		// `sendId` is what makes a transactional send countable, and a probe never
		// carries one — the probe ledger row is its ONLY durable record. It
		// is still a durable reference, which is what the governed boundary needs:
		// `seedProbeRef` takes `sendId`'s place there, and nowhere else.
		seedProbeId: v.optional(v.string()),
		seedProbeRef: v.optional(v.id('seedPlacementProbes')),
	})
);

export type WorkerEnvelopeInput = Infer<typeof envelopeInputValidator>;

/**
 * The recipient's contact engagement score (`contacts.engagementScore`, 0-100,
 * written by `analytics/engagementScore.ts`) rides the envelope so the dispatch
 * boundary can stamp it onto `MtaExtras` without a per-recipient database read
 * on the hot path. The MTA maps it through `mapToPriority` at enqueue time.
 *
 * ABSENCE IS NOT AN ERROR and must never be coerced to a number: `0` means
 * "cold" (deprioritised behind every scored recipient), while an ABSENT score
 * means "unknown" and the MTA applies `PRIORITY_BANDS.DEFAULT`. A transactional
 * send with no contact record, an unscored contact, and a legacy envelope
 * queued before this field existed all resolve to `undefined`.
 *
 * Non-finite and out-of-band values are treated as unknown rather than clamped:
 * a `NaN` or `-1` score is a defect upstream, and inventing a band for it would
 * silently mis-order real mail.
 */
export function normalizeEngagementScore(score: number | undefined): number | undefined {
	if (score === undefined) return undefined;
	if (!Number.isFinite(score)) return undefined;
	if (score < 0 || score > 100) return undefined;
	return score;
}

/**
 * True when this envelope is a seed PROBE — the SINGLE predicate for "this is a
 * placement probe, not a real recipient's mail". A probe must never be
 * countable, and a countable Send must never carry the probe header; that
 * invariant is asserted on the composition path by
 * `delivery/worker.ts#assertSeedShadowExclusion`, which narrows THROUGH this
 * predicate rather than restating the shape.
 *
 * KIND-AGNOSTIC ON PURPOSE. It was campaign-only while the campaign shadow copy
 * was the only producer; the scheduled probe measures the `transactional` and
 * `automation` cells through the transactional envelope, and a predicate that
 * still asked `kind === 'campaign'` would silently exclude exactly the probes
 * whose exclusion matters most — the ones riding the envelope that carries a
 * countable `sendId` field.
 *
 * Lives beside the envelope type (not in `delivery/seedShadowCopy.ts`) so the
 * `'use node'` worker can import it without pulling the probe ledger's Convex
 * function module into the node bundle.
 */
export function isSeedShadowEnvelope(
	envelope: WorkerEnvelopeInput
): envelope is WorkerEnvelopeInput & { seedProbeId: string } {
	return envelope.seedProbeId !== undefined;
}

export const retryStateValidator = v.object({
	attempt: v.number(),
	startedAt: v.number(),
	idempotencyKey: v.string(),
	workAttemptId: v.optional(v.string()),
	acceptanceReconciliation: v.optional(v.boolean()),
});

export type WorkerRetryState = Infer<typeof retryStateValidator>;
