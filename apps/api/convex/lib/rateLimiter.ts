import { RateLimiter, SECOND, MINUTE, HOUR } from '@convex-dev/rate-limiter';
import { components } from '../_generated/api';
import { AI_RATE_LIMITS } from './aiRateLimits';

/**
 * Persistent rate limiter using Convex database storage
 * This properly persists rate limit state across function invocations
 */
export const rateLimiter = new RateLimiter(components.rateLimiter, {
	...AI_RATE_LIMITS,

	// API rate limit: 10 requests per second per API key
	// Using token bucket to allow some burst capacity
	apiRequest: {
		kind: 'token bucket',
		rate: 10,
		period: SECOND,
		capacity: 15, // Allow burst up to 15 requests
	},

	// Writes to transactional emails, saved blocks and the brand kit through the
	// API, per key. Each one renders the email and can rewrite every email
	// linking a saved block, so they get a bucket of their own, apart from the
	// request limit above and the send caps below.
	apiTemplateWrite: {
		kind: 'token bucket',
		rate: 60,
		period: MINUTE,
		capacity: 30,
	},

	// Renders through the API, per key: `POST /api/v1/render` and the dry run
	// of `POST /api/v1/transactional`. Each one renders or composes a whole
	// email and writes nothing, so it has a bucket apart from template writes
	// and never touches the send caps below.
	apiRender: {
		kind: 'token bucket',
		rate: 60,
		period: MINUTE,
		capacity: 30,
	},

	// The transactional send caps (transactional/sendCaps.ts) are not defined
	// here: an instance admin sets them, so each call passes its config inline.

	// Failed API-key authentications, keyed per client IP. A wrong or unknown key
	// never reaches the per-key `apiRequest` bucket (there is no key to key it
	// on), so without a coarse per-IP failure throttle an attacker can probe key
	// hashes against the store unbounded. Only FAILURES consume a token, so a
	// legitimate client presenting a valid key is never affected. Generous enough
	// that an occasional typo'd key never trips it.
	apiKeyAuthFailure: {
		kind: 'token bucket',
		rate: 20,
		period: MINUTE,
		capacity: 40,
	},

	// What one AI client may change in mail without asking (mcp/limits.ts), counted
	// in conversations (or drafts) and keyed per client. The external pair is lower
	// because every change there is replayed at the mail provider. A capacity is
	// never below the largest batch, or that batch could never run.
	mcpOrganize: { kind: 'token bucket', rate: 100, period: 10 * MINUTE, capacity: 100 },
	mcpOrganizeDaily: { kind: 'token bucket', rate: 2000, period: 24 * HOUR, capacity: 2000 },
	mcpOrganizeExternal: { kind: 'token bucket', rate: 50, period: 10 * MINUTE, capacity: 50 },
	mcpOrganizeExternalDaily: { kind: 'token bucket', rate: 500, period: 24 * HOUR, capacity: 500 },
	mcpTrash: { kind: 'token bucket', rate: 25, period: 10 * MINUTE, capacity: 25 },
	mcpTrashDaily: { kind: 'token bucket', rate: 100, period: 24 * HOUR, capacity: 100 },
	mcpDraft: { kind: 'token bucket', rate: 30, period: 10 * MINUTE, capacity: 30 },
	mcpDraftDaily: { kind: 'token bucket', rate: 200, period: 24 * HOUR, capacity: 200 },
	// In recipients, not emails: one email to fifty people reaches as many as fifty.
	mcpSend: { kind: 'token bucket', rate: 50, period: HOUR, capacity: 50 },
	mcpSendDaily: { kind: 'token bucket', rate: 200, period: 24 * HOUR, capacity: 200 },

	// Form submissions: strict spam prevention (5 per minute per IP)
	formSubmission: {
		kind: 'fixed window',
		rate: 5,
		period: MINUTE,
	},

	// Double opt-in mail per public form; over it a mail waits
	// (forms/confirmationQueue.ts). The burst covers a small sender's launch day.
	formConfirmationMail: { kind: 'token bucket', rate: 60, period: HOUR, capacity: 100 },

	// Auth mail (auth/authMailLimit.ts). Per recipient and kind of mail; the
	// refill period has to stay below the one-hour lifetime of the links.
	authMailPerRecipient: { kind: 'token bucket', rate: 2, period: HOUR, capacity: 3 },

	// Auth endpoints (auth/attemptLimit.ts). Per client and endpoint, at the rates
	// BetterAuth ships: requests for auth mail, endpoints that take a password or
	// a two-factor code, and all others.
	authMailPerIp: { kind: 'token bucket', rate: 3, period: MINUTE },
	authGuessPerIp: { kind: 'token bucket', rate: 3, period: 10 * SECOND },
	authRequestPerIp: { kind: 'token bucket', rate: 100, period: 10 * SECOND },
	// Failed passwords per account, from all clients together: ten at once, then
	// one every three minutes. The refill is what an owner under attack waits for.
	authPasswordAttempt: { kind: 'token bucket', rate: 20, period: HOUR, capacity: 10 },

	// Admin seed endpoint (`POST /seed/admin`). A one-shot bootstrap that hashes
	// nothing and touches the auth store; cap per IP so a spoofable-header-less
	// caller can't hammer it. Strict, since a healthy deployment calls it once.
	adminSeed: {
		kind: 'fixed window',
		rate: 5,
		period: MINUTE,
	},

	// The other `X-Instance-Secret` routes (`/sample-data/*`, and the dev-only
	// `/seed/demo` and `/dev/reset`), charged per IP before the secret is
	// compared (`lib/instanceSecret.ts`). Operator tooling calls these a handful
	// of times per run, so the burst leaves room for install + status + remove.
	instanceSecret: {
		kind: 'token bucket',
		rate: 10,
		period: MINUTE,
		capacity: 20,
	},

	// Failed instance-secret compares on the upload service routes
	// (`/storage/upload/*`, `requireInstanceSecretBearer`). A bucket of its own,
	// so calls to the operator routes above never spend the upload budget. Only
	// a failed compare spends a token, so the web server's legitimate upload
	// bursts never do. The bucket is read before the compare only for a resolved
	// client address, never for the shared 'unknown' key.
	uploadServiceSecret: {
		kind: 'token bucket',
		rate: 10,
		period: MINUTE,
		capacity: 20,
	},

	// Tracking requests that name no existing Send (a malformed or unknown id, a
	// click whose signature does not verify), keyed per client address. They
	// record nothing, so only junk competes for this bucket.
	emailTracking: {
		kind: 'token bucket',
		rate: 100,
		period: MINUTE,
		capacity: 150,
	},

	// Opens and clicks of one existing Send, keyed on its id. A Send's tracking
	// URLs reach only its recipient (the open id is visible in the mail, a click
	// also needs its signature), so this bucket caps what one recipient's mail can
	// generate, counted for that mail alone. It is not keyed on the client
	// address: Apple's privacy proxy and link scanners fetch for many recipients
	// from shared addresses, and on an install with no trusted proxy every caller
	// is `unknown`, so an address key would let one send's automated fetches
	// spend the budget of every other recipient's human opens. The capacity holds
	// a scanner that clicks every link of a long newsletter at once.
	emailTrackingSend: {
		kind: 'token bucket',
		rate: 30,
		period: MINUTE,
		capacity: 100,
	},

	// The tracking-domain HTTPS probe (`/t/probe/<nonce>`), per client address.
	// The deployment's own check sends a handful a day; a refusal reads as
	// inconclusive there, so a flood can delay a verification but never fail one.
	trackingProbe: {
		kind: 'token bucket',
		rate: 30,
		period: MINUTE,
		capacity: 30,
	},

	// Subscription management: unsubscribe, preferences (30 per minute per IP)
	subscriptionManagement: {
		kind: 'fixed window',
		rate: 30,
		period: MINUTE,
	},

	// Failed requests on the public capability-token routes
	// (lib/publicTokenPolicy.ts): a missing, malformed or unknown token, or any
	// request that failed before its token was verified. Keyed on one of 4,096
	// shards of the client address, and on one global key for every caller, so
	// invented tokens add no rows. A verified token is charged on its own bucket
	// and never reads these, so emptying them never blocks a real link.
	publicTokenFailure: {
		kind: 'token bucket',
		rate: 30,
		period: MINUTE,
		capacity: 60,
	},
	publicTokenFailureGlobal: {
		kind: 'token bucket',
		rate: 600,
		period: MINUTE,
		capacity: 1200,
	},

	// DOI confirmations: one-time actions (20 per minute per IP)
	doiConfirmation: {
		kind: 'fixed window',
		rate: 20,
		period: MINUTE,
	},

	// Webhook ingestion: provider bursts expected (50 per second per IP, burst to 100)
	webhookIngestion: {
		kind: 'token bucket',
		rate: 50,
		period: SECOND,
		capacity: 100,
	},

	// Test/preview email sends: a preview action emits real mail from the
	// verified sending domain, so cap it per user (refill 10/min, burst 20) so
	// the 5-recipient-per-call limit can't be looped into a reputation-burning
	// volume.
	testEmailSend: {
		kind: 'token bucket',
		rate: 10,
		period: MINUTE,
		capacity: 20,
	},

	// "Send a test notification" in Preferences → This device (push/). Each one
	// is an outbound request to a push service; a handful a minute is plenty for
	// someone checking that their phone rings.
	pushTestPerUser: {
		kind: 'fixed window',
		rate: 5,
		period: MINUTE,
	},

	// Campaign pre-send checks (`emailTemplates/presendChecksActions.run`). One
	// run probes up to 300 links and images on outside hosts and screens the
	// message through the MTA, so cap per user: the Review step runs once per
	// visit and "Check email" once per click, well inside this.
	presendChecks: {
		kind: 'token bucket',
		rate: 6,
		period: MINUTE,
		capacity: 12,
	},

	// Brand kit "Import from website": each call fetches an admin-named site
	// (and a few of its stylesheets, or one image) through the SSRF guard. Cap
	// per user so the button cannot be turned into a fetch loop.
	brandKitImport: {
		kind: 'token bucket',
		rate: 10,
		period: MINUTE,
		capacity: 15,
	},

	// Re-verifying a signed message stored before verdicts recorded a scope
	// (`mail/mailbox/signatureReverify.ts`), keyed per message. The reader asks
	// once per open; a verdict that lands ends the asking, and one that cannot
	// (no raw message, a verifier error) is retried at most this often.
	signatureReverify: {
		kind: 'fixed window',
		rate: 1,
		period: 10 * MINUTE,
	},

	// Direct-to-storage upload URL minting (media library, chat attachments).
	// The minted blob is inert until a gated mutation references it, but an
	// unbounded mint loop still fills `_storage` with orphaned bytes the
	// instance pays for. Cap per-user; roomy enough that interactive multi-file
	// uploads never hit it. A picture in a format some mail apps do not show
	// takes two: the file and its copy for emails.
	storageUpload: {
		kind: 'token bucket',
		rate: 40,
		period: MINUTE,
		capacity: 80,
	},

	// The public booking page (`/booking/*`, see booking/publicHttp.ts), keyed
	// per IP and page (a manage link per IP and token). Reads (the page and its
	// open times, a guest's manage link) are cheap. A booking sends two emails,
	// so it is held to a few per IP and page, and per HOST as well: a
	// rotating-IP flood can fill one person's calendar or mail a stranger list
	// only that fast. Past the host's burst a booking still stands and the
	// guest's mail waits for its slot (booking/inviteQueue.ts). `maxReserved` is how
	// many may wait: three hours of mail, and the most a flood can book on top
	// of the burst.
	bookingPage: {
		kind: 'token bucket',
		rate: 60,
		period: MINUTE,
		capacity: 120,
	},
	bookingCreate: {
		kind: 'token bucket',
		rate: 10,
		period: HOUR,
		capacity: 5,
	},
	bookingPerHost: {
		kind: 'token bucket',
		rate: 30,
		period: HOUR,
		capacity: 20,
		maxReserved: 90,
	},

	// "Check for mail" (mail/external/checkForMail.ts), per user. A sync cycle
	// already running absorbs a repeat, so this only stops a held-down shortcut
	// from scheduling a worker call per keystroke.
	mailCheckNow: {
		kind: 'token bucket',
		rate: 6,
		period: MINUTE,
		capacity: 3,
	},

	// CSV import domain check, per user: up to 250 domains a call, at most 20 calls a file.
	importDomainCheck: {
		kind: 'token bucket',
		rate: 40,
		period: MINUTE,
	},

	// "Add domain" zone check (domains/setupLookups.ts), per user. It takes a
	// domain nobody has added yet, so the cap keeps it from being a DNS probe.
	// Roomy for typing: one check each time the domain field is left.
	domainZoneCheck: {
		kind: 'token bucket',
		rate: 20,
		period: MINUTE,
	},
});
