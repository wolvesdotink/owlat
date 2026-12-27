/**
 * One bucket of a page of the checkpointed campaign-send walker
 * (`send.ts:resolveCampaignPage`), planned for the page commit: each
 * recipient's personalized subject, and the recipients grouped by when they
 * go out (the send-time plan, the recipient's zone, or now).
 */

import type { CampaignRecipient } from './audienceCandidates';
import { resolveNextSendTime, isValidTimeZone } from '../lib/emailHelpers';
import { personalizeSubject } from '../delivery/sendComposition';
import type { ContactPropertyValue } from '../lib/validators/contacts';
import type { PlannedSendTime } from './sendTimeOptimization';
import type { HopSendContext, LanguageContent } from './pageDecision';
import type { PageBucket, UnsendableReason, UnsendableRecipient } from './walkerCommit';

// ─── Per-variant bucket plan ───────────────────────────────────────────

type PlanBucketArgs = HopSendContext & {
	recipients: ReadonlyArray<CampaignRecipient>;
	abVariant: 'A' | 'B' | undefined;
	subject: string;
	htmlContent: string;
	/** Pre-generated (or author-overridden) text/plain body; default language only. */
	plainTextContent?: string;
	/** The language the body was resolved to; the footer's labels follow it. */
	resolvedLanguage?: string;
	// Send-time optimization: the instant and arm the planner chose per
	// contact id. Set only for an optimized campaign; replaces both the
	// timezone grouping and the immediate send.
	plannedSendTimes?: ReadonlyMap<string, PlannedSendTime>;
	/** The custom properties the email uses, per contact that has any. */
	propertyValues?: ReadonlyMap<string, ContactPropertyValue[]>;
	now: number;
};

// One bucket (one variant, one language) of a page, as the page commit takes
// it: each recipient's personalized subject, and the recipients grouped by
// when they go out. The commit inserts the rows and schedules the enqueue
// chunks (`campaigns/walkerCommit.ts`); the orchestrator's only enqueue site.
export function planBucket(args: PlanBucketArgs): PageBucket {
	const { plannedSendTimes } = args;
	const fallbackZone = isValidTimeZone(args.defaultTimezone) ? args.defaultTimezone : 'UTC';
	// A page has hundreds of recipients in a few dozen zones, and every recipient
	// of a zone goes out at the same instant: resolve it once per zone.
	const zoneInstants = new Map<string | undefined, { key: string; sendAt: number }>();
	const zoneInstant = (timezone: string | undefined) => {
		let instant = zoneInstants.get(timezone);
		if (!instant) {
			const zone = isValidTimeZone(timezone) ? timezone : fallbackZone;
			const sendAt = resolveNextSendTime(
				zone,
				args.scheduledHour!,
				args.scheduledMinute!,
				args.now
			);
			instant = { key: zone, sendAt };
			zoneInstants.set(timezone, instant);
		}
		return instant;
	};
	// When a recipient goes out, keyed by the group it shares with others.
	const sendInstant = (r: CampaignRecipient): { key: string; sendAt?: number } => {
		if (plannedSendTimes) {
			// One group per proposed instant. The enqueue at that instant goes
			// through the same governed path as any other, so the MTA's pacing,
			// the ramp ceilings and the deliverability gates still own throughput.
			const sendAt = plannedSendTimes.get(r._id)?.at ?? args.now;
			return { key: String(sendAt), sendAt };
		}
		if (args.useTimezone) {
			// Group by the recipient's IANA zone, then resolve the next
			// `scheduledHour:scheduledMinute` local instant per zone — DST-correct,
			// unlike a static UTC-offset table. Recipients without a valid zone fall
			// back to the org-level timezone (General settings) when it is a valid
			// zone, otherwise to UTC.
			return zoneInstant(r.timezone);
		}
		return { key: 'now' };
	};

	const groups = new Map<string, PageBucket['groups'][number]>();
	for (const r of args.recipients) {
		const propertyValues = args.propertyValues?.get(r._id);
		const properties = propertyValues ? { properties: propertyValues } : {};
		const recipient = {
			contactId: r._id,
			email: r.email,
			firstName: r.firstName,
			lastName: r.lastName,
			...properties,
			// Projected by audience resolution from the already-loaded contact:
			// the engagement score rides the envelope to the MTA's priority
			// bands. Undefined for an unscored contact and simply omitted.
			engagementScore: r.engagementScore,
			personalizedSubject: personalizeSubject({
				kind: 'campaign',
				template: { subject: args.subject, htmlContent: '' },
				contactInfo: {
					email: r.email,
					firstName: r.firstName,
					lastName: r.lastName,
					...properties,
				},
			}),
			...(plannedSendTimes?.has(r._id)
				? { sendTimeGroup: plannedSendTimes.get(r._id)!.group }
				: {}),
		};
		const { key, sendAt } = sendInstant(r);
		const group = groups.get(key);
		if (group) group.recipients.push(recipient);
		else groups.set(key, { ...(sendAt === undefined ? {} : { sendAt }), recipients: [recipient] });
	}

	return {
		envelope: {
			from: args.from,
			replyTo: args.replyTo,
			subject: args.subject,
			htmlContent: args.htmlContent,
			plainTextContent: args.plainTextContent,
			convexSiteUrl: args.convexSiteUrl,
			siteUrl: args.siteUrl,
			audienceType: args.audienceType,
			viewInBrowserUrl: args.viewInBrowserUrl,
			providerType: args.providerType,
			ipPool: args.ipPool,
			trackingBaseUrl: args.trackingBaseUrl,
			organizationId: args.organizationId,
			listId: args.listId,
			...(args.resolvedLanguage !== undefined ? { footerLanguage: args.resolvedLanguage } : {}),
			...(args.senderAddress !== undefined ? { senderAddress: args.senderAddress } : {}),
			...(args.gmailPromotionMarkup !== undefined
				? { gmailPromotionMarkup: args.gmailPromotionMarkup }
				: {}),
			// Keys the deliverability seed-probe set: the two A/B arms are
			// different messages and each gets its own placement reading.
			abVariant: args.abVariant,
		},
		groups: [...groups.values()],
	};
}

