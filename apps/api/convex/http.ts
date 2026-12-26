import { httpRouter } from 'convex/server';
import { beginUpload, finishUpload, abortUpload } from './storage/uploadsHttp';
import { authComponent, createAuth } from './auth/auth';
import { withVerifiedClientIp } from './auth/ipAddress';
import { trackOpen, trackClick, trackProbe, trackingTlsAsk } from './delivery/trackingHttp';
import { seedAdmin } from './auth/seedAdminHttp';
import { registerSeedDemoRoutes } from './seedDemo/indexHttp';
import { registerSampleDataRoutes } from './sampleData/manageHttp';
import { registerPublicApiRoutes } from './publicApi/v1Http';
import { registerBookingRoutes } from './booking/publicHttp';
import { postboxMcp } from './mcp/serverHttp';
import { mcpMethodNotAllowed } from './mcp/transport';
import { workspaceMcp } from './mcp/workspaceServerHttp';
import { resetHttp } from './devShortcuts/resetHttp';
import {
	handleOneClickUnsubscribe,
	handleSeedProbeUnsubscribe,
	redirectUnsubscribeLinkToPage,
	verifyUnsubscribeToken,
} from './delivery/unsubscribeHttp';
import { verifyPreferenceToken, updatePreferences } from './delivery/preferencesHttp';
import { registerTestPreviewRoutes } from './delivery/testPreviewHttp';
import { submitForm, handleFormCors } from './forms/apiHttp';
import {
	providerFeedbackWebhook,
	webhookUrlValidationProbe,
} from './webhooks/providerFeedbackHttp';
import { pluginFeedbackWebhook } from './webhooks/pluginFeedbackHttp';
import { handleMailWebhook } from './mail/webhookHttp';
import { handleInboundWebhook } from './inbox/inboundWebhookHttp';
import { handleRawMessageDownload, handleRawMessageUpload } from './mail/external/rawUploadHttp';
import { serveSealedBlob } from './mail/sealedBlobHttp';
import { serveAttachmentShare } from './mail/attachmentShareHttp';
import { handleVerifyCredential } from './mail/authHttp';
import { registerMailboxAllowanceRoute } from './mail/sendingLimitHttp';
import { handleTlsReportWebhook } from './domains/tlsReportsHttp';
import { handleDmarcReportWebhook } from './domains/dmarcReportsHttp';
import { handleMtaWorkerReport } from './maintenance/workerReportHttp';
import {
	handleSmsWebhook,
	handleWhatsAppWebhook,
	handleGenericWebhook,
} from './webhooks/channelsHttp';
import { handleGithubWebhook } from './webhooks/githubHttp';
import { verifyContactDoiToken, confirmContactDoi } from './topics/doiHttp';
import { getCampaignArchive } from './campaigns/archiveHttp';
import { getShareLink } from './shareLinks/viewHttp';

const http = httpRouter();

http.route({ path: '/storage/upload/begin', method: 'POST', handler: beginUpload });
http.route({ path: '/storage/upload/finish', method: 'POST', handler: finishUpload });
http.route({ path: '/storage/upload/abort', method: 'POST', handler: abortUpload });

// Email tracking routes
// Open tracking pixel: GET /t/o/{emailSendId}
http.route({ pathPrefix: '/t/o/', method: 'GET', handler: trackOpen });

// Click tracking redirect: GET /t/c/{emailSendId}/{encodedUrl}
http.route({ pathPrefix: '/t/c/', method: 'GET', handler: trackClick });

// Tracking-domain probe: GET /t/probe/{nonce}
http.route({ pathPrefix: '/t/probe/', method: 'GET', handler: trackProbe });

// The bundled proxy's certificate gate for tracking domains: GET /t/tls-ask?domain=
http.route({ path: '/t/tls-ask', method: 'GET', handler: trackingTlsAsk });

// ============ UNSUBSCRIBE ROUTES ============

// One-click unsubscribe (RFC 8058): POST /unsub/{token}
http.route({
	pathPrefix: '/unsub/',
	method: 'POST',
	handler: handleOneClickUnsubscribe,
});

// CORS preflight for the one-click POST, which the recipient page also sends
http.route({
	pathPrefix: '/unsub/',
	method: 'OPTIONS',
	handler: handleOneClickUnsubscribe,
});

// A person opening the header URL: redirect to the confirm page, never unsubscribe
http.route({
	pathPrefix: '/unsub/',
	method: 'GET',
	handler: redirectUnsubscribeLinkToPage,
});

// One-click unsubscribe target of a deliverability seed probe (RFC 8058):
// POST /unsub/probe/{token}. More specific than `/unsub/`, so the router
// prefers it for probe tokens; a probe token never resolves to a contact.
http.route({
	pathPrefix: '/unsub/probe/',
	method: 'POST',
	handler: handleSeedProbeUnsubscribe,
});

