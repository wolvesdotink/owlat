import { v } from 'convex/values';
import { transactionalMutation, transactionalQuery } from './_helpers';
import { internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import { hasPermission, requirePermission } from '../lib/sessionOrganization';
import {
	getOrThrow,
	throwAlreadyExists,
	throwInternal,
	throwInvalidInput,
	throwInvalidState,
	throwNotFound,
} from '../_utils/errors';
import {
	dataVariableExamplesValidator,
	dataVariablesSchemaValidator,
} from '../lib/convexValidators';
import { assertEditableForPublishableChange } from '../lib/publishableEmail';
import { brandedNewEmailContent } from '../workspaces/brandKit';
import { rendererVersionArg } from '../lib/rendererVersion';
import { loadCoeditSave, markCoeditSaved } from '../emailCoediting/save';
import {
	applyTransactionalEmailEdit,
	examplesToStore,
	publishTransactionalEmail,
	unpublishTransactionalEmail,
} from './editing';

// Data variable type for schema definition
export type DataVariableType = 'string' | 'number' | 'boolean' | 'date' | 'array';

/**
 * List all transactional emails for an organization with optional filtering.
 *
 * Rows hold what the list shows, not the email's content: every API send bumps
 * `sendCount` on the email it used, which sends this whole list again.
 */
// all-members: the transactional template library every role reads; writing
// it needs templates:manage.
export const list = transactionalQuery({
	args: {
		status: v.optional(
			v.union(v.literal('draft'), v.literal('published'), v.literal('pending_review'))
		),
		search: v.optional(v.string()),
		sortBy: v.optional(v.union(v.literal('updatedAt'), v.literal('createdAt'), v.literal('name'))),
		sortOrder: v.optional(v.union(v.literal('asc'), v.literal('desc'))),
	},
	handler: async (ctx, args) => {
		let transactionalEmails = await ctx.db.query('transactionalEmails').collect(); // bounded: transactional-email templates (org-scale library)

		if (args.status) {
			transactionalEmails = transactionalEmails.filter((e) => e.status === args.status);
		}

		// Apply search filter if provided
		if (args.search) {
			const searchLower = args.search.toLowerCase();
			transactionalEmails = transactionalEmails.filter(
				(email) =>
					email.name.toLowerCase().includes(searchLower) ||
					email.slug.toLowerCase().includes(searchLower) ||
					email.subject.toLowerCase().includes(searchLower)
			);
		}

		// Sort based on sortBy and sortOrder
		const sortBy = args.sortBy || 'updatedAt';
		const sortOrder = args.sortOrder || 'desc';

		transactionalEmails.sort((a, b) => {
			let comparison = 0;
			if (sortBy === 'name') {
				comparison = a.name.localeCompare(b.name);
			} else if (sortBy === 'createdAt') {
				comparison = a.createdAt - b.createdAt;
			} else {
				comparison = a.updatedAt - b.updatedAt;
			}
			return sortOrder === 'asc' ? comparison : -comparison;
		});
		return transactionalEmails.map(
			({ _id, name, slug, subject, status, sendCount, createdAt, updatedAt }) => ({
				_id,
				name,
				slug,
				subject,
				status,
				sendCount: sendCount ?? 0,
				createdAt,
				updatedAt,
			})
		);
	},
});

/** Most rows `listRecent` returns, whatever the caller asks for. */
const RECENT_LIMIT_MAX = 10;

/**
 * The most recently updated transactional emails, newest first, with only what
 * a sidebar row shows. The Sending sidebar is mounted on every dashboard page,
 * so it reads this instead of subscribing to the whole `list`.
 */
// all-members: the transactional template library every role reads; writing
// it needs templates:manage.
export const listRecent = transactionalQuery({
	args: { limit: v.number() },
	handler: async (ctx, args) => {
		const limit = Math.max(1, Math.min(Math.floor(args.limit), RECENT_LIMIT_MAX));
		const emails = await ctx.db
			.query('transactionalEmails')
			.withIndex('by_updated_at')
			.order('desc')
			.take(limit);
		return emails.map(({ _id, name, status, updatedAt }) => ({ _id, name, status, updatedAt }));
	},
});

/**
 * Get a single transactional email by ID
 */
// all-members: the transactional template library every role reads; writing
// it needs templates:manage.
export const get = transactionalQuery({
	args: { id: v.id('transactionalEmails') },
	handler: async (ctx, args) => {
		return await ctx.db.get(args.id);
	},
});

/**
 * Count transactional emails by status for an organization
 */
// all-members: the transactional template library every role reads; writing
// it needs templates:manage.
export const countByStatus = transactionalQuery({
	args: {},
	handler: async (ctx) => {
		const allEmails = await ctx.db.query('transactionalEmails').collect(); // bounded: transactional-email templates (org-scale library)

		return {
			total: allEmails.length,
			draft: allEmails.filter((e) => e.status === 'draft').length,
			published: allEmails.filter((e) => e.status === 'published').length,
			pending_review: allEmails.filter((e) => e.status === 'pending_review').length,
		};
	},
});

/**
 * Create a new transactional email
 */
export const create = transactionalMutation({
	args: {
		name: v.string(),
		slug: v.string(),
		subject: v.optional(v.string()),
		content: v.optional(v.string()),
		dataVariablesSchema: v.optional(dataVariablesSchemaValidator),
		defaultLanguage: v.optional(v.string()),
	},
	handler: async (ctx, args, session): Promise<Id<'transactionalEmails'>> => {
		requirePermission(
			hasPermission(session.role, 'templates:manage'),
			'Only owners and admins can create transactional emails'
		);
		const outcome = await ctx.runMutation(internal.transactional.lifecycle.create, {
			name: args.name,
			slug: args.slug,
			subject: args.subject,
			// A blank email starts with the brand kit's logo and footer text. The
			// transactional editor offers no social Block, so the links stay out.
			content:
				args.content ??
				(await brandedNewEmailContent(ctx, undefined, { blockTypes: ['image', 'text'] })),
			dataVariablesSchema: args.dataVariablesSchema,
			defaultLanguage: args.defaultLanguage,
			userId: session.userId,
		});

		if (!outcome.ok) {
			if (outcome.reason === 'invalid_slug_format') {
				throwInvalidInput(
					"Slug must be lowercase alphanumeric with hyphens (e.g., 'welcome-email', 'order-confirmation')"
				);
			}
			if (outcome.reason === 'slug_already_exists') {
				throwAlreadyExists(`A transactional email with slug "${args.slug}" already exists`);
			}
		}
		// At this point outcome must be ok=true.
		if (!outcome.ok) {
			// unreachable — exhaustive narrowing for the compiler.
			throwInternal('Unexpected outcome');
		}
		return outcome.emailId;
	},
});

/**
 * Update a transactional email
 */
export const update = transactionalMutation({
	args: {
		id: v.id('transactionalEmails'),
		name: v.optional(v.string()),
		slug: v.optional(v.string()),
		subject: v.optional(v.string()),
		previewText: v.optional(v.string()),
		// Whether it goes out without dark-mode styles; null follows the brand kit.
		isLightOnly: v.optional(v.union(v.boolean(), v.null())),
		content: v.optional(v.string()),
		// Accepted for older clients and ignored: the server renders the HTML
		// from the stored blocks (lib/publishableEmail.ts buildEditablePatch).
		htmlContent: v.optional(v.string()),
		// text/plain alternative + the author's override, as on `emailTemplates`.
		// An EMPTY `plainTextOverride` reverts to the generated body.
		plainTextContent: v.optional(v.string()),
		plainTextOverride: v.optional(v.string()),
		dataVariablesSchema: v.optional(dataVariablesSchemaValidator),
		showUnsubscribe: v.optional(v.boolean()),
		// Multi-language support fields
		defaultLanguage: v.optional(v.string()),
		supportedLanguages: v.optional(v.array(v.string())),
		translations: v.optional(v.string()),
		// Ignored, like htmlContent: rendered from the translation overlays.
		htmlTranslations: v.optional(v.string()),
		// Ignored, like htmlContent: the stored HTML is stamped with this
		// server's renderer (lib/rendererVersion.ts).
		rendererVersion: rendererVersionArg,
		// IDs of saved blocks linked in this email
		linkedBlockIds: v.optional(v.array(v.string())),
		// File attachments as JSON string
		attachments: v.optional(v.string()),
		// Allow editing publishable content on a `published` row; default `false`.
		forceWhilePublished: v.optional(v.boolean()),
		// The `contentRevision` the caller's payload was built on. When given, the
		// write is refused with `conflict` if the row has moved on since.
		expectedContentRevision: v.optional(v.number()),
		// The co-editing session version the caller has seen. When given and the
		// email has a live session, the session's draft is saved instead of the
		// payload's blocks and shared fields (emailCoediting/save.ts).
		coeditVersion: v.optional(v.number()),
	},
	handler: async (ctx, rawArgs, session) => {
		requirePermission(
			hasPermission(session.role, 'templates:manage'),
			'Only owners and admins can update transactional emails'
		);
		const coedit = await loadCoeditSave(
			ctx,
			{ type: 'transactionalEmail', id: rawArgs.id },
			rawArgs.coeditVersion
		);
		const args = coedit ? { ...rawArgs, ...coedit.overrides } : rawArgs;
		const email = await getOrThrow(ctx, args.id, 'Transactional email');
		const updates = await applyTransactionalEmailEdit(ctx, email, args, session.userId);
		if (coedit) await markCoeditSaved(ctx, coedit, updates.contentRevision);

		// The revision this write stored; the editor builds its next save on it.
		return { id: args.id, contentRevision: updates.contentRevision };
	},
});

/**
 * Publish a transactional email (make it available via API)
 */
export const publish = transactionalMutation({
	args: {
		id: v.id('transactionalEmails'),
		// Ignored: publish uses the row's own HTML, or renders a never-rendered
		// row from its blocks (see `publishedRender`). Still accepted so older
		// clients, which send the row's HTML back, keep working.
		htmlContent: v.optional(v.string()),
		// Ignored, like htmlContent.
		htmlTranslations: v.optional(v.string()),
		// Ignored, like htmlContent: the stored HTML is stamped with this
		// server's renderer (lib/rendererVersion.ts).
		rendererVersion: rendererVersionArg,
		// The `contentRevision` the HTML was rendered from. When given, a row
		// that has moved on is refused with `conflict` instead of going live
		// with HTML that no longer matches its content.
		expectedContentRevision: v.optional(v.number()),
	},
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'templates:manage'),
			'Only owners and admins can publish transactional emails'
		);
		const email = await getOrThrow(ctx, args.id, 'Transactional email');
		await publishTransactionalEmail(ctx, email, session.userId, args.expectedContentRevision);

		return args.id;
	},
});

