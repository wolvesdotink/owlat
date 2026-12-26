/**
 * Non-campaign send intake (module) — the ONE intake path for every 1:1,
 * non-template-API Send: automation email steps, agent approved-replies and
 * team follow-ups.
 *
 * Sibling of the Template API intake (`transactional/dispatch.ts`) and modelled
 * on it deliberately: the same pre-row gate sequence (via the shared
 * **Send intake gates (module)**), the same in-transaction route resolution,
 * the same `transactionalSends` row insert → `sendAssignments` record →
 * transactional-workpool enqueue, and the same `ok`-discriminated outcome.
 * It exists as a separate module rather than a mode of `dispatch` because the
 * two differ on their INPUT (a pre-rendered subject+html for a known
 * recipient, vs a stored template + `dataVariables` + contact upsert), not on
 * what they do with it.
 *
 * WHY AN OUTCOME UNION AND NOT THROWN ERRORS. Signalling the two refusals by
 * throwing `new Error('recipient_blocked')` / `new Error('no_delivery_provider')`
 * from exported magic-string constants forces every caller to re-classify the
 * refusal by string-matching `error.message`, and a caller that does not match
 * flattens a SUPPRESSED RECIPIENT — an expected, permanent, per-recipient outcome
 * — into the same generic `failed` transition as a real fault. The outcome union
 * below is what both call sites switch on, and both mappings are total records,
 * so a new rejection reason is a compile error at every consumer rather than a
 * silently mis-handled string.
 *
 * The subject, html and text are PRE-RENDERED by the caller (automation personalizes
 * against the contact; agent escapes its draft). They are passed straight to
 * the transactional envelope with NO `dataVariables`, so the transactional
 * composer's re-personalization is a no-op on already-substituted text.
 */

