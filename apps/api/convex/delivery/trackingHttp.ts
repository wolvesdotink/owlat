import { httpAction } from '../_generated/server';
import { internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import { getClientIp } from '../lib/publicRateLimit';
import { isValidConvexId, isSafeRedirectUrl } from '../lib/inputGuards';
import { getOptional } from '../lib/env';
import { logError } from '../lib/runtimeLog';
import { isSeedProbeId } from '@owlat/shared/seedPlacement';
import { isValidDomain } from '@owlat/shared/utils/validation';
import { constantTimeEqual, hmacSignature } from '../webhooks/security';
import { decodeTrackedTarget, trackedLinkSigningInput } from './sendComposition/trackingUrl';
import { classifyOpenRequest } from './automatedOpens';
import { classifyClickRequest } from './automatedClicks';
import {
	TRACKING_PROBE_PATH_PREFIX,
	isTrackingProbeNonce,
	trackingProbeAnswer,
} from './trackingProbe';

/**
 * Verify the HMAC that binds a click-tracking redirect target to its
 * emailSendId. The encode side (delivery/sendComposition/transform.ts) signs
 * `trackedLinkSigningInput(emailSendId, encodedUrl)` with UNSUBSCRIBE_SECRET; an
 * attacker who knows a valid emailSendId (every recipient gets one) but cannot
 * forge the signature therefore cannot swap the encoded-URL segment to point
 * the trusted tracking domain at an arbitrary host (open redirect / phishing).
 */
async function verifyTrackingSignature(
	emailSendId: string,
	encodedUrl: string,
	signature: string
): Promise<boolean> {
	const secret = getOptional('UNSUBSCRIBE_SECRET');
	if (!secret || !signature) return false;
	try {
		const expected = await hmacSignature(
			secret,
			trackedLinkSigningInput(emailSendId, encodedUrl),
			'sha256',
			'base64url'
		);
		return constantTimeEqual(expected, signature);
	} catch {
		return false;
	}
}

// 1x1 transparent GIF pixel (as Uint8Array instead of Buffer)
// Base64: R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7
const TRACKING_PIXEL = new Uint8Array([
	0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
	0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00,
	0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x01, 0x44, 0x00, 0x3b,
]);

// HTTP action for open tracking (tracking pixel).
//
// INTENTIONAL ASYMMETRY vs trackClick: the open pixel accepts any well-formed
// emailSendId with NO signature, whereas trackClick requires an HMAC that binds
// the redirect target to its emailSendId. The asymmetry is deliberate, not an
// oversight:
//   - The id must be embedded in the <img> src so the mail client can fetch it;
//     it is therefore already visible to the recipient and cannot be a secret.
//     A signature would only bind the id to itself (trackClick signs id+URL —
//     there is a separate target to forge; an open has none).
//   - Forging an open exposes NO data and grants no redirect: it can only
//     inflate the open count for a known send. That send's own tracking
//     budget (`recordTrackingHit`) caps that abuse; opens are analytics-only.
// Future option: sign the pixel path (id + a short expiry) the same way
// trackClick signs its target, if open-count integrity ever needs to be
// stronger than rate-limited best-effort. See CONTEXT.md "Outbound lifecycle".
export const trackOpen = httpAction(async (ctx, request) => {
	// Extract emailSendId from URL path
	const url = new URL(request.url);
	const pathParts = url.pathname.split('/');
	// Expected path: /t/o/{emailSendId}
	const emailSendId = pathParts[3];

	// Response headers for tracking pixel
	const pixelHeaders = {
		'Content-Type': 'image/gif',
		'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
		Pragma: 'no-cache',
		Expires: '0',
	};

	// A deliverability SEED PROBE tracks under its opaque probe id, which is NOT
	// a Convex document id — but it does satisfy `isValidConvexId`'s shape, so it
	// has to be rejected by name. Without this the probe's open would consume the
	// rate-limit bucket and then throw inside `sendLifecycle.transition`'s
	// `v.id('emailSends')` validator, logging an error on every single probe.
	// A probe open is a measurement of the mailbox, never an analytics event.
	if (!emailSendId || isSeedProbeId(emailSendId) || !isValidConvexId(emailSendId)) {
		// Return pixel anyway to avoid broken images
		return new Response(TRACKING_PIXEL, {
			status: 200,
			headers: pixelHeaders,
		});
	}

	// One commit spends a tracking token (the send's own, see
	// `recordTrackingHit`) and, inside the budget, records the open. The pixel is
	// returned whatever happens to it.
	const ip = getClientIp(request);
	try {
		// Only the coarse client class leaves this handler; the User-Agent and IP
		// it was judged on are not stored (see `automatedOpens.ts`).
		const agent = classifyOpenRequest({
			userAgent: request.headers.get('User-Agent'),
			clientIp: ip,
		});
		await ctx.runMutation(internal.delivery.tracking.recordTrackingHit, {
			clientIp: ip,
			event: { emailSendId, transition: { to: 'opened', at: Date.now(), agent } },
		});
	} catch {
		// Log error but still return pixel to avoid broken images
		logError('Failed to record open event for:', emailSendId);
	}

	// Always return 1x1 transparent GIF
	return new Response(TRACKING_PIXEL, {
		status: 200,
		headers: pixelHeaders,
	});
});

// HTTP action for click tracking (redirect)
export const trackClick = httpAction(async (ctx, request) => {
	const url = new URL(request.url);
	const pathParts = url.pathname.split('/');
	// Expected path: /t/c/{emailSendId}/{base64EncodedUrl}/{signature}
	const emailSendId = pathParts[3];
	const encodedUrl = pathParts[4];
	const signature = pathParts[5];

	// Default redirect URL if something goes wrong
	let redirectUrl = '/';
	let hasValidTarget = false;

	// A seed probe's wrapped link. The probe id passes `isValidConvexId`'s shape
	// check but is not a document id, so without an explicit branch here the
	// handler would call `getEmailSendForTracking` with a non-id OUTSIDE any
	// try/catch and 500 a public endpoint.
	//
	// The redirect itself still resolves properly: the target's HMAC was signed
	// with the probe id exactly as a subscriber's is signed with their send id,
	// so it is verified here on the same code path and the probe follows the same
	// hop a real click follows. What is skipped is everything ANALYTICS — no
	// lookup, no `sendLifecycle` transition, no click row — because a probe is a
	// measurement of a mailbox and must never enter a campaign's click rate.
	if (emailSendId !== undefined && isSeedProbeId(emailSendId)) {
		let probeTarget = '/';
		try {
			if (
				encodedUrl &&
				signature &&
				(await verifyTrackingSignature(emailSendId, encodedUrl, signature))
			) {
				const decoded = decodeTrackedTarget(encodedUrl);
				if (isSafeRedirectUrl(decoded)) probeTarget = new URL(decoded).toString();
			}
		} catch {
			// An undecodable target is simply not followed. Never logged: the only
			// caller is our own worker, and there is no attacker signal to raise.
		}
		return new Response(null, {
			status: 302,
			headers: { Location: probeTarget, 'Cache-Control': 'no-store, no-cache, must-revalidate' },
		});
	}

	if (emailSendId && encodedUrl && signature) {
		try {
			// Reject any target whose HMAC signature does not bind it to this
			// emailSendId — without this an attacker holding one valid tracking
			// link could repoint the trusted tracking domain at an arbitrary host
			// (open redirect). Only decode + honor the URL once the signature checks.
			if (await verifyTrackingSignature(emailSendId, encodedUrl, signature)) {
				const decodedUrl = decodeTrackedTarget(encodedUrl);
				if (isSafeRedirectUrl(decodedUrl)) {
					redirectUrl = new URL(decodedUrl).toString();
					hasValidTarget = true;
				}
			} else {
				logError('Rejected tracking redirect with invalid signature for:', emailSendId);
			}
		} catch {
			logError('Failed to decode URL:', encodedUrl);
		}
	}

	if (!emailSendId || !isValidConvexId(emailSendId)) {
		hasValidTarget = false;
		redirectUrl = '/';
	}

	if (hasValidTarget && emailSendId) {
		const send = await ctx.runQuery(internal.delivery.tracking.getEmailSendForTracking, {
			emailSendId: emailSendId as Id<'emailSends'>,
		});
		if (!send) {
			hasValidTarget = false;
			redirectUrl = '/';
		}
	}

	// One commit spends a tracking token, also for a target that is not followed
	// (then the caller's, since there is no send to charge), and, inside the
	// budget, records the click. The redirect is the same whatever happens to it.
	const ip = getClientIp(request);
	const isRecordable = hasValidTarget && emailSendId !== undefined && encodedUrl !== undefined;
	try {
		// As with opens, only the coarse client class leaves this handler (see
		// `automatedClicks.ts`).
		const agent = classifyClickRequest({ userAgent: request.headers.get('User-Agent') });
		await ctx.runMutation(internal.delivery.tracking.recordTrackingHit, {
			clientIp: ip,
			...(isRecordable
				? {
						event: {
							emailSendId,
							transition: { to: 'clicked' as const, at: Date.now(), url: redirectUrl, agent },
						},
					}
				: {}),
		});
	} catch {
		// Log error but still redirect user
		logError('Failed to record click event for:', emailSendId);
	}

	// Always redirect to the original URL
	return new Response(null, {
		status: 302,
		headers: {
			Location: redirectUrl,
			'Cache-Control': 'no-store, no-cache, must-revalidate',
		},
	});
});

// HTTP action for the tracking-domain probe: GET /t/probe/{nonce}. The
// tracking-domain check (domains/trackingDomainCheck.ts) calls it through the
// operator's tracking host to prove that host serves this deployment's
// tracking routes over HTTPS. It reads and writes nothing but its own rate
// limit, and its answer is useless outside the probe (see trackingProbe.ts).
export const trackProbe = httpAction(async (ctx, request) => {
	const headers = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' };
	const nonce = new URL(request.url).pathname.slice(TRACKING_PROBE_PATH_PREFIX.length);
	if (!isTrackingProbeNonce(nonce)) return new Response('Not found', { status: 404, headers });

	const { ok } = await ctx.runMutation(internal.lib.publicRateLimit.checkPublicRateLimit, {
		limitType: 'trackingProbe',
		key: getClientIp(request),
	});
	if (!ok) return new Response('Too many requests', { status: 429, headers });

	const secret = getOptional('UNSUBSCRIBE_SECRET');
	if (!secret) return new Response('Tracking is not configured', { status: 503, headers });
	return new Response(await trackingProbeAnswer(secret, nonce), { status: 200, headers });
});

// HTTP action for the bundled Caddy's on-demand TLS: GET /t/tls-ask?domain=<name>.
// Caddy asks it before taking a certificate for a name no site block lists, and
// takes one only on a 2xx. Only tracking domains pass, so a stray name pointed
// at the server cannot spend the ACME account's rate limit. The answer says no
// more than whether a host is a tracking domain, which every tracked link in a
// sent mail shows anyway.
export const trackingTlsAsk = httpAction(async (ctx, request) => {
	const headers = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' };
	const domain = (new URL(request.url).searchParams.get('domain') ?? '')
		.trim()
		.toLowerCase()
		.replace(/\.$/, '');
	const known =
		isValidDomain(domain) &&
		(await ctx.runQuery(internal.domains.trackingDomains.isTrackingDomainHost, { domain }));
	return known
		? new Response('ok', { status: 200, headers })
		: new Response('Not found', { status: 404, headers });
});
