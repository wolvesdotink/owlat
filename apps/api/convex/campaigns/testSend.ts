'use node';

import { v } from 'convex/values';
import { authedAction } from '../lib/authedFunctions';
import type { ActionCtx } from '../_generated/server';
import { internal } from '../_generated/api';
import type { FunctionArgs } from 'convex/server';
import type { TestSendCommit } from './testSendCommit';
import { loadPropertyPlaceholders } from '../contacts/personalizationValues';
import { composeForSend, type TestComposeInput } from '../delivery/sendComposition';
import { transformHtml } from '../delivery/sendComposition/transform';
import {
	testPreviewFooterUrls,
	testPreviewListUnsubscribeHeader,
} from '../delivery/testPreviewLinks';
import { getOptional } from '../lib/env';
import { formatFromAddress } from '../lib/emailProviders/domainVerification';
import { senderNotAllowedMessage } from './senders';
import { assertRepeatsFit, sampleRequestData } from './testSendContent';
import { loadPromotionMarkup } from './gmailPromotion';
import { assertCampaignsEnabledInAction } from './_helpers';
import { isValidEmail } from '../lib/inputGuards';
import {
	throwNotFound,
	throwInvalidInput,
	throwInvalidState,
	throwInternal,
	throwForbidden,
	throwRateLimited,
} from '../_utils/errors';
import { isLive } from '../lib/softDelete';

/**
 * The one commit of a test send (`campaigns/testSendCommit.ts`): the verified
 * sending domain, the sender gate, the rate limit, the member-inbox check and
 * the queued Sends. Throws the gate's refusal; a missing delivery provider is returned, because the two
 * actions report it differently.
 */
async function queueTestSends(
	ctx: Pick<ActionCtx, 'runMutation'>,
	args: FunctionArgs<typeof internal.campaigns.testSendCommit.commitTestSends>
): Promise<Extract<TestSendCommit, { kind: 'queued' | 'no_provider' }>> {
	const outcome = await ctx.runMutation(internal.campaigns.testSendCommit.commitTestSends, args);
	if (outcome.kind === 'domain_not_verified') throwInvalidState(outcome.message);
	if (outcome.kind === 'sender_not_allowed') {
		throwForbidden(senderNotAllowedMessage(args.fromEmail));
	}
	if (outcome.kind === 'rate_limited') {
		throwRateLimited(
			'Too many test emails — please wait a moment and try again.',
			outcome.retryAfter
		);
	}
	if (outcome.kind === 'recipient_not_member') {
		throwForbidden(
			`Test emails can only be sent to your organization's own member addresses. "${outcome.email}" is not a member of this organization.`
		);
	}
	return outcome;
}

/**
 * What a marketing preview adds so it shows what recipients get: the footer
 * (in the body's language, with the sender's postal address) and the one-click
 * header pair, all pointing at preview targets that act on nobody
 * (`delivery/testPreviewLinks.ts`).
 */
async function marketingPreview(
	ctx: Pick<ActionCtx, 'runQuery'>,
	language: string | undefined
): Promise<Pick<TestComposeInput, 'footer' | 'listUnsubscribeHeader'>> {
	const urls = testPreviewFooterUrls(getOptional('SITE_URL'));
	const listUnsubscribeHeader = testPreviewListUnsubscribeHeader(getOptional('CONVEX_SITE_URL'));
	const senderAddress = urls
		? await ctx.runQuery(internal.campaigns.sendQueries.getSenderAddress, {})
		: undefined;
	return {
		...(urls
			? {
					footer: {
						...urls,
						...(language ? { language } : {}),
						...(senderAddress ? { senderAddress } : {}),
					},
				}
			: {}),
		...(listUnsubscribeHeader ? { listUnsubscribeHeader } : {}),
	};
}

/** The composed preview as the test-send commit queues it: footer applied, no tracking. */
function previewMessage(composed: ReturnType<typeof composeForSend>) {
	return {
		html: composed.transformConfig
			? transformHtml(composed.html, composed.transformConfig)
			: composed.html,
		text: composed.text,
		...(Object.keys(composed.headers).length > 0 ? { headers: composed.headers } : {}),
	};
}

