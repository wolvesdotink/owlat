import type { ActionCtx } from '../../../_generated/server';
import { internal } from '../../../_generated/api';
import type { Doc, Id } from '../../../_generated/dataModel';
import { loadPropertyValues } from '../../../contacts/personalizationValues';
import { composeForSend } from '../../../delivery/sendComposition';
import type {
	NonCampaignIntakeOutcome,
	NonCampaignIntakeRejectionReason,
} from '../../../delivery/nonCampaignIntake';
import { formatFromAddress } from '../../../lib/emailProviders/domainVerification';
import { getOptional } from '../../../lib/env';
import { senderPostalAddress } from '@owlat/shared/brandKit';
import type { StepExecuteArgs, StepModule, StepOutcome } from '../../types';
import { getLive } from '../../../lib/softDelete';
import { templateContentForLanguage } from '../../../lib/templateLanguageContent';

export interface EmailStepConfig {
	emailTemplateId: string;
	subjectOverride?: string;
}

/**
 * How each typed intake refusal becomes a step outcome.
 *
 * TOTAL BY CONSTRUCTION — the `Record<NonCampaignIntakeRejectionReason, …>`
 * makes a new rejection reason a compile error here. It replaces a
 * `message === RECIPIENT_BLOCKED_ERROR` string comparison against a magic
 * constant exported from the enqueue module, where an unrecognised refusal
 * silently fell through to the generic failure branch.
 *
 * The split is per-recipient vs deployment-wide (`recipient_ineligible` is
 * per-contact and documented at its entry):
 *   - `recipient_blocked` is about THIS contact and will never clear by
 *     retrying, so the step COMPLETES as a no-op skip: no Send row was
 *     written, the run advances, and nothing is retried.
 *   - `no_delivery_provider`, `abuse_blocked` and `sender_domain_unverified`
 *     are about the deployment.
 *     They FAIL the attempt with a coded reason, which the walker turns into a
 *     bounded wait for the fix (`automations/configurationWait.ts`): the run
 *     shows what it waits for, sends nothing meanwhile (for a suspended
 *     instance that halt is the point, not a silent skip), and fails with the
 *     same reason if the fix does not come within the wait.
 */
const REJECTION_STEP_OUTCOME: Record<
	NonCampaignIntakeRejectionReason,
	(detail: string | undefined) => StepOutcome
> = {
	recipient_blocked: () => ({ status: 'completed' }),
	// The contact unsubscribed from everything or from the automation's topic,
	// or was deleted, after this step was claimed. The walker skips the step
	// either way; a deletion also cancels the run, an unsubscribe moves it on
	// to its next step. Anything unrecognised reads as a deletion, the side
	// that sends nothing more.
	recipient_ineligible: (detail) => ({
		status: 'contact_ineligible',
		reason:
			detail === 'contact_unsubscribed' || detail === 'topic_unsubscribed'
				? detail
				: 'contact_deleted',
	}),
	// The run, the automation or the step ended after the claim; the intake
	// wrote the outcome the claim would have.
	automation_step_ended: (detail) => ({
		status: 'ended',
		reason: detail ?? 'Step ended before the send',
	}),
	no_delivery_provider: (detail) => ({
		status: 'failed',
		reason: 'no_delivery_provider',
		error: detail ?? 'No delivery provider configured',
	}),
	abuse_blocked: () => ({
		status: 'failed',
		reason: 'sending_not_allowed',
		error: 'Sending is disabled while this instance is suspended.',
	}),
	// About the deployment, like the two above: the step waits for the fix with
	// the reason on its run, and fails with it once the wait is over.
	sender_domain_unverified: (detail) => ({
		status: 'failed',
		reason: 'domain_not_verified',
		error: detail ?? "The default sender's domain is not a verified sending domain.",
	}),
};

