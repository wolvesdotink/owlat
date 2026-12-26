/**
 * Email template lifecycle (module) — single writer of
 * `emailTemplates.status` and its companion fields (`publishedAt`,
 * `htmlContent`, `htmlTranslations`), plus the only place that inserts
 * `emailTemplates` rows. Deletion (Recently deleted, restore and the purge)
 * belongs to `./deletion.ts`; `remove` here delegates to it.
 *
 * Two states: `draft | published`. No content-scan gate (marketing
 * templates are scanned at send time by the Campaign send orchestrator;
 * a publish-time scan would be redundant).
 *
 * Sibling of the **Transactional email lifecycle (module)** which owns
 * a parallel-shape 3-state graph on the `transactionalEmails` table.
 *
 * Effects:
 *   audit_log                    — fires on every transition + create +
 *                                  duplicate.
 *   update_block_usage_counts    — fires on create/duplicate and on any
 *                                  transition that swaps content.
 */

import { v } from 'convex/values';
import { emailTemplateTypeValidator } from '../lib/convexValidators';
import type { MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import type { Doc, Id } from '../_generated/dataModel';
import { recordAuditLog, type AuditAction } from '../lib/auditLog';
import { defineLifecycle, refuse } from '../lib/lifecycle';
import { applyUsageCountDelta } from '../emailBlocks/module';
import { softDeleteTemplate } from './deletion';
import { getLive } from '../lib/softDelete';
import { buildSearchableText } from '../lib/queryHelpers';
import { templateNameSortKey } from './listing';
import { recordListingCounter } from '../lib/listingCounters';
import { duplicateEmailFields } from '../lib/publishableEmail';
import { loadEmailTheme, renderForWrite } from '../lib/publishableEmailRender';
import { sanitizeStoredBlocksJson } from '../lib/emailContentSanitize';
import { CURRENT_CONTENT_BLOCK_VERSION, CURRENT_RENDERER_VERSION } from '../lib/constants';

// ─── Types ──────────────────────────────────────────────────────────────────

export type EmailTemplateStatus = 'draft' | 'published';

type EmailTemplateTransitionInput =
	| {
			to: 'published';
			at: number;
			htmlContent: string;
			htmlTranslations?: string;
			/** Set when the publish stores the caller's HTML (`publishedRender`). */
			rendererVersion?: number;
	  }
	| { to: 'draft'; at: number };

type EmailTemplateTransitionOutcome =
	| {
			ok: true;
			applied: 'transitioned' | 'recorded';
			from: EmailTemplateStatus;
			to: EmailTemplateStatus;
			templateId: Id<'emailTemplates'>;
	  }
	| {
			ok: false;
			reason: 'template_not_found' | 'illegal_edge';
			from?: EmailTemplateStatus;
			to?: EmailTemplateStatus;
	  };

type EmailTemplateCreateOutcome = {
	ok: true;
	templateId: Id<'emailTemplates'>;
};

type EmailTemplateDuplicateOutcome =
	| { ok: true; templateId: Id<'emailTemplates'> }
	| { ok: false; reason: 'template_not_found' };

type EmailTemplateRemoveOutcome = { ok: true } | { ok: false; reason: 'template_not_found' };

// ─── Validators ─────────────────────────────────────────────────────────────

const transitionInputValidator = v.union(
	v.object({
		to: v.literal('published'),
		at: v.number(),
		htmlContent: v.string(),
		htmlTranslations: v.optional(v.string()),
		rendererVersion: v.optional(v.number()),
	}),
	v.object({ to: v.literal('draft'), at: v.number() })
);

// ─── Legal-edges graph ──────────────────────────────────────────────────────
//
// The graph and the dispatcher preamble that reads it live in the generic
// lifecycle core (`lib/lifecycle.ts`); the reducers and effects below
// stay here. `reportsTerminalRefusals` is off — neither state is terminal
// (publish and unpublish are both reversible) and the published outcome union
// carries only `illegal_edge`.

const EMAIL_TEMPLATE_LIFECYCLE = defineLifecycle<EmailTemplateStatus>({
	draft: ['published'],
	published: ['draft'],
});

// ─── Effects ────────────────────────────────────────────────────────────────

type Effect =
	| {
			kind: 'audit_log';
			action: AuditAction;
			templateId: Id<'emailTemplates'>;
			userId: string;
			details: Record<string, string | number | boolean | null>;
	  }
	| {
			kind: 'update_block_usage_counts';
			previousIds: string[];
			nextIds: string[];
	  };

type ReducerResult = {
	patch: Record<string, unknown>;
	effects: Effect[];
	applied: 'transitioned' | 'recorded';
};

// ─── Reducer ────────────────────────────────────────────────────────────────

function reduce(
	template: Doc<'emailTemplates'>,
	input: EmailTemplateTransitionInput,
	userId: string
): ReducerResult {
	const from = template.status as EmailTemplateStatus;

	if (from === input.to) {
		// Idempotent — record the attempt via audit log, no patch.
		return {
			patch: {},
			effects: [
				{
					kind: 'audit_log',
					action: auditActionFor(input.to),
					templateId: template._id,
					userId,
					details: {
						previousStatus: from,
						newStatus: input.to,
						applied: 'recorded',
					},
				},
			],
			applied: 'recorded',
		};
	}

	const patch = buildPatch(input);
	const effects: Effect[] = [
		{
			kind: 'audit_log',
			action: auditActionFor(input.to),
			templateId: template._id,
			userId,
			details: {
				previousStatus: from,
				newStatus: input.to,
				applied: 'transitioned',
			},
		},
	];

	return { patch, effects, applied: 'transitioned' };
}

function auditActionFor(to: EmailTemplateStatus): AuditAction {
	switch (to) {
		case 'published':
			return 'email_template.published';
		case 'draft':
			return 'email_template.unpublished';
	}
}

function buildPatch(input: EmailTemplateTransitionInput): Record<string, unknown> {
	switch (input.to) {
		case 'published':
			return {
				status: 'published',
				htmlContent: input.htmlContent,
				htmlTranslations: input.htmlTranslations,
				...(input.rendererVersion !== undefined && { rendererVersion: input.rendererVersion }),
				publishedAt: input.at,
				updatedAt: input.at,
			};
		case 'draft':
			return {
				status: 'draft',
				publishedAt: undefined,
				updatedAt: input.at,
			};
	}
}

// ─── Effect runner ──────────────────────────────────────────────────────────

async function applyEffects(ctx: MutationCtx, effects: ReadonlyArray<Effect>): Promise<void> {
	for (const effect of effects) {
		switch (effect.kind) {
			case 'audit_log': {
				await recordAuditLog(ctx, {
					userId: effect.userId,
					action: effect.action,
					resource: 'email_template',
					resourceId: effect.templateId,
					details: effect.details,
				});
				break;
			}
			case 'update_block_usage_counts': {
				await applyUsageCountDelta(ctx, effect.previousIds, effect.nextIds);
				break;
			}
		}
	}
}

// ─── Dispatcher ─────────────────────────────────────────────────────────────

async function dispatch(
	ctx: MutationCtx,
	template: Doc<'emailTemplates'>,
	input: EmailTemplateTransitionInput,
	userId: string
): Promise<EmailTemplateTransitionOutcome> {
	const from = template.status as EmailTemplateStatus;
	const verdict = EMAIL_TEMPLATE_LIFECYCLE.classify(from, input.to);

	if (verdict.kind === 'refused') {
		return refuse(verdict);
	}

	const result = reduce(template, input, userId);

	if (Object.keys(result.patch).length > 0) {
		await ctx.db.patch(template._id, result.patch as Partial<Doc<'emailTemplates'>>);
	}
	await applyEffects(ctx, result.effects);

	return {
		ok: true,
		applied: result.applied,
		from,
		to: input.to,
		templateId: template._id,
	};
}

// ─── Public entry points ────────────────────────────────────────────────────

/** What {@link insertEmailTemplate} stores. */
export interface EmailTemplateInsert {
	name: string;
	type: Doc<'emailTemplates'>['type'];
	subject?: string;
	previewText?: string;
	content?: string;
	defaultLanguage?: string;
	linkedBlockIds?: string[];
	userId: string;
	/**
	 * Render `htmlContent` and the text/plain body at insert. A row created
	 * outside the editor has none until its first save, and a campaign send or
	 * test send refuses a template without HTML; a draft written for the user
	 * (AI drafting) has to be previewable and sendable as it is.
	 */
	render?: boolean;
	/** Recorded on the audit row: the draft was written by AI drafting. */
	generatedBy?: 'ai';
}

/**
 * Insert a new `emailTemplates` row at `draft`. The only insert site for
 * `emailTemplates`: `create` below wraps it, and the AI drafting commit
 * (`emailGeneration/commit.ts`) calls it inside its own transaction.
 */
export async function insertEmailTemplate(
	ctx: MutationCtx,
	args: EmailTemplateInsert
): Promise<Id<'emailTemplates'>> {
	const now = Date.now();
	const defaultLanguage = args.defaultLanguage ?? 'en';
	const name = args.name.trim();
	const subject = args.subject?.trim() ?? '';
	const searchableText = buildSearchableText(name, subject);
	const previewText = args.previewText?.trim();
	const content = sanitizeStoredBlocksJson(args.content ?? '[]');
	const rendered = args.render
		? renderForWrite(
				{ content, subject, previewText, defaultLanguage, supportedLanguages: [defaultLanguage] },
				'personalization',
				await loadEmailTheme(ctx)
			)
		: null;

	const templateId = await ctx.db.insert('emailTemplates', {
		name,
		subject,
		previewText,
		content,
		...(rendered
			? { htmlContent: rendered.html, plainTextContent: rendered.plainTextContent }
			: {}),
		type: args.type,
		status: 'draft',
		defaultLanguage,
		supportedLanguages: [defaultLanguage],
		linkedBlockIds: args.linkedBlockIds,
		contentBlockVersion: CURRENT_CONTENT_BLOCK_VERSION,
		rendererVersion: CURRENT_RENDERER_VERSION,
		searchableText,
		nameSortKey: templateNameSortKey(name),
		createdAt: now,
		updatedAt: now,
	});
	await recordListingCounter(ctx, 'templateType', null, { type: args.type });

	const effects: Effect[] = [
		{
			kind: 'audit_log',
			action: 'email_template.created',
			templateId,
			userId: args.userId,
			details: {
				name,
				type: args.type,
				applied: 'transitioned',
				...(args.generatedBy ? { generatedBy: args.generatedBy } : {}),
			},
		},
	];
	if (args.linkedBlockIds && args.linkedBlockIds.length > 0) {
		effects.push({
			kind: 'update_block_usage_counts',
			previousIds: [],
			nextIds: args.linkedBlockIds,
		});
	}
	await applyEffects(ctx, effects);
	return templateId;
}

/** Insert a new `emailTemplates` row at `draft` ({@link insertEmailTemplate}). */
export const create = internalMutation({
	args: {
		name: v.string(),
		type: emailTemplateTypeValidator,
		subject: v.optional(v.string()),
		previewText: v.optional(v.string()),
		content: v.optional(v.string()),
		defaultLanguage: v.optional(v.string()),
		linkedBlockIds: v.optional(v.array(v.string())),
		userId: v.string(),
	},
	handler: async (ctx, args): Promise<EmailTemplateCreateOutcome> => {
		const templateId = await insertEmailTemplate(ctx, args);
		return { ok: true, templateId };
	},
});

/**
 * Apply an email-template status transition. The only writer of
 * `emailTemplates.status` and its companion fields. Atomic with: row
 * patch + audit-log row.
 *
 * Duplicate (`from === to`) returns `applied: 'recorded'` with an
 * audit-log row but no patch. Illegal transitions return
 * `{ ok: false, reason: 'illegal_edge' }` — never thrown.
 */
export const transition = internalMutation({
	args: {
		templateId: v.id('emailTemplates'),
		input: transitionInputValidator,
		userId: v.string(),
	},
	handler: async (ctx, args): Promise<EmailTemplateTransitionOutcome> => {
		// A template in Recently deleted cannot be published or unpublished.
		const template = await getLive(ctx, args.templateId);
		if (!template) return { ok: false, reason: 'template_not_found' };
		return await dispatch(ctx, template, args.input, args.userId);
	},
});

/**
 * Duplicate an email template. The copy lands at `draft` regardless of
 * the source's status and carries every content column of the source
 * (`duplicateEmailFields`); `linkedBlockIds` are copied and usage counts are
 * propagated.
 */
export const duplicate = internalMutation({
	args: {
		templateId: v.id('emailTemplates'),
		userId: v.string(),
	},
	handler: async (ctx, args): Promise<EmailTemplateDuplicateOutcome> => {
		const template = await getLive(ctx, args.templateId);
		if (!template) return { ok: false, reason: 'template_not_found' };

		const now = Date.now();
		const newName = `${template.name} (Copy)`;
		const searchableText = buildSearchableText(newName, template.subject);

		const newId = await ctx.db.insert('emailTemplates', {
			...duplicateEmailFields(template, {
				variableType: 'personalization',
				theme: await loadEmailTheme(ctx),
			}),
			name: newName,
			status: 'draft',
			searchableText,
			nameSortKey: templateNameSortKey(newName),
			createdAt: now,
			updatedAt: now,
		});
		await recordListingCounter(ctx, 'templateType', null, { type: template.type });

		const effects: Effect[] = [
			{
				kind: 'audit_log',
				action: 'email_template.duplicated',
				templateId: newId,
				userId: args.userId,
				details: {
					sourceTemplateId: args.templateId,
					name: newName,
					applied: 'transitioned',
				},
			},
		];
		if (template.linkedBlockIds && template.linkedBlockIds.length > 0) {
			effects.push({
				kind: 'update_block_usage_counts',
				previousIds: [],
				nextIds: template.linkedBlockIds,
			});
		}
		await applyEffects(ctx, effects);

		return { ok: true, templateId: newId };
	},
});

/**
 * Delete an email template: it moves to Recently deleted, restorable for 30
 * days (`emailTemplates/deletion.ts` owns the stamp, the block usage counts,
 * the co-editing cleanup and the purge). Deleting one already there is a no-op.
 */
export const remove = internalMutation({
	args: {
		templateId: v.id('emailTemplates'),
		userId: v.string(),
	},
	handler: async (ctx, args): Promise<EmailTemplateRemoveOutcome> => {
		const template = await ctx.db.get(args.templateId);
		if (!template) return { ok: false, reason: 'template_not_found' };
		await softDeleteTemplate(ctx, template, args.userId);
		return { ok: true };
	},
});
