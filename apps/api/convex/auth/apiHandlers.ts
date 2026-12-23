/**
 * The key-authed v1 HTTP handler shell: body cap, the authenticated-handler
 * factory, and the per-endpoint scope gate.
 *
 * Split out of `auth/apiAuth.ts` (file-size ratchet). `createAuthenticatedHandler`
 * is the one door every v1 endpoint goes through — it authenticates
 * (`auth/apiKeyAuth.ts`), caps the body, runs the handler, and normalizes the
 * rate-limit/CORS headers on the way out.
 */
import { BodyTooLargeError, readBodyBytes } from '../lib/readBody';
import { httpAction, type ActionCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { corsHeaders as sharedCorsHeaders } from '../lib/cors';
import { logError } from '../lib/runtimeLog';
import type { OperationErrorCategory } from '@owlat/shared/operationError';
import type { ApiScope } from './apiScopes';
import { errorResponse, type RateLimitHeaders } from './apiResponses';
import { authenticateApiRequest, type AuthContext } from './apiKeyAuth';

/**
 * Maximum authenticated v1 request body size (100 KB). Mirrors the public
 * token-endpoint shell's cap (`lib/publicTokenEndpoint.ts`) so a key-authed
 * caller can't stream an unbounded body into an action (memory-DoS) — the authed
 * shell previously capped nothing.
 *
 * Every endpoint gets this unless it declares its own bounded ceiling through
 * {@link AuthenticatedHandlerOptions.maxBodyBytes}; only the transactional send
 * route does, for base64 attachment content (`transactional/api.ts`).
 */
export const MAX_BODY_BYTES = 100_000;

/** Methods that never carry a request body — the cap simply passes them through. */
const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Buffer and size-cap the request body BEFORE the wrapped handler runs, so an
 * oversized body is rejected without the handler ever reading it. Bodyless
 * methods pass through untouched. On success the buffered bytes are re-wrapped in
 * a fresh `Request` (same method/url/headers) so the handler's own
 * `request.json()` still works. Returns the (possibly re-wrapped) request, or a
 * 400 Response when the body exceeds `maxBytes` ({@link MAX_BODY_BYTES} unless
 * the route declares its own). The read stops at the first byte past the cap.
 */
export async function enforceBodyCap(
	request: Request,
	requestOrigin: string | null,
	maxBytes: number = MAX_BODY_BYTES
): Promise<{ ok: true; request: Request } | { ok: false; response: Response }> {
	if (BODYLESS_METHODS.has(request.method.toUpperCase())) {
		return { ok: true, request };
	}
	let raw: ArrayBuffer;
	try {
		raw = await readBodyBytes(request, maxBytes);
	} catch (error) {
		if (!(error instanceof BodyTooLargeError)) throw error;
		return {
			ok: false,
			response: errorResponse('invalid_input', 'Request body too large', { requestOrigin }),
		};
	}

	return {
		ok: true,
		request: new Request(request.url, {
			method: request.method,
			headers: request.headers,
			body: raw,
		}),
	};
}

/**
 * Helper type for authenticated HTTP action context
 */
export interface AuthenticatedContext {
	keyId: Id<'apiKeys'>;
	scopes: string[];
	rateLimit: RateLimitHeaders;
}

/**
 * Enforce that the authenticated key carries `scope`. Returns a 403 `forbidden`
 * Response when it does not, or `null` when the call is permitted — the v1
 * handlers call this at their top: `const denied = requireScope(auth, '...',
 * origin); if (denied) return denied;`.
 */
export function requireScope(
	auth: AuthenticatedContext,
	scope: ApiScope,
	requestOrigin?: string | null
): Response | null {
	if (auth.scopes.includes(scope)) return null;
	return errorResponse('forbidden', `This API key is missing the required scope: ${scope}`, {
		data: { reason: 'missing_scope', scope },
		rateLimit: auth.rateLimit,
		requestOrigin,
	});
}

export interface AuthenticatedHandlerOptions {
	/**
	 * A route-specific body ceiling in bytes, replacing {@link MAX_BODY_BYTES}.
	 * It must stay bounded and under what the HTTP action can buffer: Convex
	 * accepts at most 20 MiB of request body and gives an action a 64 MiB heap.
	 */
	maxBodyBytes?: number;
}

/** Runs an endpoint for a caller that is already authenticated. */
export type AuthenticatedRun = (
	ctx: ActionCtx,
	request: Request,
	auth: AuthenticatedContext
) => Promise<Response>;

/**
 * Create an authenticated HTTP action wrapper
 * This is a factory function that wraps an HTTP action with authentication.
 * The handler receives the real Convex `ActionCtx`, so `ctx.runQuery` /
 * `ctx.runMutation` check their arguments and infer their return types.
 *
 * The returned action also carries `runAuthenticated`, the same endpoint after
 * authentication: body cap, scope checks and error mapping included. The MCP
 * server (`mcp/workspaceServerHttp.ts`) authenticates a key once and runs its
 * tools through it, so a tool can never do more than the HTTP route.
 */
export function createAuthenticatedHandler(
	handler: AuthenticatedRun,
	options: AuthenticatedHandlerOptions = {}
) {
	const runAuthenticated: AuthenticatedRun = async (ctx, request, auth) => {
		const origin = request.headers.get('Origin');
		// Cap the request body (authenticated callers only — auth reads headers,
		// not the body, so an unauthenticated flood never reaches this buffer).
		const capped = await enforceBodyCap(request, origin, options.maxBodyBytes);
		if (!capped.ok) return capped.response;
		try {
			return await handler(ctx, capped.request, auth);
		} catch (error) {
			logError('API handler error:', error);
			return errorResponse('internal', 'Internal server error', {
				rateLimit: auth.rateLimit,
				requestOrigin: origin,
			});
		}
	};

	return Object.assign(
		httpAction(async (ctx, request) => {
			const origin = request.headers.get('Origin');

			// Handle CORS preflight
			if (request.method === 'OPTIONS') {
				return new Response(null, {
					status: 204,
					headers: {
						...sharedCorsHeaders(undefined, origin),
						'Access-Control-Max-Age': '86400',
					},
				});
			}

			// Authenticate the request
			const authResult = await authenticateApiRequest(ctx as unknown as AuthContext, request);
			if (!authResult.success) return authFailureResponse(authResult, origin);

			const { rateLimit } = authResult;
			const response = await runAuthenticated(ctx, request, {
				keyId: authResult.keyId,
				scopes: authResult.scopes,
				rateLimit,
			});

			// Add rate limit and CORS headers to response
			const newHeaders = new Headers(response.headers);
			if (!newHeaders.has('X-RateLimit-Limit')) {
				newHeaders.set('X-RateLimit-Limit', String(rateLimit.limit));
				newHeaders.set('X-RateLimit-Remaining', String(rateLimit.remaining));
				newHeaders.set('X-RateLimit-Reset', String(rateLimit.reset));
			}

			// Ensure correct CORS origin on the response
			const corsH = sharedCorsHeaders(undefined, origin);
			for (const [key, value] of Object.entries(corsH)) {
				newHeaders.set(key, value);
			}

			return new Response(response.body, {
				status: response.status,
				headers: newHeaders,
			});
		}),
		{ runAuthenticated }
	);
}

/** The 401 or 429 for a request whose key did not authenticate. */
export function authFailureResponse(
	failure: Extract<Awaited<ReturnType<typeof authenticateApiRequest>>, { success: false }>,
	requestOrigin: string | null
): Response {
	const category: OperationErrorCategory =
		failure.status === 429 ? 'rate_limited' : 'unauthenticated';
	return errorResponse(category, failure.error, {
		...(failure.reason ? { data: { reason: failure.reason } } : {}),
		retryAfter: failure.retryAfter,
		rateLimit: failure.rateLimit,
		requestOrigin,
	});
}