// The one-click target of a test preview (see testPreviewHttp.ts).
registerTestPreviewRoutes(http);

// Verify unsubscribe token: GET /unsub/verify/{token}
http.route({
	pathPrefix: '/unsub/verify/',
	method: 'GET',
	handler: verifyUnsubscribeToken,
});

// CORS preflight for verify endpoint
http.route({
	pathPrefix: '/unsub/verify/',
	method: 'OPTIONS',
	handler: verifyUnsubscribeToken,
});

// ============ PREFERENCE CENTER ROUTES ============

// Verify preference token: GET /prefs/verify/{token}
http.route({
	pathPrefix: '/prefs/verify/',
	method: 'GET',
	handler: verifyPreferenceToken,
});

// CORS preflight for preference verify endpoint
http.route({
	pathPrefix: '/prefs/verify/',
	method: 'OPTIONS',
	handler: verifyPreferenceToken,
});

// Update preferences: POST /prefs/update/{token}
http.route({
	pathPrefix: '/prefs/update/',
	method: 'POST',
	handler: updatePreferences,
});

// CORS preflight for preference update endpoint
http.route({
	pathPrefix: '/prefs/update/',
	method: 'OPTIONS',
	handler: updatePreferences,
});

// ============ PUBLIC API v1 ROUTES ============
// The whole /api/v1 surface (health, CORS preflights, contacts, events,
// transactional, topics) registers from `publicApi/v1Http.ts`, the same way the
// sample-data routes do. It is one versioned contract with one set of URLs, and
// keeping it here pushed this file past the ~500 LOC ratchet.
registerPublicApiRoutes(http);

// The Postbox MCP server (mcp/serverHttp.ts). This URL goes into AI client
// configs we do not own, so it stays written out. No OPTIONS route: browsers
// are refused on purpose.
http.route({ path: '/mcp/postbox', method: 'POST', handler: postboxMcp });
http.route({ path: '/mcp/postbox', method: 'GET', handler: mcpMethodNotAllowed });
http.route({ path: '/mcp/postbox', method: 'DELETE', handler: mcpMethodNotAllowed });

// The workspace MCP server (mcp/workspaceServerHttp.ts): the public API's
// operations as tools, authenticated with an API key.
http.route({ path: '/mcp/workspace', method: 'POST', handler: workspaceMcp });
http.route({ path: '/mcp/workspace', method: 'GET', handler: mcpMethodNotAllowed });
http.route({ path: '/mcp/workspace', method: 'DELETE', handler: mcpMethodNotAllowed });

// ============ FORM SUBMISSION ENDPOINTS ============

// CORS preflight for form submission
http.route({
	pathPrefix: '/forms/',
	method: 'OPTIONS',
	handler: handleFormCors,
});

// POST /forms/{formId} - Submit a form (public endpoint)
http.route({
	pathPrefix: '/forms/',
	method: 'POST',
	handler: submitForm,
});

// ============ EMAIL PROVIDER WEBHOOK ENDPOINTS ============
//
// One handler, one adapter registry (webhooks/adapters/index.ts), and one route
// per kind WRITTEN OUT — no loop over the registry and no path built from a
// kind. These URLs live in provider consoles we do not own, so a route that can
// move itself is a feedback stream that can stop without a symptom. Adding a
// provider adds a block here; nothing here ever changes for one that exists.

// POST /webhooks/resend - Handle Resend webhook events (bounce, complaint)
http.route({
	path: '/webhooks/resend',
	method: 'POST',
	handler: providerFeedbackWebhook('resend'),
});

// POST /webhooks/emailit - Handle Emailit delivery feedback
http.route({
	path: '/webhooks/emailit',
	method: 'POST',
	handler: providerFeedbackWebhook('emailit'),
});

// POST /webhooks/mandrill - Mailchimp Transactional feedback batch
// (send, deferral, hard/soft bounce, spam, unsub, reject — never open/click)
http.route({
	path: '/webhooks/mandrill',
	method: 'POST',
	handler: providerFeedbackWebhook('mandrill'),
});

// GET /webhooks/mandrill - Mandrill's unsigned URL-validation probe. Convex
// routes HEAD (which is what Mandrill actually sends) to the GET handler.
http.route({
	path: '/webhooks/mandrill',
	method: 'GET',
	handler: webhookUrlValidationProbe,
});

// POST /webhooks/mta - Handle custom MTA webhook events (bounce, complaint, IP events)
http.route({
	path: '/webhooks/mta',
	method: 'POST',
	handler: providerFeedbackWebhook('mta'),
});

// POST /webhooks/ses - Handle AWS SES feedback via SNS (bounce, complaint, delivery)
http.route({
	path: '/webhooks/ses',
	method: 'POST',
	handler: providerFeedbackWebhook('ses'),
});