import { type Infer, v } from 'convex/values';
import { internalMutation } from '../lib/writeFence';
import { internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import { enqueueGovernedSend } from './governedEnqueue';
import type { SuppressionScope } from '../lib/suppression';
import type { MessageType } from '../lib/sendProviders/route';
import { recordSendAssignments } from './sendAssignments';
import { attachmentRefValidator, normalizeEngagementScore } from './workerEnvelope';
import { runSendIntakeGates, type SendIntakeRejectionReason } from './sendIntakeGates';
import {
	automationTopicIneligibility,
	contactMarketingIneligibility,
} from '../lib/marketingEligibility';
import { findStepRunSend } from '../automations/stepRunSend';
import { stepRunEndedBeforeSend } from '../automations/stepRunGate';
import {
	checkEmailDomainVerification,
	type EmailDomainVerificationStatus,
} from '../domains/domains';
import { extractEmail } from '../lib/emailAddress';

// ============================================================
// Public types
// ============================================================

/**
 * Why the non-campaign intake refused. The shared
 * {@link SendIntakeRejectionReason} vocabulary plus one reason of its own:
 * `recipient_ineligible` — the recipient CONTACT may no longer receive
 * marketing (soft-deleted, erased, or globally unsubscribed; see
 * `lib/marketingEligibility.ts`), or no longer this automation's mail (it left
 * the topic the automation belongs to). Only marketing-scope kinds are gated on it,
 * and it is permanent for this contact, like `recipient_blocked`. `detail`
 * carries the `MarketingIneligibility` value. And `sender_domain_unverified`:
 * the From address is not on a verified sending domain, the same verdict the
 * campaign pre-flight and the Template API intake apply. It is about the
 * deployment, not the recipient; `detail` says which domain and what to do.
 * And `automation_step_ended`, for automation sends only: the step's run ended,
 * its automation stopped being active or its step was removed after the step
 * was claimed. The intake has already ended the step run; `detail` says which.
 */
export type NonCampaignIntakeRejectionReason =
	| SendIntakeRejectionReason
	| 'recipient_ineligible'
	| 'sender_domain_unverified'
	| 'automation_step_ended';

/**
 * The discriminated outcome, modelled on `transactional/dispatch.ts`'s
 * `DispatchOutcome`. `queued: true` is the same literal marker: an `ok`
 * outcome means a `transactionalSends` row exists in `queued` and a worker job
 * is enqueued — NOT that anything was delivered. Every `{ ok: false }` is
 * final for this attempt and left no row behind (see the gates module).
 */
export type NonCampaignIntakeOutcome =
	| {
			ok: true;
			sendId: Id<'transactionalSends'>;
			queued: true;
	  }
	| {
			ok: false;
			reason: NonCampaignIntakeRejectionReason;
			detail?: string;
	  };

/** The kinds of mail this intake writes. */
const nonCampaignSendKindValidator = v.union(
	v.literal('automation'),
	v.literal('agent_reply'),
	v.literal('team_reply')
);

/** @see nonCampaignSendKindValidator */
export type NonCampaignSendKind = Infer<typeof nonCampaignSendKindValidator>;

// ============================================================
// Per-kind policy tables
// ============================================================

/**
 * Which {@link SuppressionScope} each non-campaign kind is gated at.
 *
 * TOTAL BY CONSTRUCTION, and deliberately so. The `satisfies
 * Record<NonCampaignSendKind, SuppressionScope>` makes adding a third literal
 * to {@link nonCampaignSendKindValidator} a COMPILE ERROR until the new kind
 * names its scope — where a ternary with a permissive else-branch would have
 * silently handed it the transactional reading and stopped marketing-hygiene
 * rows blocking it. `lib/suppression.ts` states the same invariant for the
 * default: forgetting to think about scope must yield the blocking behaviour,
 * never the permissive one.
 *
 * THE SCOPE IS PER-KIND because this intake writes two very different kinds of
 * mail. An `automation` step is marketing — it takes the strict scope, so a
 * marketing-hygiene row (`unengaged`) blocks it like every other reason. An
 * `agent_reply` is a 1:1 answer to a human who wrote in; it carries no
 * List-Unsubscribe, is classified as the `transactional` stream for routing,
 * and must not be thrown away because the same person stopped opening
 * campaigns — that inbound is the clearest possible evidence they are still
 * there. Bounce, complaint and manual rows still block it:
 * `isMarketingOnlyBlockReason` is false for those, so the transactional scope
 * keeps blocking on mailbox evidence.
 */
const SUPPRESSION_SCOPE_BY_KIND = {
	automation: 'marketing',
	agent_reply: 'transactional',
	// A person writing again on the same 1:1 conversation: the agent_reply
	// reading, for the same reason.
	team_reply: 'transactional',
} as const satisfies Record<NonCampaignSendKind, SuppressionScope>;

/**
 * The route table each kind resolves against, and the `messageType` the
 * envelope ships. Derived ONCE from the same table so the route resolution,
 * the experiment stream and the envelope's `messageType` cannot drift apart.
 * The producers used to pick the message type for their upstream route query by
 * hand while the mutation derived the stream separately.
 */
const MESSAGE_TYPE_BY_KIND = {
	automation: 'automation',
	agent_reply: 'transactional',
	team_reply: 'transactional',
} as const satisfies Record<NonCampaignSendKind, MessageType>;

const NO_DELIVERY_PROVIDER_DETAIL =
	'No email delivery provider is configured. Set EMAIL_PROVIDER (+ credentials) or a provider route before sending automation or agent mail.';

/** Operator-facing text for a `sender_domain_unverified` refusal. */
function senderDomainRefusalDetail(status: EmailDomainVerificationStatus): string {
	if (!status.domain) return 'The default sender is not a valid email address.';
	return status.exists
		? `The default sender's domain "${status.domain}" is not verified yet. Finish its DNS verification under Settings > Domains.`
		: `The default sender's domain "${status.domain}" is not a sending domain. Add and verify it under Settings > Domains.`;
}

// ============================================================
// Internal mutation — the intake entry point
// ============================================================

export const intake = internalMutation({
	args: {
		kind: nonCampaignSendKindValidator,
		email: v.string(),
		contactId: v.optional(v.id('contacts')),
		automationId: v.optional(v.id('automations')),
		inboundMessageId: v.optional(v.id('inboundMessages')),
		followUpId: v.optional(v.id('inboxFollowUps')),
		transactionalEmailId: v.optional(v.id('transactionalEmails')),
		subject: v.string(),
		html: v.string(),
		// The text/plain body, pre-rendered like the html. Omitted, the worker
		// derives the text part from the html.
		text: v.optional(v.string()),
		from: v.string(),
		replyTo: v.optional(v.string()),
		headers: v.optional(v.record(v.string(), v.string())),
		// Team inbox replies only: the files a person attached, as own-storage
		// refs. Deliberately NOT copied into `attachmentStorageIds`, whose blobs
		// the Send lifecycle deletes once the send settles: these belong to the
		// reply's record on the thread and outlive the Send.
		attachmentRefs: v.optional(v.array(attachmentRefValidator)),
		// NO `providerType` / `ipPool` args, deliberately. Both producers used to
		// resolve an ADVISORY route in their own action and hand the answer down
		// — a second resolution of the same message, from a context that could
		// not see the row it was about, whose only consumer is the worker's
		// fallback when its own re-resolution comes back empty. The intake
		// resolves it HERE instead, in the same transaction as the row insert,
		// through the same `resolveSendRouteFromDb` seam the last mile re-runs.
		// Marketing List-Unsubscribe wiring (automation steps only): when set, the
		// worker builds the RFC 8058 one-click header from `contactId` +
		// `convexSiteUrl`. Agent 1:1 replies leave it unset (no List-Unsubscribe
		// on 1:1 mail) but DO carry the RFC 3834 Auto-Submitted anti-loop header
		// stamped by the transactional composer (see below).
		listUnsubscribe: v.optional(v.boolean()),
		convexSiteUrl: v.optional(v.string()),
		// The web app origin the worker builds the in-body unsubscribe footer
		// against (its links are pages there, not the one-click endpoint). A
		// marketing step that gets the header pair gets the footer too.
		siteUrl: v.optional(v.string()),
		// The footer's language and the sender's postal address, for an
		// automation step's footer (`@owlat/email-renderer/send-footer`).
		footerLanguage: v.optional(v.string()),
		senderAddress: v.optional(v.string()),
		// Idempotency key for automation email steps: the step run producing the
		// send. A retried or recovered step re-enters with the same key and gets
		// the Send it already created back, instead of a second Send.
		automationStepRunId: v.optional(v.id('automationStepRuns')),
	},
	handler: async (ctx, args): Promise<NonCampaignIntakeOutcome> => {
		const messageType = MESSAGE_TYPE_BY_KIND[args.kind];

		// Idempotent replay: checked before any gate, because the first call's
		// row is already the committed answer. Whether that Send may still go out
		// is the worker's last gate to decide, not a second intake verdict.
		if (args.automationStepRunId !== undefined) {
			const existing = await findStepRunSend(ctx, args.automationStepRunId);
			if (existing) return { ok: true, sendId: existing, queued: true };
			// The claim checked the run, the automation and the step, but the email
			// step ran an action since. Re-read here, in the transaction that would
			// write the Send, and before the deployment gates, so a step of a paused
			// automation ends instead of waiting for a provider.
			const ended = await stepRunEndedBeforeSend(ctx, args.automationStepRunId);
			if (ended !== null) return { ok: false, reason: 'automation_step_ended', detail: ended };
		}

		// The shared pre-row gate sequence: abuse → provider-ready → suppression.
		// The `resolved_route` probe makes the provider gate resolve THIS send's
		// route (only once the abuse gate has passed) and judge the exact provider
		// it selected, then hands the resolution back — so the row and the
		// envelope below are stamped from the same resolution the gate judged.
		const gates = await runSendIntakeGates(ctx, {
			email: args.email,
			suppressionScope: SUPPRESSION_SCOPE_BY_KIND[args.kind],
			noDeliveryProviderDetail: NO_DELIVERY_PROVIDER_DETAIL,
			providerReadiness: {
				kind: 'resolved_route',
				messageType,
				to: args.email,
				from: args.from,
			},
		});
		if (!gates.ok) return gates;
		const resolvedRoute = gates.route;

		// Every kind sends from the instance default sender. Mail from a domain
		// that is not a verified sending domain fails DMARC at the receiver and
		// teaches it that this sender is spoofed, so it is refused here, before
		// any row is written, exactly as campaign and Template API sends are.
		const senderDomain = await checkEmailDomainVerification(ctx, extractEmail(args.from));
		if (!senderDomain.verified) {
			return {
				ok: false,
				reason: 'sender_domain_unverified',
				detail: senderDomainRefusalDetail(senderDomain),
			};
		}

		// Contact-level marketing eligibility, for marketing-scope kinds only: a
		// contact that unsubscribed from everything or was deleted while an
		// automation waited must not get its next step, and neither must one
		// that left the topic the automation belongs to. The transactional scope
		// (agent 1:1 replies) keeps its own policy — the blocklist alone.
		if (SUPPRESSION_SCOPE_BY_KIND[args.kind] === 'marketing' && args.contactId) {
			const contact = await ctx.db.get(args.contactId);
			const ineligibility = contactMarketingIneligibility(contact);
			if (ineligibility !== null) {
				return { ok: false, reason: 'recipient_ineligible', detail: ineligibility };
			}
			const automation = args.automationId ? await ctx.db.get(args.automationId) : null;
			const leftTopic =
				automation && contact ? await automationTopicIneligibility(ctx, automation, contact) : null;
			if (leftTopic !== null) {
				return { ok: false, reason: 'recipient_ineligible', detail: leftTopic.reason };
			}
		}

		const sendId = await ctx.db.insert('transactionalSends', {
			kind: args.kind,
			email: args.email,
			status: 'queued',
			queuedAt: Date.now(),
			subject: args.subject,
			...(args.contactId ? { contactId: args.contactId } : {}),
			...(args.automationId ? { automationId: args.automationId } : {}),
			...(args.automationStepRunId ? { automationStepRunId: args.automationStepRunId } : {}),
			...(args.inboundMessageId ? { inboundMessageId: args.inboundMessageId } : {}),
			...(args.followUpId ? { followUpId: args.followUpId } : {}),
			...(args.transactionalEmailId ? { transactionalEmailId: args.transactionalEmailId } : {}),
			...(resolvedRoute ? { providerType: resolvedRoute.providerType } : {}),
		});

		// Recipient engagement score for the MTA's enqueue-time priority bands.
		// A single indexed point read HERE, in the enqueue transaction, is the
		// cheap place to pay for it — the dispatch action must never read a
		// contact per send. A send with no contact record (agent replies to an
		// unknown address) does no read at all and carries no score, which the MTA
		// reads as "unknown" rather than "cold".
		//
		// Normalised HERE, at the DB read, so a degenerate stored score never
		// enters the durable envelope (see the campaign producer in `enqueue.ts`).
		const engagementScore = args.contactId
			? normalizeEngagementScore((await ctx.db.get(args.contactId))?.engagementScore)
			: undefined;

		// Gmail FBL — singleton org id anchors the stable
		// Feedback-ID SenderId for automation + agent-reply sends.
		const organizationId = await ctx.runQuery(
			internal.campaigns.sendQueries.getSingletonOrganizationId,
			{}
		);

		// Experiment record, same transaction, before dispatch. An
		// automation step is the `automation` stream; an agent 1:1 reply is
		// `transactional` — the same table the route resolution above read, so the
		// new cell axis and the envelope's shipped `messageType` cannot drift.
		await recordSendAssignments(ctx, {
			organizationId,
			stream: messageType,
			sendKind: 'transactional',
			routing: { messageType, from: args.from },
			// No campaign salt: an automation step or a 1:1 reply is its own
			// single-recipient experiment. The split then salts with the SEND id
			// (`MixRecipientIdentity.fallbackKey`), so the contact's arm is
			// re-drawn on every message instead of being pinned for the life of
			// the mix version — the fixed-cohort bias the split exists to prevent, and
			// `automation` is a first-class high-volume stream, not an edge.
			recipients: [
				{
					sendId,
					email: args.email,
					...(args.contactId !== undefined ? { contactId: args.contactId } : {}),
				},
			],
		});

		await enqueueGovernedSend(
			ctx,
			{ kind: 'transactional', id: sendId },
			{
				envelopeInput: {
					kind: 'transactional' as const,
					deliveryDomain: 'production' as const,
					messageType,
					emailPurpose:
						args.kind === 'automation' ? ('marketing' as const) : ('transactional' as const),
					to: args.email,
					from: args.from,
					replyTo: args.replyTo,
					// ADVISORY ONLY, exactly as before: `delivery/lastMileRouting.ts`
					// re-resolves at dispatch time and reads these two solely as the
					// fallback for an empty re-resolution.
					...(resolvedRoute ? { providerType: resolvedRoute.providerType } : {}),
					...(resolvedRoute?.ipPool ? { ipPool: resolvedRoute.ipPool } : {}),
					sendId,
					template: {
						subject: args.subject,
						htmlContent: args.html,
						...(args.text !== undefined ? { plainTextContent: args.text } : {}),
					},
					isComposed: true,
					// RFC 3834: an agent 1:1 reply IS an automatic reply to a
					// specific inbound message, so it stamps
					// `Auto-Submitted: auto-replied`. Automation steps are not a
					// reply to a message → they keep the composer's default
					// `auto-generated`. Both values are `!= no`, so isAutomatedMail
					// classifies either as automated and the message stays loop-safe.
					// A team follow-up answers the same thread from the same
					// sending identity as a human-approved agent_reply, so it keeps
					// that reading rather than invite a vacation-responder loop.
					...(args.kind === 'agent_reply' || args.kind === 'team_reply'
						? { autoSubmittedType: 'auto-replied' as const }
						: {}),
					...(organizationId ? { organizationId } : {}),
					...(args.headers ? { headers: args.headers } : {}),
					...(args.attachmentRefs?.length ? { attachmentRefs: args.attachmentRefs } : {}),
					...(args.contactId ? { contactId: args.contactId } : {}),
					...(args.listUnsubscribe ? { listUnsubscribe: args.listUnsubscribe } : {}),
					...(args.convexSiteUrl ? { convexSiteUrl: args.convexSiteUrl } : {}),
					...(args.siteUrl ? { siteUrl: args.siteUrl } : {}),
					...(args.footerLanguage ? { footerLanguage: args.footerLanguage } : {}),
					...(args.senderAddress ? { senderAddress: args.senderAddress } : {}),
					...(engagementScore !== undefined ? { engagementScore } : {}),
				},
			}
		);

		return { ok: true, sendId, queued: true };
	},
});
