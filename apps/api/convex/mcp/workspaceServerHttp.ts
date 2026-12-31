/**
 * `POST /mcp/workspace`: the public API as an MCP server, for AI agents that
 * speak MCP. Its credential is an API key, and each tool runs the handler of
 * the HTTP route it stands for (`auth/apiHandlers.ts` runAuthenticated), so the
 * key's scopes, the content checks, the write budget and the audit log apply
 * unchanged. The key is authenticated once per message and spends one request
 * of its rate limit.
 *
 * A key with admin scopes gets four more tools, which reach the settings of the
 * app as the person who created the key (`mcp/adminTools.ts`).
 *
 * Like `/mcp/postbox` it is stateless, refuses requests from web pages and
 * answers no CORS preflight (`mcp/transport.ts`).
 */

import type { ApiErrorResponse } from '@owlat/public-contract';
import { isRecord } from '@owlat/shared/utils/guards';
import { httpAction, type ActionCtx } from '../_generated/server';
import {
	authFailureResponse,
	type AuthenticatedContext,
	type AuthenticatedRun,
} from '../auth/apiHandlers';
import { authenticateApiRequest, type AuthContext } from '../auth/apiKeyAuth';
import {
	createContact,
	deleteContact,
	getContact,
	listContacts,
	updateContact,
} from '../contacts/api';
import { logError } from '../lib/runtimeLog';
import { getBrandKit, updateBrandKit } from '../publicApi/brandKitHttp';
import {
	createCampaign,
	deleteCampaign,
	getCampaign,
	listCampaigns,
	updateCampaign,
} from '../publicApi/campaignsHttp';
import { verifyDomain } from '../publicApi/domainCheckHttp';
import { listDomains } from '../publicApi/domainsHttp';
import { sendEvent } from '../publicApi/events';
import { getLimits } from '../publicApi/limitsHttp';
import { MAX_MEDIA_BODY_BYTES, deleteMedia, listMedia, uploadMedia } from '../publicApi/mediaHttp';
import { renderEmail } from '../publicApi/renderHttp';
import {
	createSavedBlock,
	deleteSavedBlock,
	getSavedBlock,
	listSavedBlocks,
	updateSavedBlock,
} from '../publicApi/savedBlocksHttp';
import { getStatus } from '../publicApi/statusHttp';
import {
	actOnTemplate,
	createTemplate,
	deleteTemplate,
	getTemplate,
	listTemplates,
	updateTemplate,
} from '../publicApi/templatesHttp';
import {
	actOnTransactionalEmail,
	createTransactionalEmail,
	deleteTransactionalEmail,
	getTransactionalEmail,
	listTransactionalEmails,
	putTransactionalEmail,
} from '../publicApi/transactionalEmailsHttp';
import { addContactToTopic, listTopics, removeContactFromTopic } from '../topics/apiHttp';
import { sendTransactional } from '../transactional/api';
import { dryRunTransactional } from '../transactional/dryRunHttp';
import { getTransactionalSend, listTransactionalSends } from '../transactional/sendStatusHttp';
import { adminToolsFor, callAdminTool } from './adminTools';
import {
	RPC_INTERNAL_ERROR,
	RPC_INVALID_PARAMS,
	RPC_METHOD_NOT_FOUND,
	actionResult,
	rpcError,
	rpcResult,
	toolError,
} from './protocol';
import { json, readRpcRequest, refuseBeforeAuth, refuseWebPage } from './transport';
import {
	BLOCK_SCHEMA_TOOL,
	BLOCK_TYPES,
	blockTypeSchema,
	operationOfTool,
	toolRequest,
	workspaceInitializeResult,
	workspaceToolsFor,
	type ToolOperationId,
} from './workspaceTools';

/** An upload is the largest call; the rest is the JSON-RPC envelope around it. */
const MAX_BODY_BYTES = MAX_MEDIA_BODY_BYTES + 10_000;