// POST /webhooks/plugin/<pluginId> - feedback from a BUNDLED PLUGIN transport. One route for every
// plugin-tier transport, keyed by plugin id rather than by kind, dispatched through the generated
// webhook registry behind the hosted-contribution authorization seam. A `pathPrefix` because the
// addressable set is whatever `plugins.config.ts` bundles — but the prefix itself is WRITTEN OUT,
// for the same reason every path above is: these URLs get pasted into provider consoles we do not
// own, and a path assembled from a variable is a path that can move without anyone editing this
// file. `PLUGIN_FEEDBACK_PATH_PREFIX` in the handler is the parsing half of the same string;
// `webhooks/__tests__/pluginFeedbackRouteRegistration.test.ts` drives the real router with it, so
// the two cannot drift apart silently.
http.route({
	pathPrefix: '/webhooks/plugin/',
	method: 'POST',
	handler: pluginFeedbackWebhook,
});

// POST /webhooks/mta-mailbox - Personal-mail (Postbox) inbound delivery from MTA
http.route({
	path: '/webhooks/mta-mailbox',
	method: 'POST',
	handler: handleMailWebhook,
});

// POST /webhooks/mta-inbound - team-inbox (AI shared inbox) delivery from MTA.
// Standalone for the same reason its mailbox sibling above is: the payload
// carries the whole message, and the shared webhook pipeline caps a body at
// 5 MiB pre-auth (see inbox/inboundWebhookHttp.ts).
http.route({
	path: '/webhooks/mta-inbound',
	method: 'POST',
	handler: handleInboundWebhook,
});

// POST /mail-sync/raw-message - raw `.eml` upload from the mail-sync worker.
// An HTTP action, not a function argument: a function-call body is capped at
// 16 MiB and base64 inflates by 4/3, which silently dropped every message over
// ~12 MiB of source (see mail/external/rawUploadHttp.ts).
http.route({
	path: '/mail-sync/raw-message',
	method: 'POST',
	handler: handleRawMessageUpload,
});

// GET /mail-sync/raw-message?opId= - the raw `.eml` an `append` write-back
// uploads to the provider (see mail/external/rawUploadHttp.ts).
http.route({
	path: '/mail-sync/raw-message',
	method: 'GET',
	handler: handleRawMessageDownload,
});

// POST /webhooks/mta-verify-credential - app-password verification for MTA SMTP submission
http.route({
	path: '/webhooks/mta-verify-credential',
	method: 'POST',
	handler: handleVerifyCredential,
});

registerMailboxAllowanceRoute(http); // POST /webhooks/mta-mailbox-allowance — see mail/sendingLimitHttp.ts

// POST /webhooks/mta-tls-report - inbound TLS-RPT (RFC 8460) aggregate reports
// forwarded from the MTA's system inbound route for the `_smtp._tls` rua address
http.route({
	path: '/webhooks/mta-tls-report',
	method: 'POST',
	handler: handleTlsReportWebhook,
});

// POST /webhooks/mta-dmarc-report - inbound DMARC aggregate (RUA) reports
// forwarded from the MTA's system inbound route for Owlat's report address
http.route({
	path: '/webhooks/mta-dmarc-report',
	method: 'POST',
	handler: handleDmarcReportWebhook,
});

// POST /webhooks/mta-worker-report - the MTA's wire-version report, at startup
// and every 5 minutes (maintenance/workerRegistry.ts)
http.route({
	path: '/webhooks/mta-worker-report',
	method: 'POST',
	handler: handleMtaWorkerReport,
});

// GET /sealed-blob - decrypt-serving proxy for sealed storage blobs (Sealed
// Mail E8b). Reads a sealed blob named by a capability token, unseals it, and
// streams the plaintext bytes to the web reader / IMAP bridge / outbound MTA.
http.route({
	path: '/sealed-blob',
	method: 'GET',
	handler: serveSealedBlob,
});

// CORS preflight for the sealed-blob proxy
http.route({
	path: '/sealed-blob',
	method: 'OPTIONS',
	handler: serveSealedBlob,
});

// GET /attachment-share/{token} - the PUBLIC expiring-token download for a file
// the composer lifted out of a message. No session and no
// signature: the token in the path is the whole capability, and every gate
// (revoked / expired / narrowed to the mailbox / bytes reclaimed) is decided
// per request inside the handler.
http.route({
	pathPrefix: '/attachment-share/',
	method: 'GET',
	handler: serveAttachmentShare,
});

// ============ CHANNEL WEBHOOK ENDPOINTS ============

// POST /webhooks/sms - Twilio SMS inbound
http.route({
	path: '/webhooks/sms',
	method: 'POST',
	handler: handleSmsWebhook,
});