// Action to send a test email for a campaign
// all-members: sending a test email is the emails:test capability (all members);
// the sending domain must be verified.
export const sendTestEmail = authedAction({
	args: {
		campaignId: v.id('campaigns'),
		testEmail: v.string(),
		language: v.optional(v.string()), // Optional language for preview
	},
	handler: async (
		ctx,
		args
	): Promise<{
		success: boolean;
		id?: string;
		message: string;
		language: string;
	}> => {
		await assertCampaignsEnabledInAction(ctx);

		// Get campaign details
		const campaign = await ctx.runQuery(internal.campaigns.sendQueries.getCampaignForSending, {
			campaignId: args.campaignId,
		});

		if (!isLive(campaign)) {
			throwNotFound('Campaign');
		}

		if (!campaign.emailTemplateId) {
			throwInvalidState('Campaign has no email template');
		}

		if (!campaign.fromEmail) {
			throwInvalidState('Campaign has no from email');
		}

		// Get email template content for specified language (or default)
		const langContent = await ctx.runQuery(
			internal.campaigns.sendQueries.getEmailTemplateForLanguage,
			{
				templateId: campaign.emailTemplateId,
				language: args.language,
			}
		);

		if (!langContent) {
			throwNotFound('Email template');
		}

		if (!langContent.htmlContent) {
			throwInvalidState('Email template has no HTML content. Please save the template first.');
		}

		// Build from address
		const from = formatFromAddress(campaign.fromEmail, campaign.fromName);

		// Subject line (campaign subject overrides template subject, else use language-specific)
		const subject = campaign.subject ?? langContent.subject;

		// Test contact with sample data
		const testContact = {
			email: args.testEmail,
			firstName: 'Test',
			lastName: 'User',
		};

		// Compose subject + body for the test kind: the footer and one-click
		// pair a real send carries, with preview links, and no tracking.
		const template = {
			subject,
			htmlContent: langContent.htmlContent,
			plainTextContent: langContent.plainTextContent,
		};
		const composed = composeForSend({
			kind: 'test',
			template,
			sampleContact: testContact,
			propertyPlaceholders: await loadPropertyPlaceholders(ctx, template),
			...(await marketingPreview(ctx, langContent.resolvedLanguage)),
			gmailPromotionMarkup: await loadPromotionMarkup(ctx, campaign),
		});

		// Add test email indicator with language info
		const langSuffix = args.language ? ` (${args.language.toUpperCase()})` : '';
		const testSubject = `[TEST${langSuffix}] ${composed.subject}`;

		// COMMIT. Queue a durable test Send through the normal worker → governed
		// dispatch → completion chain, behind the sender, rate-limit and
		// member-inbox gates. The action reports queue acceptance, not delivery.
		const queued = await queueTestSends(ctx, {
			fromEmail: campaign.fromEmail,
			from,
			replyTo: campaign.replyTo,
			subject: testSubject,
			...previewMessage(composed),
			recipients: [args.testEmail],
		});
		if (queued.kind === 'no_provider') throwInvalidState(queued.message);

		return {
			success: true,
			id: queued.sendIds[0],
			message: `Test email queued for ${args.testEmail}`,
			language: langContent.resolvedLanguage,
		};
	},
});

