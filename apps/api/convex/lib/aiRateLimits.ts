import { HOUR, MINUTE, type RateLimitConfig } from '@convex-dev/rate-limiter';

/**
 * The buckets that bound AI work: model calls, the ingestion that feeds them and
 * the provider settings probes. `lib/rateLimiter.ts` registers them with the
 * rest; call them through `rateLimiter`, never from here.
 */
export const AI_RATE_LIMITS = {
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
} satisfies Record<string, RateLimitConfig>;