/** The handler behind each tool: the one `v1Http.ts` routes the operation to. */
const HANDLERS: Record<ToolOperationId, { runAuthenticated: AuthenticatedRun }> = {
	createContact,
	listContacts,
	getContact,
	updateContact,
	deleteContact,
	sendEvent,
	sendTransactional,
	dryRunTransactional,
	listTransactionalSends,
	getTransactionalSend,
	listTransactionalEmails,
	createTransactionalEmail,
	getTransactionalEmail,
	putTransactionalEmail,
	deleteTransactionalEmail,
	publishTransactionalEmail: actOnTransactionalEmail,
	unpublishTransactionalEmail: actOnTransactionalEmail,
	editTransactionalEmailBlocks: actOnTransactionalEmail,
	createTransactionalEmailPreviewLink: actOnTransactionalEmail,
	listTemplates,
	createTemplate,
	getTemplate,
	updateTemplate,
	deleteTemplate,
	publishTemplate: actOnTemplate,
	unpublishTemplate: actOnTemplate,
	editTemplateBlocks: actOnTemplate,
	createTemplatePreviewLink: actOnTemplate,
	listSavedBlocks,
	createSavedBlock,
	getSavedBlock,
	updateSavedBlock,
	deleteSavedBlock,
	renderEmail,
	getBrandKit,
	updateBrandKit,
	listCampaigns,
	createCampaign,
	getCampaign,
	updateCampaign,
	deleteCampaign,
	listMedia,
	uploadMedia,
	deleteMedia,
	listTopics,
	addContactToTopic,
	removeContactFromTopic,
	getStatus,
	listDomains,
	verifyDomain,
	getLimits,
};

/** A refused call, in words and with the codes a client can act on. */
function refusal(body: unknown): string {
	const error = (body as Partial<ApiErrorResponse> | null)?.error;
	if (!error) return 'The call failed. Try again later.';
	return error.data === undefined
		? error.message
		: `${error.message}\n${JSON.stringify(error.data)}`;
}

async function callTool(
	ctx: ActionCtx,
	auth: AuthenticatedContext,
	params: Record<string, unknown>,
	origin: string
): Promise<{ ok: true; result: unknown } | { ok: false; message: string }> {
	const name = String(params['name']);
	const args = params['arguments'] ?? {};
	if (typeof args !== 'object' || Array.isArray(args)) {
		return { ok: false, message: 'arguments must be an object.' };
	}
	if (name === BLOCK_SCHEMA_TOOL) {
		const schema = blockTypeSchema((args as { type?: unknown }).type);
		return {
			ok: true,
			result: schema
				? actionResult(schema)
				: toolError(`type must be one of ${BLOCK_TYPES.join(', ')}.`),
		};
	}
	const adminAnswer = await callAdminTool(ctx, auth, name, args as Record<string, unknown>);
	if (adminAnswer !== null) return { ok: true, result: adminAnswer };
	const operation = operationOfTool(name);
	if (!operation) return { ok: false, message: `Unknown tool: ${name}` };

	const call = toolRequest(operation, args as Record<string, unknown>, origin);
	if (!call.ok) return { ok: true, result: toolError(call.message) };
	const response = await HANDLERS[operation.operationId].runAuthenticated(ctx, call.request, auth);
	const body: unknown = await response.json();
	return {
		ok: true,
		result: response.ok && isRecord(body) ? actionResult(body) : toolError(refusal(body)),
	};
}

export const workspaceMcp = httpAction(async (ctx, request) => {
	const refused = refuseWebPage(request) ?? refuseBeforeAuth(request, MAX_BODY_BYTES);
	if (refused) return refused;

	const auth = await authenticateApiRequest(ctx as unknown as AuthContext, request);
	if (!auth.success) {
		const response = authFailureResponse(auth, null);
		if (response.status === 401) {
			response.headers.set('WWW-Authenticate', 'Bearer realm="owlat-mcp"');
		}
		return response;
	}

	const message = await readRpcRequest(request, MAX_BODY_BYTES);
	if (message instanceof Response) return message;

	switch (message.method) {
		case 'initialize':
			return json(
				rpcResult(message.id, workspaceInitializeResult(message.params['protocolVersion']))
			);
		case 'ping':
			return json(rpcResult(message.id, {}));
		case 'tools/list':
			return json(
				rpcResult(message.id, {
					tools: [...workspaceToolsFor(auth.scopes), ...adminToolsFor(auth.scopes)],
				})
			);
		case 'tools/call': {
			try {
				const outcome = await callTool(ctx, auth, message.params, new URL(request.url).origin);
				return outcome.ok
					? json(rpcResult(message.id, outcome.result))
					: json(rpcError(message.id, RPC_INVALID_PARAMS, outcome.message));
			} catch (error) {
				logError('[MCP] workspace call failed', { keyId: auth.keyId, error: String(error) });
				return json(rpcError(message.id, RPC_INTERNAL_ERROR, 'Internal error.'), 500);
			}
		}
		default:
			return json(rpcError(message.id, RPC_METHOD_NOT_FOUND, `Unknown method: ${message.method}`));
	}
});