/**
 * Unpublish a transactional email (return to draft status)
 */
export const unpublish = transactionalMutation({
	args: { id: v.id('transactionalEmails') },
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'templates:manage'),
			'Only owners and admins can unpublish transactional emails'
		);
		const email = await getOrThrow(ctx, args.id, 'Transactional email');

		if (email.status === 'draft') {
			throwInvalidState('Transactional email is already a draft');
		}
		await unpublishTransactionalEmail(ctx, args.id, session.userId);

		return args.id;
	},
});

/**
 * Duplicate a transactional email
 */
export const duplicate = transactionalMutation({
	args: { id: v.id('transactionalEmails') },
	handler: async (ctx, args, session): Promise<Id<'transactionalEmails'>> => {
		requirePermission(
			hasPermission(session.role, 'templates:manage'),
			'Only owners and admins can duplicate transactional emails'
		);
		const outcome = await ctx.runMutation(internal.transactional.lifecycle.duplicate, {
			emailId: args.id,
			userId: session.userId,
		});

		if (!outcome.ok) {
			throwNotFound('Transactional email');
		}
		return outcome.emailId;
	},
});

/**
 * Delete a transactional email
 */
export const remove = transactionalMutation({
	args: { id: v.id('transactionalEmails') },
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'templates:manage'),
			'Only owners and admins can delete transactional emails'
		);
		const outcome = await ctx.runMutation(internal.transactional.lifecycle.remove, {
			emailId: args.id,
			userId: session.userId,
		});

		if (!outcome.ok) {
			throwNotFound('Transactional email');
		}
		return args.id;
	},
});