export const emailStepModule: StepModule<'email', EmailStepConfig> = {
	kind: 'email',
	parseConfig(raw) {
		if (!raw || typeof raw !== 'object') {
			throw new Error('email step: config must be an object');
		}
		const r = raw as Record<string, unknown>;
		if (typeof r['emailTemplateId'] !== 'string') {
			throw new Error('email step: emailTemplateId must be a string');
		}
		return {
			emailTemplateId: r['emailTemplateId'],
			subjectOverride: typeof r['subjectOverride'] === 'string' ? r['subjectOverride'] : undefined,
		};
	},
	async enrichForQuery(ctx, config) {
		if (!config.emailTemplateId) return {};
		const template = await getLive(ctx, config.emailTemplateId as Id<'emailTemplates'>);
		// The step list names the email and nothing more. The body, its block JSON
		// and the translations would travel once per step on every change.
		return { emailTemplate: template && { _id: template._id, name: template.name } };
	},
	async execute(ctx: ActionCtx, args: StepExecuteArgs<EmailStepConfig>): Promise<StepOutcome> {
		const { config, contact, automation } = args;

		if (!config.emailTemplateId) {
			return {
				status: 'failed',
				reason: 'template_missing',
				error: 'No email template configured',
			};
		}

		const template = await ctx.runQuery(
			internal.automations.stepExecutorQueries.getEmailTemplateForStep,
			{ templateId: config.emailTemplateId as Id<'emailTemplates'> }
		);

		if (!template) {
			return { status: 'failed', reason: 'template_missing', error: 'Email template not found' };
		}
		// The same choice a campaign makes for this contact. A retry may choose
		// again, but only until the intake has written this step run's one Send.
		const content = templateContentForLanguage(template, contact.language);
		if (!content) {
			return {
				status: 'failed',
				reason: 'template_empty',
				error: 'Email template has no HTML content',
			};
		}

		const orgSettings = await ctx.runQuery(
			internal.automations.stepExecutorQueries.getInstanceSettings
		);

		if (!orgSettings?.defaultFromEmail) {
			return {
				status: 'failed',
				reason: 'no_default_sender',
				error:
					'Email sender not configured. Please set a default sender email in organization settings.',
			};
		}

		// Email step can only run for contacts with an email address. Contacts
		// that arrived via phone/SMS/WhatsApp/generic have no email and this
		// step is a no-op for them — fail explicitly so the automation log
		// reflects why the dispatch was skipped.
		if (!contact.email) {
			return {
				status: 'failed',
				reason: 'contact_no_email',
				error: 'Contact has no email address',
			};
		}
		const contactEmail = contact.email;

		const fromEmail = orgSettings.defaultFromEmail;
		const fromName = orgSettings.defaultFromName;
		const subject = config.subjectOverride || content.subject;

		// Personalize subject + body for the automation kind. The composer
		// substitutes the contact's variables (name and custom properties); the result is
		// passed straight to the Send producer below, and the worker adds the
		// unsubscribe header pair and footer at dispatch.
		const stepTemplate = {
			subject,
			htmlContent: content.htmlContent,
			plainTextContent: content.plainTextContent,
		};
		const properties = (await loadPropertyValues(ctx, stepTemplate, [contact._id])).get(
			contact._id
		);
		const composed = composeForSend({
			kind: 'automation',
			template: stepTemplate,
			contactInfo: {
				email: contactEmail,
				firstName: contact.firstName,
				lastName: contact.lastName,
				...(properties ? { properties } : {}),
			},
		});
		const personalizedSubject = composed.subject;
		const personalizedHtml = composed.html;
		const from = formatFromAddress(fromEmail, fromName);

		// Hand the send to the Non-campaign send intake (module): it runs the
		// shared gate sequence (abuse → provider-ready → suppression), resolves
		// the provider route in its own transaction, inserts the
		// `transactionalSends` row (kind='automation') and enqueues it on the
		// transactional pool. Routing the automation send through that intake +
		// the worker means the Send lifecycle owns the worker outcome — provider
		// health, the sendingReputation denominator, and the
		// blocklist-on-hard-bounce effect now all fire for automation emails,
		// which the old direct-dispatch path silently skipped.
		//
		// NO route resolution here. Running `resolveSendRouteOrHold` in this step and
		// passing `providerType`/`ipPool` down would resolve the same message
		// twice — once from an action that cannot see the row it is about — for a
		// value the worker treats as a fallback. The intake resolves it in the same
		// transaction as the insert, and nothing above the intake reads a route, so
		// this step needs none of its own.
		//
		// Automation email steps are MARKETING mail (drip series, broadcasts), so
		// they must carry a `List-Unsubscribe` header to satisfy Gmail/Yahoo's
		// 2024 bulk-sender rule. The header's HMAC token is Node-only, so we hand
		// the worker `convexSiteUrl` + `contactId` and let it build + merge the
		// RFC 8058 one-click header. The one-click endpoint removes the contact
		// across all topics, as it does for a campaign sent to a topic, so it
		// stops this mail whether or not the automation belongs to a topic. The same bulk-sender rules and CAN-SPAM want a
		// visible opt-out in the body too; the worker renders that footer from
		// `siteUrl`, the web app whose unsubscribe and preference pages it links.
		const convexSiteUrl = getOptional('CONVEX_SITE_URL');
		const siteUrl = getOptional('SITE_URL');
		const senderAddress = senderPostalAddress(orgSettings.brandKit);
		let outcome: NonCampaignIntakeOutcome;
		try {
			outcome = await ctx.runMutation(internal.delivery.nonCampaignIntake.intake, {
				kind: 'automation',
				email: contactEmail,
				contactId: contact._id,
				automationId: automation._id,
				subject: personalizedSubject,
				html: personalizedHtml,
				// Only a stored text body: without one the worker derives the text part
				// from the html, once the unsubscribe link in it is resolved.
				...(content.plainTextContent?.trim() ? { text: composed.text } : {}),
				from,
				...(convexSiteUrl ? { listUnsubscribe: true, convexSiteUrl } : {}),
				...(siteUrl ? { siteUrl } : {}),
				// The footer's labels in the body's language, and the brand kit's
				// postal address.
				footerLanguage: content.resolvedLanguage,
				...(senderAddress ? { senderAddress } : {}),
				// The step run is the intake's idempotency key: a retried or
				// recovered attempt of this step gets its first Send back.
				automationStepRunId: args.stepRunId,
			});
		} catch (error) {
			// Every REFUSAL is now a typed `{ ok: false }` return, so anything that
			// still throws is an infrastructure fault (an OCC conflict, a transient
			// routing deferral crossing the mutation boundary) — never a policy
			// decision. Nothing is classified by matching the message any more.
			return {
				status: 'failed',
				reason: 'unknown',
				error: error instanceof Error ? error.message : 'Unknown email error',
			};
		}

		if (!outcome.ok) return REJECTION_STEP_OUTCOME[outcome.reason](outcome.detail);

		// `completed` here means the send was ENQUEUED (a queued Send row
		// exists); the actual provider dispatch + lifecycle transition happen
		// asynchronously on the transactional pool.
		return { status: 'completed', emailSendId: outcome.sendId };
	},
};

export type { Doc };
