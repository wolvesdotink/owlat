/**
 * The writes behind the marketing template editor: the editable-field update,
 * publish and unpublish. The dashboard mutations in `emails.ts` and the public
 * API (`publicApi/templates.ts`) both call these, so a template written either
 * way is checked, sanitised, rendered, scanned, versioned and audited alike.
 * Each caller does its own authorisation first and passes the actor the audit
 * log names.
 */

import { internal } from '../_generated/api';
import type { Doc } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { throwInvalidState, throwNotFound } from '../_utils/errors';
import { recordAuditLog } from '../lib/auditLog';
import { assertContentRevision } from '../lib/contentRevision';
import {
	assertEditableForPublishableChange,
	buildEditablePatch,
	publishedRender,
	type EditableEmailArgs,
} from '../lib/publishableEmail';
import { loadEmailTheme } from '../lib/publishableEmailRender';
import { templateNameSortKey } from './listing';
import { scanLiveTemplateWrite } from './liveContentScan';
import { captureTemplateVersion } from './versions';

/** What an update may change on a template. */
export interface TemplateEdit extends EditableEmailArgs {
	/** Allow editing publishable content on a `published` row. */
	forceWhilePublished?: boolean;
	/** Refuse the write with `conflict` when the row's revision moved on. */
	expectedContentRevision?: number;
	/** The editor's background save of a draft (`versions.ts`). */
	autosave?: boolean;
}

/** Apply an edit to a template and return the content revision it stored. */
export async function applyTemplateEdit(
	ctx: MutationCtx,
	template: Doc<'emailTemplates'>,
	args: TemplateEdit,
	actorUserId: string
): Promise<number> {
	assertEditableForPublishableChange(template, 'Template', args.forceWhilePublished);
	assertContentRevision(template, args.expectedContentRevision);

	const patch = await buildEditablePatch(ctx, template, args, {
		noun: 'Template',
		variableType: 'personalization',
		searchableFields: ['name', 'subject'],
	});
	const updates = {
		...patch,
		...(patch.name !== undefined && { nameSortKey: templateNameSortKey(patch.name) }),
	};

	await ctx.db.patch(template._id, updates);
	if (updates.htmlContent !== undefined) {
		await scanLiveTemplateWrite(ctx, template._id, 'editor');
	}

	// Persisted version history (the editor's undo stack dies with the tab).
	// Snapshot the POST-patch row, in this transaction, so a rolled-back save
	// leaves no version claiming content that was never stored. Identical
	// consecutive saves dedupe inside `captureTemplateVersion`.
	const capture = await captureTemplateVersion(ctx, {
		template: { ...template, ...updates },
		trigger: 'save',
		userId: actorUserId,
		autosave: args.autosave,
	});

	// An autosave that continues this person's editing burst (see the history
	// row above) was already recorded when the burst began.
	if (!capture.continuesBurst) {
		const changedFields = Object.keys(updates).filter(
			(k) => k !== 'updatedAt' && k !== 'contentRevision'
		);
		await recordAuditLog(ctx, {
			userId: actorUserId,
			action: 'email_template.updated',
			resource: 'email_template',
			resourceId: template._id,
			details: { changedFields: changedFields.join(', ') },
		});
	}
	return updates.contentRevision;
}

/** Render a template from its stored blocks and publish it. */
export async function publishTemplate(
	ctx: MutationCtx,
	template: Doc<'emailTemplates'>,
	actorUserId: string,
	expectedContentRevision?: number
): Promise<void> {
	assertContentRevision(template, expectedContentRevision, 'publish');
	const { html, plainTextContent } = publishedRender(template, {
		variableType: 'personalization',
		theme: await loadEmailTheme(ctx),
	});
	// The transition leaves the HTML of a published row as it is, and so its text.
	if (plainTextContent !== undefined && template.status !== 'published') {
		await ctx.db.patch(template._id, { plainTextContent });
	}

	const outcome = await ctx.runMutation(internal.emailTemplates.lifecycle.transition, {
		templateId: template._id,
		input: { to: 'published', at: Date.now(), ...html },
		userId: actorUserId,
	});
	if (!outcome.ok) {
		if (outcome.reason === 'template_not_found') throwNotFound('Email template');
		throwInvalidState(`Cannot publish template: ${outcome.reason}`);
	}

	// Record what was published, even when the content is byte-identical to
	// the last save — "this is the version that went live" is the event the
	// history exists to answer.
	const published = await ctx.db.get(template._id);
	if (published) {
		await captureTemplateVersion(ctx, {
			template: published,
			trigger: 'publish',
			userId: actorUserId,
		});
	}
}

/** Return a template to draft. */
export async function unpublishTemplate(
	ctx: MutationCtx,
	templateId: Doc<'emailTemplates'>['_id'],
	actorUserId: string
): Promise<void> {
	const outcome = await ctx.runMutation(internal.emailTemplates.lifecycle.transition, {
		templateId,
		input: { to: 'draft', at: Date.now() },
		userId: actorUserId,
	});
	if (!outcome.ok) {
		if (outcome.reason === 'template_not_found') throwNotFound('Email template');
		throwInvalidState(`Cannot unpublish template: ${outcome.reason}`);
	}
}
