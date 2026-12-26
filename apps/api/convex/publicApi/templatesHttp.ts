/**
 * `/api/v1/templates`: list, read, create, replace, edit block by block,
 * publish, unpublish, share and delete the marketing templates campaigns and
 * automations send, with an API key.
 *
 * Reads need `templates:read`, writes `templates:write`, and whatever puts
 * content live or changes a template that is being sent `templates:publish`
 * (`templateLiveness.ts`). A route decodes the body, runs the content check
 * and hands the write to one mutation in `templates.ts`.
 */

import type { TemplateInput, TemplateWriteResult } from '@owlat/public-contract';
import {
	decodeRequest,
	readListQuery,
	templateRequestSchema,
} from '@owlat/public-contract/schemas';
import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';
import {
	createAuthenticatedHandler,
	requireScope,
	type AuthenticatedContext,
} from '../auth/apiHandlers';
import {
	errorResponse,
	errorResponseFromThrow,
	invalidInputResponse,
	jsonResponse,
} from '../auth/apiResponses';
import {
	actionFromPath,
	deletedResponse,
	etag,
	idFromPath,
	ifMatchRevision,
	loadThemeInAction,
	MAX_TEMPLATE_BODY_BYTES,
	mayPublish,
	prepareContent,
	rateLimitedResponse,
	readBlockEdit,
	readJson,
	whilePublishedParam,
} from './templateHttp';

const templateIdFromPath = (request: Request, trailing: readonly string[] = []) =>
	idFromPath(request, 'templates', 'template', trailing);

/**
 * Decode and check a body, or the 400 to answer. A write to an existing
 * template (`templateId`) that leaves `isLightOnly` out keeps the stored
 * choice, so the check renders with that one.
 */
async function readWrite(ctx: ActionCtx, request: Request, templateId?: string) {
	const raw = await readJson(request);
	if (raw instanceof Response) return { ok: false as const, response: raw };
	const decoded = decodeRequest(templateRequestSchema, raw);
	if (!decoded.ok) {
		return {
			ok: false as const,
			response: invalidInputResponse(decoded.message, decoded.field),
		};
	}
	const body: TemplateInput = decoded.value;
	const stored =
		templateId !== undefined && body.isLightOnly === undefined
			? await ctx.runQuery(internal.publicApi.templates.getForApi, { templateId })
			: null;
	const content = prepareContent(
		{ ...body, isLightOnly: body.isLightOnly ?? stored?.isLightOnly },
		'personalization',
		await loadThemeInAction(ctx)
	);
	if (!content.ok) return content;
	return {
		ok: true as const,
		fields: {
			name: body.name.trim(),
			subject: body.subject ?? '',
			previewText: body.previewText ?? '',
			content: content.content,
			translations: content.translations,
			defaultLanguage: content.defaultLanguage,
			...(body.isLightOnly !== undefined && { isLightOnly: body.isLightOnly }),
		},
		issues: content.issues,
	};
}

/**
 * GET /api/v1/templates - List templates, oldest first.
 */
export const listTemplates = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:read', request.headers.get('Origin'));
		if (denied) return denied;
		const query = readListQuery(new URL(request.url).searchParams);
		if (!query.ok) return invalidInputResponse(query.message, query.field);
		if (query.value.search !== undefined) {
			return invalidInputResponse('Templates cannot be searched', 'search');
		}
		try {
			return jsonResponse(
				await ctx.runQuery(internal.publicApi.templates.listForApi, {
					limit: query.value.limit,
					cursor: query.value.cursor,
				})
			);
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to list templates');
		}
	}
);

/**
 * POST /api/v1/templates - Create a marketing template as a draft.
 */
export const createTemplate = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:write', request.headers.get('Origin'));
		if (denied) return denied;
		const write = await readWrite(ctx, request);
		if (!write.ok) return write.response;
		try {
			const outcome = await ctx.runMutation(internal.publicApi.templates.createForApi, {
				keyId: auth.keyId,
				fields: write.fields,
			});
			if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			const data: TemplateWriteResult = { template: outcome.template, issues: write.issues };
			return jsonResponse({ data }, 201, etag(outcome.template));
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to create the template');
		}
	},
	{ maxBodyBytes: MAX_TEMPLATE_BODY_BYTES }
);

/**
 * GET /api/v1/templates/{id} - One template with its content.
 */