/**
 * Update data variables schema. `dataVariableExamples`, when given, replaces
 * every variable's example; left out, each stored example stays while it
 * still matches its variable's type.
 */
export const updateSchema = transactionalMutation({
	args: {
		id: v.id('transactionalEmails'),
		dataVariablesSchema: dataVariablesSchemaValidator,
		dataVariableExamples: v.optional(dataVariableExamplesValidator),
		forceWhilePublished: v.optional(v.boolean()),
	},
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'templates:manage'),
			'Only owners and admins can update transactional email schema'
		);
		const email = await getOrThrow(ctx, args.id, 'Transactional email');

		assertEditableForPublishableChange(email, 'Transactional email', args.forceWhilePublished);

		// Validate schema format
		const schema = args.dataVariablesSchema;
		const validTypes: DataVariableType[] = ['string', 'number', 'boolean', 'date', 'array'];

		for (const [key, type] of Object.entries(schema)) {
			// Validate key format
			if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key)) {
				throwInvalidInput(
					`Invalid variable name "${key}". Must start with a letter and contain only letters, numbers, and underscores.`
				);
			}
			// Validate type
			if (!validTypes.includes(type as DataVariableType)) {
				throwInvalidInput(
					`Invalid type "${type}" for variable "${key}". Must be one of: ${validTypes.join(', ')}`
				);
			}
		}

		await ctx.db.patch(args.id, {
			dataVariablesSchema: args.dataVariablesSchema,
			dataVariableExamples: examplesToStore(
				args.dataVariablesSchema,
				args.dataVariableExamples,
				email.dataVariableExamples
			),
			updatedAt: Date.now(),
		});

		return args.id;
	},
});