/** One bucket of a page with its resolved content; `null` when there is none to send. */
export interface ContentBucket {
	variant: 'A' | 'B' | undefined;
	recipients: ReadonlyArray<CampaignRecipient>;
	content: LanguageContent | null;
	propertyValues?: ReadonlyMap<string, ContactPropertyValue[]>;
}

/**
 * Every bucket of a page as the page commit takes it. The cursor moves past the
 * page, so the recipients of a bucket without content are returned as
 * unsendable: the commit records them as failed, or nothing ever would. So is
 * everyone when the sending domain was removed, because its signing key went
 * with it and the mail would leave unsigned.
 */
export function planPageBuckets(args: {
	context: HopSendContext;
	contentBuckets: ReadonlyArray<ContentBucket>;
	hasSenderDomain: boolean;
	plannedSendTimes?: ReadonlyMap<string, PlannedSendTime>;
	now: number;
}): {
	buckets: PageBucket[];
	unsendable: UnsendableRecipient[];
	unsendableReason: UnsendableReason;
} {
	const buckets: PageBucket[] = [];
	const unsendable: UnsendableRecipient[] = [];
	for (const { variant, recipients, content, propertyValues } of args.contentBuckets) {
		if (content && args.hasSenderDomain) {
			buckets.push(
				planBucket({
					...args.context,
					...content,
					recipients,
					abVariant: variant,
					plannedSendTimes: args.plannedSendTimes,
					propertyValues,
					now: args.now,
				})
			);
			continue;
		}
		for (const recipient of recipients) {
			unsendable.push({
				contactId: recipient._id,
				contactEmail: recipient.email,
				contactFirstName: recipient.firstName,
				contactLastName: recipient.lastName,
				abVariant: variant,
			});
		}
	}
	return {
		buckets,
		unsendable,
		unsendableReason: args.hasSenderDomain ? 'template' : 'sender_domain',
	};
}
