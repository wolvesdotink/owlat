/**
 * `/api/v1/campaigns`: list, read, draft, change and delete campaigns with an
 * API key. No route schedules or sends one (`campaigns.ts`).
 */

import type { UpdateCampaignRequest } from '@owlat/public-contract';
import {
	createCampaignRequestSchema,
	decodeRequest,
	readListQuery,
	updateCampaignRequestSchema,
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
import { deletedResponse, idFromPath, rateLimitedResponse, readJson } from './templateHttp';

const campaignIdFromPath = (request: Request) => idFromPath(request, 'campaigns', 'campaign');

/** The fields a body names. It may hold others, as the body of a read does; they are ignored. */
function fieldsOf(body: UpdateCampaignRequest): UpdateCampaignRequest {
	const { name, templateId, subject, fromName, fromEmail, replyTo, audience } = body;
	return {
		name,
		templateId,
		subject,
		fromName,
		fromEmail,
		replyTo,
		audience:
			audience?.kind === 'topic'
				? { kind: 'topic', topicId: audience.topicId }
				: audience?.kind === 'segment'
					? { kind: 'segment', segmentId: audience.segmentId }
					: audience,
	};
}

/**
 * GET /api/v1/campaigns - List campaigns, the most recently changed first.
 */
export const listCampaigns = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'campaigns:read', request.headers.get('Origin'));
		if (denied) return denied;
		const query = readListQuery(new URL(request.url).searchParams);
		if (!query.ok) return invalidInputResponse(query.message, query.field);
		if (query.value.search !== undefined) {
			return invalidInputResponse('Campaigns cannot be searched', 'search');
		}
		try {
			return jsonResponse(
				await ctx.runQuery(internal.publicApi.campaigns.listForApi, {
					limit: query.value.limit,
					cursor: query.value.cursor,
				})
			);
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to list campaigns');
		}
	}
);

/**
 * POST /api/v1/campaigns - Create a campaign as a draft.
 */
export const createCampaign = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'campaigns:write', request.headers.get('Origin'));
		if (denied) return denied;
		const raw = await readJson(request);
		if (raw instanceof Response) return raw;
		const decoded = decodeRequest(createCampaignRequestSchema, raw);
		if (!decoded.ok) return invalidInputResponse(decoded.message, decoded.field);
		try {
			const outcome = await ctx.runMutation(internal.publicApi.campaigns.createForApi, {
				keyId: auth.keyId,
				fields: fieldsOf(decoded.value),
			});
			if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			return jsonResponse({ data: outcome.campaign }, 201);
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to create the campaign');
		}
	}
);

/**
 * GET /api/v1/campaigns/{id} - One campaign.
 */
export const getCampaign = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'campaigns:read', request.headers.get('Origin'));
		if (denied) return denied;
		const campaignId = campaignIdFromPath(request);
		if (campaignId instanceof Response) return campaignId;
		try {
			const campaign = await ctx.runQuery(internal.publicApi.campaigns.getForApi, { campaignId });
			if (!campaign) return errorResponse('not_found', 'Campaign not found');
			return jsonResponse({ data: campaign });
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to read the campaign');
		}
	}
);

/**
 * PUT /api/v1/campaigns/{id} - Change the fields of a draft the body names.
 */
export const updateCampaign = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'campaigns:write', request.headers.get('Origin'));
		if (denied) return denied;
		const campaignId = campaignIdFromPath(request);
		if (campaignId instanceof Response) return campaignId;
		const raw = await readJson(request);
		if (raw instanceof Response) return raw;
		const decoded = decodeRequest(updateCampaignRequestSchema, raw);
		if (!decoded.ok) return invalidInputResponse(decoded.message, decoded.field);
		try {
			const outcome = await ctx.runMutation(internal.publicApi.campaigns.updateForApi, {
				keyId: auth.keyId,
				campaignId,
				fields: fieldsOf(decoded.value),
			});
			if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			return jsonResponse({ data: outcome.campaign });
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to change the campaign');
		}
	}
);

/**
 * DELETE /api/v1/campaigns/{id} - Move a draft to Recently deleted.
 */
export const deleteCampaign = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'campaigns:write', request.headers.get('Origin'));
		if (denied) return denied;
		const campaignId = campaignIdFromPath(request);
		if (campaignId instanceof Response) return campaignId;
		try {
			const outcome = await ctx.runMutation(internal.publicApi.campaigns.deleteForApi, {
				keyId: auth.keyId,
				campaignId,
			});
			if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			return deletedResponse(outcome.id);
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to delete the campaign');
		}
	}
);
