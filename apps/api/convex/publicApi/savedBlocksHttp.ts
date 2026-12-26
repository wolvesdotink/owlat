/**
 * `/api/v1/saved-blocks`: list, read, create, replace and delete saved blocks
 * with an API key. Reads need `templates:read`, writes `templates:write`, and a
 * change that reaches a live email `templates:publish` as well.
 */

import type { SavedBlockInput, SavedBlockWriteResult } from '@owlat/public-contract';
import {
	decodeRequest,
	readListQuery,
	savedBlockRequestSchema,
	savedBlockUpdateRequestSchema,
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
import { checkContent, contentRefusal, MAX_STORED_EMAIL_BYTES } from './templateContent';
import {
	deletedResponse,
	idFromPath,
	loadThemeInAction,
	MAX_TEMPLATE_BODY_BYTES,
	mayPublish,
	rateLimitedResponse,
	readJson,
	refusalResponse,
} from './templateHttp';

const PATH_MARKER = 'saved-blocks';

const blockIdFromPath = (request: Request) => idFromPath(request, PATH_MARKER, 'saved block');

/** The checked fields of a decoded body, or the 400 to answer. */
async function prepareWrite(
	ctx: ActionCtx,
	body: SavedBlockInput
): Promise<
	| {
			ok: true;
			fields: { name: string; description: string; content: string };
			issues: SavedBlockWriteResult['issues'];
	  }
	| { ok: false; response: Response }
> {
	// A saved block has no language or preview line of its own; the emails that
	// link it bring theirs. Checked as a template's, the kind that skips a repeat,
	// so its author is told.
	const check = checkContent(
		body.blocks,
		{
			variableType: 'personalization',
			language: undefined,
			previewText: undefined,
			isLightOnly: undefined,
		},
		await loadThemeInAction(ctx)
	);
	const refusal = contentRefusal(check);
	if (refusal) return { ok: false, response: refusalResponse(refusal) };
	const content = JSON.stringify({ blocks: check.blocks });
	if (new TextEncoder().encode(content).length > MAX_STORED_EMAIL_BYTES) {
		return {
			ok: false,
			response: errorResponse('invalid_input', 'The saved block is too large to store.', {
				data: { reason: 'content_too_large', field: 'blocks' },
			}),
		};
	}
	return {
		ok: true,
		fields: { name: body.name.trim(), description: body.description?.trim() ?? '', content },
		issues: check.issues,
	};
}

async function decodeBody(
	request: Request,
	schema: typeof savedBlockRequestSchema | typeof savedBlockUpdateRequestSchema
): Promise<{ ok: true; body: SavedBlockInput } | { ok: false; response: Response }> {
	const raw = await readJson(request);
	if (raw instanceof Response) return { ok: false, response: raw };
	const decoded = decodeRequest(schema, raw);
	if (!decoded.ok) {
		return { ok: false, response: invalidInputResponse(decoded.message, decoded.field) };
	}
	return { ok: true, body: decoded.value };
}

/**
 * GET /api/v1/saved-blocks - List saved blocks, oldest first.
 */
export const listSavedBlocks = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:read', request.headers.get('Origin'));
		if (denied) return denied;
		const query = readListQuery(new URL(request.url).searchParams);
		if (!query.ok) return invalidInputResponse(query.message, query.field);
		if (query.value.search !== undefined) {
			return invalidInputResponse('Saved blocks cannot be searched', 'search');
		}
		try {
			const page = await ctx.runQuery(internal.publicApi.savedBlocks.listForApi, {
				limit: query.value.limit,
				cursor: query.value.cursor,
			});
			return jsonResponse(page);
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to list saved blocks');
		}
	}
);

/**
 * POST /api/v1/saved-blocks - Create a saved block.
 */
export const createSavedBlock = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:write', request.headers.get('Origin'));
		if (denied) return denied;
		const decoded = await decodeBody(request, savedBlockRequestSchema);
		if (!decoded.ok) return decoded.response;
		const prepared = await prepareWrite(ctx, decoded.body);
		if (!prepared.ok) return prepared.response;
		try {
			const outcome = await ctx.runMutation(internal.publicApi.savedBlocks.createForApi, {
				keyId: auth.keyId,
				...prepared.fields,
			});
			if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			const data: SavedBlockWriteResult = { block: outcome.block, issues: prepared.issues };
			return jsonResponse({ data }, 201);
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to create the saved block');
		}
	},
	{ maxBodyBytes: MAX_TEMPLATE_BODY_BYTES }
);

/**
 * GET /api/v1/saved-blocks/{id} - One saved block with its content.
 */
export const getSavedBlock = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:read', request.headers.get('Origin'));
		if (denied) return denied;
		const blockId = blockIdFromPath(request);
		if (blockId instanceof Response) return blockId;
		try {
			const block = await ctx.runQuery(internal.publicApi.savedBlocks.getForApi, { blockId });
			if (!block) return errorResponse('not_found', 'Saved block not found');
			return jsonResponse({ data: block });
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to read the saved block');
		}
	}
);

/**
 * PUT /api/v1/saved-blocks/{id} - Replace a saved block's name, description
 * and blocks; a content change reaches every email that links it.
 */
export const updateSavedBlock = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:write', request.headers.get('Origin'));
		if (denied) return denied;
		const blockId = blockIdFromPath(request);
		if (blockId instanceof Response) return blockId;
		const decoded = await decodeBody(request, savedBlockUpdateRequestSchema);
		if (!decoded.ok) return decoded.response;
		const prepared = await prepareWrite(ctx, decoded.body);
		if (!prepared.ok) return prepared.response;
		try {
			const outcome = await ctx.runMutation(internal.publicApi.savedBlocks.updateForApi, {
				keyId: auth.keyId,
				blockId,
				canPublish: mayPublish(auth),
				...prepared.fields,
			});
			if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			const data: SavedBlockWriteResult = { block: outcome.block, issues: prepared.issues };
			return jsonResponse({ data });
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to update the saved block');
		}
	},
	{ maxBodyBytes: MAX_TEMPLATE_BODY_BYTES }
);

/**
 * DELETE /api/v1/saved-blocks/{id} - Delete a saved block; emails that link it
 * keep their copy.
 */
export const deleteSavedBlock = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'templates:write', request.headers.get('Origin'));
		if (denied) return denied;
		const blockId = blockIdFromPath(request);
		if (blockId instanceof Response) return blockId;
		try {
			const outcome = await ctx.runMutation(internal.publicApi.savedBlocks.deleteForApi, {
				keyId: auth.keyId,
				blockId,
				canPublish: mayPublish(auth),
			});
			if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			return deletedResponse(outcome.id);
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to delete the saved block');
		}
	}
);
