/**
 * `/api/v1/transactional-emails`: list, read, create, replace (an upsert by
 * slug), edit block by block, publish, unpublish and delete transactional
 * emails with an API key.
 *
 * Reads need `templates:read`, writes `templates:write`, and whatever puts
 * content live or changes live content `templates:publish`; the send scope
 * grants none of them. A route decodes the body, runs the content check
 * (`templateContent.ts`) and hands the write to one mutation in
 * `transactionalEmails.ts`, which writes through the editor's own path.
 *
 * A `GET` answers the email's content revision as an `ETag`; a write or
 * publish that sends it back as `If-Match` is refused when the email moved on
 * in the meantime, so a script never overwrites an edit made in the editor
 * after it read the email.
 */

import { isValidSlug } from '@owlat/shared/utils/validation';
import { dataVariableExamplesFault } from '@owlat/shared/dataVariableExamples';
import type {
	TransactionalEmail,
	TransactionalEmailInput,
	TransactionalEmailWriteResult,
} from '@owlat/public-contract';
import {
	createTransactionalEmailRequestSchema,
	decodeRequest,
	putTransactionalEmailRequestSchema,
	readListQuery,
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
	pathSegmentAfter,
} from '../auth/apiResponses';
import {
	actionFromPath,
	deletedResponse,
	etag,
	hasTrailing,
	ifMatchRevision,
	MAX_TEMPLATE_BODY_BYTES,
	mayPublish,
	loadThemeInAction,
	prepareContent,
	rateLimitedResponse,
	readBlockEdit,
	readJson,
	whilePublishedParam,
} from './templateHttp';

const PATH_MARKER = 'transactional-emails';

/** The `{slug}` of the path, or the 400 / 404 to answer. */
function slugFromPath(request: Request, trailing: readonly string[] = []): string | Response {
	const segment = pathSegmentAfter(request, PATH_MARKER);
	if (!segment.ok) {
		return invalidInputResponse(
			segment.reason === 'missing' ? 'The slug is required' : 'Invalid slug in the path',
			'slug'
		);
	}
	if (!hasTrailing(request, PATH_MARKER, trailing)) return errorResponse('not_found', 'Not found');
	return segment.value;
}

/** The editable fields of a decoded body, checked and ready for the write mutation. */
type PreparedWrite =
	| {
			ok: true;
			fields: {
				name: string;
				subject: string;
				content: string;
				translations: string;
				defaultLanguage: string;
				dataVariablesSchema: Record<string, 'string' | 'number' | 'boolean' | 'date' | 'array'>;
				dataVariableExamples?: TransactionalEmail['dataVariableExamples'];
				showUnsubscribe: boolean;
				isLightOnly?: boolean | null;
			};
			issues: TransactionalEmailWriteResult['issues'];
	  }
	| { ok: false; response: Response };

/**
 * Check a decoded body the way the editor would before saving it, and
 * serialise it as the row stores it. A write to the email with this `slug`
 * that leaves `isLightOnly` out keeps the stored choice, so the check renders
 * with that one.
 */
async function prepareWrite(
	ctx: ActionCtx,
	body: TransactionalEmailInput,
	slug?: string
): Promise<PreparedWrite> {
	// Checked here as well as by the write, so a field name Convex cannot store
	// is a 400 naming the variable rather than a refused mutation argument.
	if (body.dataVariableExamples !== undefined) {
		const fault = dataVariableExamplesFault(body.dataVariablesSchema, body.dataVariableExamples);
		if (fault) {
			return {
				ok: false,
				response: invalidInputResponse(
					fault.message,
					fault.variable ? `dataVariableExamples.${fault.variable}` : 'dataVariableExamples'
				),
			};
		}
	}

	const stored =
		slug !== undefined && body.isLightOnly === undefined
			? await ctx.runQuery(internal.publicApi.transactionalEmails.getForApi, { slug })
			: null;
	const content = prepareContent(
		{ ...body, isLightOnly: body.isLightOnly ?? stored?.isLightOnly },
		'data',
		await loadThemeInAction(ctx)
	);
	if (!content.ok) return content;
	return {
		ok: true,
		fields: {
			name: body.name.trim(),
			subject: body.subject ?? '',
			content: content.content,
			translations: content.translations,
			defaultLanguage: content.defaultLanguage,
			dataVariablesSchema: { ...body.dataVariablesSchema },
			...(body.dataVariableExamples !== undefined && {
				dataVariableExamples: { ...body.dataVariableExamples },
			}),
			showUnsubscribe: body.showUnsubscribe ?? false,
			...(body.isLightOnly !== undefined && { isLightOnly: body.isLightOnly }),
		},
		issues: content.issues,
	};
}

