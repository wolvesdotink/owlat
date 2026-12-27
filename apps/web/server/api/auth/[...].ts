// Proxy auth requests to Convex to avoid CORS issues
// See: https://www.better-auth.com/docs/integrations/convex
import { logError } from '~/lib/runtimeLog';
import { authPathHasTraversal } from '~~/server/utils/authPath';

export default defineEventHandler(async (event) => {
	const config = useRuntimeConfig();
	const convexSiteUrl = config.convexSiteUrlInternal || config.public.convexSiteUrl;

	if (!convexSiteUrl) {
		throw createError({
			statusCode: 500,
			message: 'NUXT_PUBLIC_CONVEX_SITE_URL is not configured',
		});
	}

	// Get the path after /api/auth/
	const path = event.path.replace(/^\/api\/auth/, '/api/auth');

	// Reject any path that normalises to a dot-dot traversal before it is
	// concatenated onto the Convex site URL — see `authPathHasTraversal`. Only the
	// path segment can traverse under `new URL()`; the query/fragment cannot, so a
	// legitimate `?redirect=...` value carrying `..` is not falsely rejected.
	const pathOnly = path.split(/[?#]/, 1)[0] ?? path;
	if (authPathHasTraversal(pathOnly)) {
		throw createError({ statusCode: 400, message: 'Invalid auth path' });
	}

	// Build the target URL
	const targetUrl = `${convexSiteUrl.replace(/\/+$/, '')}${path}`;
	// Validate URL early so misconfigurations fail clearly
	if (!URL.canParse(targetUrl)) {
		throw createError({
			statusCode: 500,
			message: `Invalid NUXT_PUBLIC_CONVEX_SITE_URL or auth path: ${targetUrl}`,
		});
	}

	// Get request body for non-GET requests
	let body: string | undefined;
	if (event.method !== 'GET' && event.method !== 'HEAD') {
		body = await readRawBody(event);
	}

	// Forward headers, filtering out host-related ones
	const headers = new Headers();
	const incomingHeaders = getHeaders(event);

	for (const [key, value] of Object.entries(incomingHeaders)) {
		// Skip headers that shouldn't be forwarded
		if (
			key.toLowerCase() === 'host' ||
			key.toLowerCase() === 'connection' ||
			key.toLowerCase() === 'content-length'
		) {
			continue;
		}
		if (value) {
			headers.set(key, value);
		}
	}

	// Explicitly ensure cookies are forwarded
	const cookieHeader = getHeader(event, 'cookie');
	if (cookieHeader) {
		headers.set('cookie', cookieHeader);
	}

	// X-Forwarded-For carries the connecting peer only, never the value the client
	// sent: the attempt limits (convex/auth/attemptLimit.ts) may read this header,
	// and a client that could choose it would get a fresh allowance per request.
	// Behind a reverse proxy the peer is that proxy, whose private address those
	// limits do not count, so sign-in there is limited per account. Limits per
	// client on browser traffic come from the proxy's own IP header with
	// X-Owlat-Proxy-Secret, both forwarded above, not from the dropped value.
	const peerIp = getRequestIP(event);
	if (peerIp) {
		headers.set('x-forwarded-for', peerIp);
	} else {
		headers.delete('x-forwarded-for');
	}

	// Make the proxied request to Convex
	let response: Response;
	try {
		response = await fetch(targetUrl, {
			method: event.method,
			headers,
			body,
			// Auth callback URLs are browser destinations, not server fetch targets.
			// Preserve the redirect and its session cookies for the browser rather
			// than forwarding request headers to a second origin on the server.
			redirect: 'manual',
		});
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		if (import.meta.dev) {
			logError('[Auth Proxy] Failed to reach Convex auth endpoint', {
				targetUrl,
				method: event.method,
				error: errorMessage,
			});
		}

		throw createError({
			statusCode: 502,
			statusMessage: 'Bad Gateway',
			message: import.meta.dev
				? `Failed to reach Convex auth endpoint at ${targetUrl}. Check NUXT_PUBLIC_CONVEX_SITE_URL and ensure Convex dev is running.`
				: 'Authentication service is temporarily unavailable',
			data: import.meta.dev
				? {
						targetUrl,
						method: event.method,
						cause: errorMessage,
					}
				: undefined,
		});
	}

	// Handle Set-Cookie headers specially - there can be multiple
	// We need to modify cookies to work with our proxy domain
	const setCookieHeaders = response.headers.getSetCookie();
	if (setCookieHeaders && setCookieHeaders.length > 0) {
		for (let cookie of setCookieHeaders) {
			// Remove Domain attribute so cookie works on current domain (localhost or production)
			cookie = cookie.replace(/;\s*Domain=[^;]*/gi, '');
			// Remove Secure flag for localhost development
			if (import.meta.dev) {
				cookie = cookie.replace(/;\s*Secure/gi, '');
			}
			// Ensure SameSite is set to Lax for cross-site compatibility
			if (!cookie.toLowerCase().includes('samesite')) {
				cookie += '; SameSite=Lax';
			}
			appendResponseHeader(event, 'Set-Cookie', cookie);
		}
	}

	// Forward other response headers back to client
	for (const [key, value] of response.headers) {
		const lowerKey = key.toLowerCase();
		// Skip headers that H3 handles automatically or that we handle specially
		if (
			lowerKey !== 'content-encoding' &&
			lowerKey !== 'transfer-encoding' &&
			lowerKey !== 'content-length' &&
			lowerKey !== 'set-cookie'
		) {
			setHeader(event, key, value);
		}
	}

	// Set status code
	setResponseStatus(event, response.status);

	// Return response body
	const responseBody = await response.text();
	return responseBody;
});