export const getTemplate = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:read', request.headers.get('Origin'));
		if (denied) return denied;
		const templateId = templateIdFromPath(request);
		if (templateId instanceof Response) return templateId;
		try {
			const template = await ctx.runQuery(internal.publicApi.templates.getForApi, { templateId });
			if (!template) return errorResponse('not_found', 'Template not found');
			return jsonResponse({ data: template }, 200, etag(template));
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to read the template');
		}
	}
);

/**
 * PUT /api/v1/templates/{id} - Replace a template's editable fields.
 */
export const updateTemplate = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:write', request.headers.get('Origin'));
		if (denied) return denied;
		const templateId = templateIdFromPath(request);
		if (templateId instanceof Response) return templateId;
		const expectedRevision = ifMatchRevision(request);
		if (expectedRevision instanceof Response) return expectedRevision;
		const whilePublished = whilePublishedParam(request);
		if (whilePublished instanceof Response) return whilePublished;
		const write = await readWrite(ctx, request, templateId);
		if (!write.ok) return write.response;
		try {
			const outcome = await ctx.runMutation(internal.publicApi.templates.updateForApi, {
				keyId: auth.keyId,
				templateId,
				fields: write.fields,
				...(expectedRevision === undefined ? {} : { expectedRevision }),
				whilePublished,
				canPublish: mayPublish(auth),
			});
			if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			const data: TemplateWriteResult = { template: outcome.template, issues: write.issues };
			return jsonResponse({ data }, 200, etag(outcome.template));
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to write the template');
		}
	},
	{ maxBodyBytes: MAX_TEMPLATE_BODY_BYTES }
);

/**
 * DELETE /api/v1/templates/{id} - Move a template to Recently deleted.
 */
export const deleteTemplate = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:write', request.headers.get('Origin'));
		if (denied) return denied;
		const templateId = templateIdFromPath(request);
		if (templateId instanceof Response) return templateId;
		try {
			const outcome = await ctx.runMutation(internal.publicApi.templates.deleteForApi, {
				keyId: auth.keyId,
				templateId,
				canPublish: mayPublish(auth),
			});
			if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			return deletedResponse(outcome.id);
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to delete the template');
		}
	}
);

const ACTIONS = ['publish', 'unpublish', 'blocks', 'preview-link'] as const;

/**
 * POST /api/v1/templates/{id}/publish, /unpublish, /blocks and /preview-link.
 * The router matches them by prefix, so one handler tells them apart.
 */
export const actOnTemplate = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const action = actionFromPath(request, ACTIONS);
		if (!action) return errorResponse('not_found', 'Not found');
		const scope =
			action === 'publish' || action === 'unpublish' ? 'templates:publish' : 'templates:write';
		const denied = requireScope(auth, scope, request.headers.get('Origin'));
		if (denied) return denied;
		const templateId = templateIdFromPath(request, [action]);
		if (templateId instanceof Response) return templateId;
		const base = { keyId: auth.keyId, templateId };
		try {
			switch (action) {
				case 'publish':
				case 'unpublish': {
					const expectedRevision = action === 'publish' ? ifMatchRevision(request) : undefined;
					if (expectedRevision instanceof Response) return expectedRevision;
					const outcome =
						action === 'publish'
							? await ctx.runMutation(internal.publicApi.templates.publishForApi, {
									...base,
									...(expectedRevision === undefined ? {} : { expectedRevision }),
								})
							: await ctx.runMutation(internal.publicApi.templates.unpublishForApi, base);
					if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
					return jsonResponse({ data: outcome.template }, 200, etag(outcome.template));
				}
				case 'blocks': {
					const edit = await readBlockEdit(request, auth);
					if (!edit.ok) return edit.response;
					const outcome = await ctx.runMutation(internal.publicApi.templates.editBlocksForApi, {
						...edit.args,
						templateId,
					});
					if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
					return jsonResponse({ data: outcome.result }, 200, etag(outcome.result.template));
				}
				case 'preview-link': {
					const outcome = await ctx.runMutation(
						internal.publicApi.templates.previewLinkForApi,
						base
					);
					if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
					return jsonResponse({ data: outcome.link }, 201);
				}
			}
		} catch (error) {
			return errorResponseFromThrow(error, ACTION_FAILURES[action]);
		}
	},
	{ maxBodyBytes: MAX_TEMPLATE_BODY_BYTES }
);

const ACTION_FAILURES: Record<(typeof ACTIONS)[number], string> = {
	publish: 'Failed to publish the template',
	unpublish: 'Failed to unpublish the template',
	blocks: "Failed to edit the template's blocks",
	'preview-link': 'Failed to create the preview link',
};