/**
 * GET /api/v1/transactional-emails - List transactional emails, oldest first.
 */
export const listTransactionalEmails = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:read', request.headers.get('Origin'));
		if (denied) return denied;
		const query = readListQuery(new URL(request.url).searchParams);
		if (!query.ok) return invalidInputResponse(query.message, query.field);
		if (query.value.search !== undefined) {
			return invalidInputResponse('Transactional emails cannot be searched', 'search');
		}
		try {
			const page = await ctx.runQuery(internal.publicApi.transactionalEmails.listForApi, {
				limit: query.value.limit,
				cursor: query.value.cursor,
			});
			return jsonResponse(page);
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to list transactional emails');
		}
	}
);

/**
 * POST /api/v1/transactional-emails - Create a transactional email as a draft.
 */
export const createTransactionalEmail = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:write', request.headers.get('Origin'));
		if (denied) return denied;
		const raw = await readJson(request);
		if (raw instanceof Response) return raw;
		const decoded = decodeRequest(createTransactionalEmailRequestSchema, raw);
		if (!decoded.ok) return invalidInputResponse(decoded.message, decoded.field);
		if (!isValidSlug(decoded.value.slug)) {
			return invalidInputResponse(
				'slug must hold only lowercase letters, digits and hyphens',
				'slug'
			);
		}
		const prepared = await prepareWrite(ctx, decoded.value);
		if (!prepared.ok) return prepared.response;
		try {
			const outcome = await ctx.runMutation(internal.publicApi.transactionalEmails.createForApi, {
				keyId: auth.keyId,
				slug: decoded.value.slug,
				fields: prepared.fields,
			});
			if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			const data: TransactionalEmailWriteResult = {
				email: outcome.email,
				issues: prepared.issues,
			};
			return jsonResponse({ data }, 201, etag(outcome.email));
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to create the transactional email');
		}
	},
	{ maxBodyBytes: MAX_TEMPLATE_BODY_BYTES }
);

/**
 * GET /api/v1/transactional-emails/{slug} - One transactional email with its content.
 */
export const getTransactionalEmail = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:read', request.headers.get('Origin'));
		if (denied) return denied;
		const slug = slugFromPath(request);
		if (slug instanceof Response) return slug;
		try {
			const email = await ctx.runQuery(internal.publicApi.transactionalEmails.getForApi, { slug });
			if (!email) return errorResponse('not_found', 'Transactional email not found');
			return jsonResponse({ data: email }, 200, etag(email));
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to read the transactional email');
		}
	}
);

/**
 * PUT /api/v1/transactional-emails/{slug} - Create the email with this slug,
 * or replace its editable fields.
 */
export const putTransactionalEmail = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:write', request.headers.get('Origin'));
		if (denied) return denied;
		const slug = slugFromPath(request);
		if (slug instanceof Response) return slug;
		if (!isValidSlug(slug)) {
			return invalidInputResponse(
				'slug must hold only lowercase letters, digits and hyphens',
				'slug'
			);
		}
		const expectedRevision = ifMatchRevision(request);
		if (expectedRevision instanceof Response) return expectedRevision;
		const whilePublished = whilePublishedParam(request);
		if (whilePublished instanceof Response) return whilePublished;

		const raw = await readJson(request);
		if (raw instanceof Response) return raw;
		const decoded = decodeRequest(putTransactionalEmailRequestSchema, raw);
		if (!decoded.ok) return invalidInputResponse(decoded.message, decoded.field);
		if (decoded.value.slug !== undefined && decoded.value.slug !== slug) {
			return invalidInputResponse(
				'The slug in the body differs from the slug in the path; a PUT cannot rename an email',
				'slug'
			);
		}
		try {
			const prepared = await prepareWrite(ctx, decoded.value, slug);
			if (!prepared.ok) return prepared.response;
			const outcome = await ctx.runMutation(internal.publicApi.transactionalEmails.putForApi, {
				keyId: auth.keyId,
				slug,
				fields: prepared.fields,
				...(expectedRevision === undefined ? {} : { expectedRevision }),
				whilePublished,
				canPublish: mayPublish(auth),
			});
			if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			const data: TransactionalEmailWriteResult = {
				email: outcome.email,
				issues: prepared.issues,
			};
			return jsonResponse({ data }, 200, etag(outcome.email));
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to write the transactional email');
		}
	},
	{ maxBodyBytes: MAX_TEMPLATE_BODY_BYTES }
);

