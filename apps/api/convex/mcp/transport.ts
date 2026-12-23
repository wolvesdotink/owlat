/**
 * What Owlat's MCP servers share of the Streamable HTTP transport, in its
 * stateless form: each POST carries one JSON-RPC message and is answered with
 * one JSON body. `mcp/serverHttp.ts` (mail) and `mcp/workspaceServerHttp.ts`
 * (the public API) each add their own credential and tools.
 */

import { httpAction } from '../_generated/server';
import { BodyTooLargeError, readBodyBytes } from '../lib/readBody';
import {
	RPC_INVALID_REQUEST,
	RPC_PARSE_ERROR,
	classifyRpcMessage,
	isAcceptableProtocolHeader,
	rpcError,
	type RpcMessage,
} from './protocol';

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', ...headers },
	});
}

/** MCP clients are desktop and server programs; a web page must not drive a server. */
export function refuseWebPage(request: Request): Response | null {
	if (request.headers.get('Origin') === null) return null;
	return json(
		rpcError(null, RPC_INVALID_REQUEST, 'Requests from web pages are not accepted.'),
		403
	);
}

const tooLarge = () => json(rpcError(null, RPC_INVALID_REQUEST, 'Request body too large.'), 413);

/** What the headers alone rule out, before a credential is looked up. */
export function refuseBeforeAuth(request: Request, maxBodyBytes: number): Response | null {
	if (!isAcceptableProtocolHeader(request.headers.get('MCP-Protocol-Version'))) {
		return json(rpcError(null, RPC_INVALID_REQUEST, 'Unsupported MCP-Protocol-Version.'), 400);
	}
	const declaredLength = Number(request.headers.get('Content-Length') ?? '0');
	return declaredLength > maxBodyBytes ? tooLarge() : null;
}

/** The JSON-RPC request in the body, or the response that ends the exchange. */
export async function readRpcRequest(
	request: Request,
	maxBodyBytes: number
): Promise<Extract<RpcMessage, { kind: 'request' }> | Response> {
	let bytes: ArrayBuffer;
	try {
		bytes = await readBodyBytes(request, maxBodyBytes);
	} catch (error) {
		if (error instanceof BodyTooLargeError) return tooLarge();
		throw error;
	}
	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return json(rpcError(null, RPC_PARSE_ERROR, 'Body is not valid JSON.'), 400);
	}
	const message = classifyRpcMessage(body);
	if (message.kind === 'notification' || message.kind === 'response') {
		return new Response(null, { status: 202 });
	}
	if (message.kind === 'invalid') {
		return json(rpcError(message.id, message.code, message.message), 400);
	}
	return message;
}

/** GET (a server-sent event stream) and DELETE (a session end) do not apply to a stateless server. */
export const mcpMethodNotAllowed = httpAction(
	async () => new Response(null, { status: 405, headers: { Allow: 'POST' } })
);