// POST /webhooks/whatsapp - Meta WhatsApp inbound
http.route({
	path: '/webhooks/whatsapp',
	method: 'POST',
	handler: handleWhatsAppWebhook,
});

// GET /webhooks/whatsapp - Meta webhook verification challenge
http.route({
	path: '/webhooks/whatsapp',
	method: 'GET',
	handler: handleWhatsAppWebhook,
});

// POST /webhooks/channel - Generic webhook inbound
http.route({
	path: '/webhooks/channel',
	method: 'POST',
	handler: handleGenericWebhook,
});

// POST /webhooks/github - GitHub PR merge events → mark code-work tasks merged
http.route({
	path: '/webhooks/github',
	method: 'POST',
	handler: handleGithubWebhook,
});

// ============ DOI CONFIRMATION ROUTES ============

// GET /confirm/doi/verify - Verify contact DOI token (get info before confirming)
http.route({
	path: '/confirm/doi/verify',
	method: 'GET',
	handler: verifyContactDoiToken,
});

// CORS preflight for verify endpoint
http.route({
	path: '/confirm/doi/verify',
	method: 'OPTIONS',
	handler: verifyContactDoiToken,
});

// POST /confirm/doi - Confirm contact DOI via token
http.route({
	path: '/confirm/doi',
	method: 'POST',
	handler: confirmContactDoi,
});

// CORS preflight for confirm endpoint
http.route({
	path: '/confirm/doi',
	method: 'OPTIONS',
	handler: confirmContactDoi,
});

// ============ CAMPAIGN ARCHIVE ROUTES ============

// GET /archive/{token} - Public campaign archive
http.route({
	pathPrefix: '/archive/',
	method: 'GET',
	handler: getCampaignArchive,
});

// CORS preflight for archive endpoint
http.route({
	pathPrefix: '/archive/',
	method: 'OPTIONS',
	handler: getCampaignArchive,
});

// ============ SHARE LINK ROUTES ============

// GET /share/{token} - Public share link preview
http.route({
	pathPrefix: '/share/',
	method: 'GET',
	handler: getShareLink,
});

// CORS preflight for share link endpoint
http.route({
	pathPrefix: '/share/',
	method: 'OPTIONS',
	handler: getShareLink,
});

// ============ ADMIN SEED ENDPOINT ============

// POST /seed/admin - Seed the first admin user (one-shot, protected by instance secret)
http.route({
	path: '/seed/admin',
	method: 'POST',
	handler: seedAdmin,
});

registerSeedDemoRoutes(http); // POST /seed/demo{,/sending} (dev only) — see seedDemo/indexHttp.ts
registerSampleDataRoutes(http); // POST /sample-data/{install,remove,status} — see sampleData/manageHttp.ts
registerBookingRoutes(http); // /booking/{page,book,manage,cancel,reschedule}/ — see booking/publicHttp.ts

// POST /dev/reset - Wipe instance back to blank slate (dev/selfhost only)
http.route({
	path: '/dev/reset',
	method: 'POST',
	handler: resetHttp,
});

// ============ THIRD-PARTY ROUTE REGISTRATIONS ============
// IMPORTANT: Register third-party routes (BetterAuth) AFTER all custom
// http.route() calls. Their registerRoutes() implementations interfere with
// subsequent route registrations in the Convex HTTP router.

// Register BetterAuth routes with the HTTP router
// This handles all /api/auth/* endpoints
// Cast required: BetterAuth component bundles its own copy of Convex types
// which are structurally identical but nominally different (bun duplicate resolution)
// cors is required for the desktop app: the browser web client proxies auth
// same-origin through the Nuxt server, but the desktop webview calls this
// router cross-origin (auth-client.ts desktop branch, crossDomain plugin with
// a Better-Auth-Cookie header → CORS preflight). Without it registerRoutes
// only adds GET/POST routes, so every OPTIONS preflight 404s and desktop
// sign-in cannot reach /api/auth/* at all. `cors: true` allowlists the
// resolved trustedOrigins (SITE_URL, tauri://localhost, …) and the
// Better-Auth-Cookie / Set-Better-Auth-Cookie header pair.
//
// `withVerifiedClientIp` removes a CF-Connecting-IP / X-Real-IP header whose
// proxy secret does not verify before BetterAuth reads it, so the sign-in and
// password-reset limiter trusts the same headers as the public limiter
// (lib/clientIp.ts).
const createRouteAuth = (ctx: Parameters<typeof createAuth>[0]) =>
	withVerifiedClientIp(createAuth(ctx));
// Lazy: `registerRoutes` builds a whole Better Auth instance to read its paths,
// and this module is loaded for every HTTP request and once per deploy.
authComponent.registerRoutesLazy(
	http,
	createRouteAuth as Parameters<typeof authComponent.registerRoutesLazy>[1],
	{
		cors: true,
	}
);

export default http;
