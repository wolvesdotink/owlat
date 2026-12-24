import { RateLimiter, SECOND, MINUTE, HOUR } from '@convex-dev/rate-limiter';
import { components } from '../_generated/api';

/**
 * Persistent rate limiter using Convex database storage
 * This properly persists rate limit state across function invocations
 */
export const rateLimiter = new RateLimiter(components.rateLimiter, {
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

	// Form submissions: strict spam prevention (5 per minute per IP)
	formSubmission: {
		kind: 'fixed window',
		rate: 5,
		period: MINUTE,
	},

	// Double opt-in mail per public form; over it a mail waits
	// (forms/confirmationQueue.ts). The burst covers a small sender's launch day.
	formConfirmationMail: { kind: 'token bucket', rate: 60, period: HOUR, capacity: 100 },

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

	// Inbound AI-agent pipeline starts. Each run spends multiple LLM calls
	// (guard + classify + capable-tier draft + extract), and inbound email
	// volume is attacker-controlled, so cap how many pipeline runs an individual
	// sender — and the whole instance — can trigger per window. Over the cap,
	// the message is still stored; only the expensive AI processing is skipped.
	agentPipelinePerSender: {
		kind: 'token bucket',
		rate: 10,
		period: MINUTE,
		capacity: 20,
	},
	agentPipelineGlobal: {
		kind: 'token bucket',
		rate: 60,
		period: MINUTE,
		capacity: 120,
	},

	// Inbound ATTACHMENT ingestion into the semantic file library. Units are
	// FILES, not messages: the per-message 10-part cap bounds one message, not a
	// sender sending a hundred of them at a route any sender can reach.
	//
	// The cost is not one model call. Per captured attachment it is one
	// summarize completion (files/processing.ts) plus one embedding, and
	// when the extracted text is real rather than a `[Word document: …]`
	// placeholder, one further extract completion plus ONE EMBEDDING PER
	// EXTRACTED KNOWLEDGE ENTRY — a fan-out with no cap of its own
	// (knowledge/extraction.ts).
	//
	// Tripping either bucket skips indexing only: the message, its metadata and
	// the sealed raw `.eml` are all still stored, and the attachment stays
	// downloadable. The global bucket is charged as well as the per-sender one
	// because a spoofed From: mints a fresh per-sender bucket for free.
	attachmentIngestPerSender: {
		kind: 'token bucket',
		rate: 20,
		period: HOUR,
		capacity: 40,
	},
	attachmentIngestGlobal: {
		kind: 'token bucket',
		rate: 200,
		period: HOUR,
		capacity: 400,
	},

	// User-triggered Postbox AI (suggested replies, Ask, rewrites). Each
	// click spends a capable-tier LLM call, so cap per-user to stop a tight loop
	// from draining the LLM budget while leaving normal interactive use roomy.
	postboxAiPerUser: {
		kind: 'token bucket',
		rate: 20,
		period: MINUTE,
		capacity: 30,
	},

	// Background Postbox AI (category refinement, clarification, draft on
	// arrival, commitment extraction, the Reply Queue starter draft), keyed per
	// mailbox owner: scheduled work has no session, so keying it like
	// `postboxAiPerUser` would put the whole instance on one 'anon' key. Sized for
	// one person's arrival burst: one message spends at most three gated calls
	// (refinement, clarification, draft), so the capacity covers a ~40-message
	// IMAP catch-up and the rate ~20 such messages a minute after it. Spend is
	// bounded by the AI spend ceilings, not by this bucket; it only keeps one
	// owner's volume from starving another's.
	postboxAiBackground: {
		kind: 'token bucket',
		rate: 60,
		period: MINUTE,
		capacity: 120,
	},

	// Read on arrival: every arrival read that will call a model,
	// keyed by the mailbox owner. It bounds what outside senders can make one
	// owner spend per hour: over it, display-only mail is counted instead of
	// read, and eager work waits for the bucket (never dropped).
	arrivalReadPerOwner: {
		kind: 'token bucket',
		rate: 120,
		period: HOUR,
		capacity: 60,
	},

	// "Send a test notification" in Preferences → This device (push/). Each one
	// is an outbound request to a push service; a handful a minute is plenty for
	// someone checking that their phone rings.
	pushTestPerUser: {
		kind: 'fixed window',
		rate: 5,
		period: MINUTE,
	},

	// User-triggered AI assistant / @assistant-in-chat turns. Each turn spends a
	// capable-tier streaming LLM call plus tool round-trips, so cap per-user to
	// stop a tight send loop from draining the LLM budget while leaving normal
	// interactive use roomy.
	assistantChatPerUser: {
		kind: 'token bucket',
		rate: 20,
		period: MINUTE,
		capacity: 30,
	},

	// User-triggered batch translation (`emailTemplates/translate.translateBatch`). Each call
	// spends a fast-tier LLM call over a batch of items, so cap per-user to stop a
	// tight loop from draining the LLM budget while leaving normal editor use
	// roomy.
	translateBatchPerUser: {
		kind: 'token bucket',
		rate: 20,
		period: MINUTE,
		capacity: 30,
	},

	// User-triggered cross-source Quick Query (`assistant/quickQuery.ask`). Each ask spends
	// an embedding call plus a capable-tier synthesis call, so cap per-user to
	// stop a tight loop from draining the LLM budget while leaving normal
	// interactive use roomy.
	quickQueryPerUser: {
		kind: 'token bucket',
		rate: 20,
		period: MINUTE,
		capacity: 30,
	},

	// Answer mode's coverage check (`mail.interpret.coverage.check`). The
	// composer calls it, debounced, while the user types, so it gets its own
	// bucket rather than eating the one suggested replies and Ask share. One
	// cheap-tier call each.
	answerCoveragePerUser: {
		kind: 'token bucket',
		rate: 30,
		period: MINUTE,
		capacity: 40,
	},

	// Ask your mailbox (`mail.ai.askMailbox.askMailbox`). Each ask runs a mail
	// search and a capable-tier answer, so it gets its own bucket rather than
	// eating the one Ask about this thread and suggested replies share.
	askMailboxPerUser: {
		kind: 'token bucket',
		rate: 20,
		period: MINUTE,
		capacity: 30,
	},

	// Drafting an email with AI (`emailGeneration/generate.generate`). Each run
	// is one capable-tier call that writes a whole email, so the bucket is
	// smaller than the chat-style ones: room to retry a prompt a few times,
	// not to loop.
	emailGenerationPerUser: {
		kind: 'token bucket',
		rate: 30,
		period: HOUR,
		capacity: 10,
	},

	// The thread brief's first-open interpretation (`mail.interpret.lazy.ensure`).
	// The reader calls it once per older thread it opens; each call schedules
	// a few cheap-tier runs, so a loop over every thread is capped here.
	briefEnsurePerUser: {
		kind: 'token bucket',
		rate: 60,
		period: MINUTE,
		capacity: 60,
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

	// Admin "Test connection" probes on the AI-providers settings page. Each hit
	// decrypts the stored key and (for local providers) makes an outbound
	// reachability request, so cap per-user to stop a tight loop from turning the
	// button into an SSRF/credential-probe amplifier.
	aiProviderConfigTest: {
		kind: 'token bucket',
		rate: 10,
		period: MINUTE,
		capacity: 15,
	},

	// Admin "Load available models" fetches on the AI-providers settings page.
	// Each hit decrypts the stored key (hosted) and makes an outbound `/models`
	// request, so cap per-user like the Test-connection probe above to stop a
	// tight loop from turning the button into a credential-probe amplifier.
	aiProviderConfigListModels: {
		kind: 'token bucket',
		rate: 10,
		period: MINUTE,
		capacity: 15,
	},

	// Decision-plane calls (the typed-decision provider). Instance-global, not
	// per-sender: the plane is one upstream account with one shared quota, and a
	// decision is spent on inbound mail (attacker-controlled volume) as well as
	// on user-triggered surfaces. Sized off agentPipelineGlobal's 60 runs/min —
	// a migrated pipeline run spends about two decision calls, so twice that,
	// with room for the interactive callers on top. Over the cap the call is
	// refused outright rather than queued: a decision that arrives a minute late
	// is worth nothing to the step waiting on it.
	decisionPlaneGlobal: {
		kind: 'token bucket',
		rate: 120,
		period: MINUTE,
		capacity: 240,
	},

	// Decision-plane provider ATTEMPTS (lib/decision/ports.ts), keyed by provider
	// kind. The bucket above is charged once per logical call at the gate; this
	// one once per round trip, so retries and the fallback hop each charge. A
	// logical call makes at most three attempts plus the hop, so three times the
	// per-call rate keeps a healthy plane clear of it; a retry storm is what it
	// stops.
	decisionPlaneAttempt: {
		kind: 'token bucket',
		rate: 360,
		period: MINUTE,
		capacity: 720,
	},

	// The decision plane's FAILURE budget — the circuit breaker in
	// decision/breaker.ts, not a limit anyone calls directly. Each failure on
	// the decision plane charges one token; while the budget is gone the breaker
	// reads `open` and the fallback hop onto the language model is refused. That
	// hop costs 24 to 50 times a decision call, so the sustained rate here IS
	// the cap on how much an upstream outage can cost us: 2 hops a minute, after
	// an initial burst of 20 while a real incident is still being recognized.
	// The refill doubles as the recovery curve — see decision/breaker.ts.
	decisionPlaneFailure: {
		kind: 'token bucket',
		rate: 2,
		period: MINUTE,
		capacity: 20,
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
	// uploads never hit it.
	storageUpload: {
		kind: 'token bucket',
		rate: 20,
		period: MINUTE,
		capacity: 40,
	},

	// The public booking page (`/booking/*`, see booking/publicHttp.ts), keyed
	// per IP and page (a manage link per IP and token). Reads (the page and its
	// open times, a guest's manage link) are cheap. A booking sends two emails,
	// so it is held to a few per IP and page, and per HOST as well: a
	// rotating-IP flood can fill one person's calendar or mail a stranger list
	// only that fast.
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
});
