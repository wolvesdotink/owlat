/**
 * Whether a change to a template, a transactional email or a saved block would
 * reach recipients.
 *
 * `templates:write` alone is a draft-only key: it may prepare content, and a
 * person or a key with `templates:publish` puts it live. "Published" is not
 * enough to tell the two apart. A campaign and an automation send a template
 * whatever its status, and an edit of a saved block is written into every
 * email that links it. So these checks ask what is being sent.
 */

import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { throwForbidden } from '../_utils/errors';
import { resolveVariantBSource } from '../campaigns/sendPlanning';

// bounded: campaigns waiting to go out or going out. A full page counts as in
// use, so a campaign past the cap never lets a draft-only key through.
const ACTIVE_CAMPAIGN_SCAN = 200;

// bounded: the steps that name one template, with the same rule for a full page.
const TEMPLATE_STEP_SCAN = 500;

const ACTIVE_CAMPAIGN_STATUSES = ['scheduled', 'sending', 'pending_review'] as const;

/** Why an edit of `template` reaches recipients, or null while nothing sends it. */
async function templateUse(
	ctx: MutationCtx,
	template: Doc<'emailTemplates'>
): Promise<string | null> {
	if (template.status === 'published') return 'it is published';
	for (const status of ACTIVE_CAMPAIGN_STATUSES) {
		const campaigns = await ctx.db
			.query('campaigns')
			.withIndex('by_deleted_at_and_status_and_updated_at', (q) =>
				q.eq('deletedAt', undefined).eq('status', status)
			)
			.take(ACTIVE_CAMPAIGN_SCAN);
		if (
			campaigns.length === ACTIVE_CAMPAIGN_SCAN ||
			campaigns.some(
				(campaign) =>
					campaign.emailTemplateId === template._id ||
					resolveVariantBSource(campaign).templateId === template._id
			)
		) {
			return 'a scheduled or sending campaign uses it';
		}
	}
	const steps = await ctx.db
		.query('automationSteps')
		.withIndex('by_email_template', (q) => q.eq('config.emailTemplateId', template._id))
		.take(TEMPLATE_STEP_SCAN);
	if (steps.length === TEMPLATE_STEP_SCAN) return 'an active automation sends it';
	for (const step of steps) {
		// A step retyped away from email keeps its old config, and sends nothing.
		if (step.stepType !== 'email') continue;
		const automation = await ctx.db.get(step.automationId);
		if (automation?.status === 'active' && automation.deletedAt === undefined) {
			return 'an active automation sends it';
		}
	}
	return null;
}

function refuseWithoutPublish(what: string, why: string): never {
	throwForbidden(
		`This API key is missing the required scope: templates:publish. Changing this ${what} needs it, because ${why}.`,
		{ reason: 'missing_scope', scope: 'templates:publish' }
	);
}

/** Refuse a change to a template that is being sent, unless the key may publish. */
export async function assertMayChangeTemplate(
	ctx: MutationCtx,
	template: Doc<'emailTemplates'>,
	canPublish: boolean
): Promise<void> {
	if (canPublish) return;
	const why = await templateUse(ctx, template);
	if (why) refuseWithoutPublish('template', why);
}

/**
 * Refuse a change to a transactional email that is live, or that an admin's
 * approval is about to put live, unless the key may publish.
 */
export function assertMayChangeEmail(email: Doc<'transactionalEmails'>, canPublish: boolean): void {
	if (canPublish || email.status === 'draft') return;
	refuseWithoutPublish(
		'email',
		email.status === 'published' ? 'it is published' : 'it is waiting for an admin to publish it'
	);
}

/**
 * Refuse a change to a saved block that a live email links, unless the key may
 * publish. Reads both email tables, as the propagation of the change does; a
 * key that may publish skips the read.
 */
export async function assertMayChangeSavedBlock(
	ctx: MutationCtx,
	blockId: Id<'emailBlocks'>,
	canPublish: boolean
): Promise<void> {
	if (canPublish) return;
	const links = (row: { linkedBlockIds?: string[] }) => row.linkedBlockIds?.includes(blockId);
	const emails = await ctx.db.query('transactionalEmails').collect(); // bounded: transactional-email templates (org-scale library)
	for (const email of emails) {
		if (links(email) && email.status !== 'draft') {
			refuseWithoutPublish('saved block', `the live email "${email.name}" links it`);
		}
	}
	const templates = await ctx.db.query('emailTemplates').collect(); // bounded: email templates (org-scale library)
	for (const template of templates) {
		if (template.deletedAt !== undefined || !links(template)) continue;
		if (await templateUse(ctx, template)) {
			refuseWithoutPublish('saved block', `the template "${template.name}" links it and is in use`);
		}
	}
}