/**
 * DELETE /api/v1/transactional-emails/{slug} - Delete an email for good.
 */
export const deleteTransactionalEmail = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:write', request.headers.get('Origin'));
		if (denied) return denied;
		const slug = slugFromPath(request);
		if (slug instanceof Response) return slug;
		try {
			const outcome = await ctx.runMutation(internal.publicApi.transactionalEmails.deleteForApi, {
				keyId: auth.keyId,
				slug,
				canPublish: mayPublish(auth),
			});
			if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			return deletedResponse(outcome.id);
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to delete the transactional email');
		}
	}
);

const ACTIONS = ['publish', 'unpublish', 'blocks', 'preview-link'] as const;

/**
 * POST /api/v1/transactional-emails/{slug}/publish, /unpublish, /blocks and
 * /preview-link. The router matches them by prefix, so one handler tells them
 * apart.
 */
export const actOnTransactionalEmail = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const action = actionFromPath(request, ACTIONS);
		if (!action) return errorResponse('not_found', 'Not found');
		const scope =
			action === 'publish' || action === 'unpublish' ? 'templates:publish' : 'templates:write';
		const denied = requireScope(auth, scope, request.headers.get('Origin'));
		if (denied) return denied;
		const slug = slugFromPath(request, [action]);
		if (slug instanceof Response) return slug;
		try {
			switch (action) {
				case 'publish': {
					const expectedRevision = ifMatchRevision(request);
					if (expectedRevision instanceof Response) return expectedRevision;
					const outcome = await ctx.runMutation(
						internal.publicApi.transactionalEmails.publishForApi,
						{
							keyId: auth.keyId,
							slug,
							...(expectedRevision === undefined ? {} : { expectedRevision }),
						}
					);
					if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
					return jsonResponse({ data: outcome.email }, 200, etag(outcome.email));
				}
				case 'unpublish': {
					const outcome = await ctx.runMutation(
						internal.publicApi.transactionalEmails.unpublishForApi,
						{
							keyId: auth.keyId,
							slug,
						}
					);
					if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
					return jsonResponse({ data: outcome.email });
				}
				case 'blocks': {
					const edit = await readBlockEdit(request, auth);
					if (!edit.ok) return edit.response;
					const outcome = await ctx.runMutation(
						internal.publicApi.transactionalEmails.editBlocksForApi,
						{ ...edit.args, slug }
					);
					if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
					return jsonResponse({ data: outcome.result }, 200, etag(outcome.result.email));
				}
				case 'preview-link': {
					const outcome = await ctx.runMutation(
						internal.publicApi.transactionalEmails.previewLinkForApi,
						{
							keyId: auth.keyId,
							slug,
						}
					);
					if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
					return jsonResponse({ data: outcome.link }, 201);
				}
			}
		} catch (error) {
			return errorResponseFromThrow(error, `Failed to ${ACTION_TASKS[action]}`);
		}
	},
	{ maxBodyBytes: MAX_TEMPLATE_BODY_BYTES }
);

const ACTION_TASKS: Record<(typeof ACTIONS)[number], string> = {
	publish: 'publish the transactional email',
	unpublish: 'unpublish the transactional email',
	blocks: "edit the transactional email's blocks",
	'preview-link': 'create the preview link',
};