// Action to send a test email directly from the email editor (works with templates, transactional emails, and blocks)
// authz: `testSendContent.renderEditorTest` requires templates:manage, as a
// save of the same blocks does; the sending domain must be verified.
// flag-exempt: the template, block and transactional editors send tests
// through it, and none of them depends on `campaigns`.
export const sendTestEmailFromTemplate = authedAction({
	args: {
		templateId: v.optional(v.id('emailTemplates')), // Optional - not required for transactional emails or blocks
		// The blocks on the editor's canvas as JSON, unsaved edits included: the
		// test is rendered from them on the server. Optional only so that an
		// editor of the previous release, which sends none, is told to reload.
		content: v.optional(v.string()),
		// Accepted for older clients and ignored: no client HTML is sent.
		htmlContent: v.optional(v.string()),
		subject: v.string(),
		// Omitted, the stored preview text of the email.
		previewText: v.optional(v.string()),
		// Omitted, the stored light-only choice of the email; null follows the brand kit.
		isLightOnly: v.optional(v.union(v.boolean(), v.null())),
		// The author's own text/plain body; omitted or empty, the generated one.
		plainTextOverride: v.optional(v.string()),
		// Omitted, the email's default language.
		language: v.optional(v.string()),
		testEmails: v.array(v.string()),
		fromEmail: v.string(),
		fromName: v.optional(v.string()),
		sampleData: v.optional(
			v.object({
				firstName: v.optional(v.string()),
				lastName: v.optional(v.string()),
				email: v.optional(v.string()),
			})
		),
		dataVariables: v.optional(v.record(v.string(), v.string())),
		// The transactional editor's test: sent from that email's resolved
		// sender (`commitTestSends`), not from `fromEmail`.
		transactionalEmailId: v.optional(v.id('transactionalEmails')),
	},
	handler: async (ctx, args) => {
		// Validate test emails
		if (args.testEmails.length === 0) {
			throwInvalidInput('At least one test email address is required');
		}

		if (args.testEmails.length > 5) {
			throwInvalidInput('Maximum 5 test email addresses allowed');
		}

		// Validate email format
		for (const email of args.testEmails) {
			if (!isValidEmail(email)) {
				throwInvalidInput(`Invalid email address: ${email}`);
			}
		}

		if (args.content === undefined) {
			throwInvalidInput('This editor is out of date. Reload the page and send the test again.');
		}

		// Build from address
		const from = formatFromAddress(args.fromEmail, args.fromName);

		// Sample contact data for personalization (merge custom data variables)
		const sampleContact: Record<string, string> = {
			email: args.sampleData?.email || args.testEmails[0] || 'test@example.com',
			firstName: args.sampleData?.firstName || 'Test',
			lastName: args.sampleData?.lastName || 'User',
			...args.dataVariables,
		};

		const content = await ctx.runQuery(internal.campaigns.testSendContent.renderEditorTest, {
			templateId: args.templateId,
			transactionalEmailId: args.transactionalEmailId,
			content: args.content,
			subject: args.subject,
			previewText: args.previewText,
			isLightOnly: args.isLightOnly,
			plainTextOverride: args.plainTextOverride,
			language: args.language,
		});
		const template = {
			subject: content.subject,
			htmlContent: content.htmlContent,
			plainTextContent: content.plainTextContent,
		};

		// A transactional email composes as its real sends do, so its conditions
		// and repeats resolve against the sample data. A marketing email
		// (campaigns and automations send it) previews with the footer and
		// one-click pair its recipients get; a saved block without them.
		let composed: ReturnType<typeof composeForSend>;
		if (args.transactionalEmailId) {
			const dataVariables = sampleRequestData(sampleContact, content.dataVariablesSchema);
			assertRepeatsFit(content, dataVariables);
			composed = composeForSend({ kind: 'transactional', template, dataVariables });
		} else {
			composed = composeForSend({
				kind: 'test',
				template,
				sampleContact,
				propertyPlaceholders: await loadPropertyPlaceholders(ctx, template),
				...(content.isMarketing ? await marketingPreview(ctx, content.language) : {}),
			});
		}
		const langSuffix = content.isTranslation ? ` (${content.language?.toUpperCase()})` : '';
		const personalizedSubject = `[TEST${langSuffix}] ${composed.subject}`;

		// COMMIT. One queued test Send per recipient, behind the sender,
		// rate-limit and member-inbox gates (a non-member recipient refuses the
		// whole call, so the preview cannot relay to an arbitrary address). All
		// recipients are queued or none is.
		const queued = await queueTestSends(ctx, {
			fromEmail: args.fromEmail,
			from,
			subject: personalizedSubject,
			...previewMessage(composed),
			recipients: args.testEmails,
			...(args.transactionalEmailId ? { transactionalEmailId: args.transactionalEmailId } : {}),
		});
		if (queued.kind === 'no_provider') {
			throwInternal(
				`Failed to send test emails: ${args.testEmails
					.map((email) => `${email}: ${queued.message}`)
					.join(', ')}`
			);
		}
		const results: Array<{ email: string; success: boolean; error?: string }> = args.testEmails.map(
			(email) => ({ email, success: true })
		);

		return {
			success: true,
			results,
			message: `Test email${results.length > 1 ? 's' : ''} queued for ${args.testEmails.join(', ')}`,
		};
	},
});
