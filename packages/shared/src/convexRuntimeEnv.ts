/**
 * Convex function-runtime environment variables — single source of truth + the
 * HTTP push that gets them INTO a self-hosted Convex deployment.
 *
 * Why this module exists: a self-hosted Convex backend reads function config
 * from the DEPLOYMENT's env store (populated by `convex env set`), NOT from the
 * compose `.env` that configures the container processes. So writing `.env` is
 * not enough — the runtime keys must be pushed into the backend separately.
 *
 * Two callers must agree on WHICH keys are runtime keys and HOW to push them:
 *   • the `owlat-setup` CLI (`apps/setup-cli`), which pushes via the
 *     `convex-deploy` container running `convex env set`; and
 *   • the web setup wizard (`apps/web/server/api/setup/apply.post.ts`), which
 *     runs in a read-only container with no Docker socket and so pushes over
 *     HTTP to the backend's admin API instead.
 *
 * `CONVEX_RUNTIME_ENV_KEYS` is the shared list (kept in sync with the `EnvKey`
 * union in `apps/api/convex/lib/env.ts` by `check-env-keys-sync.sh`).
 * `pushConvexRuntimeEnv` is the HTTP equivalent of `convex env set`, usable from
 * any Node context that has the deployment URL + admin key.
 *
 * Exposed via the `@owlat/shared/convexRuntimeEnv` subpath ONLY — the
 * `pushConvexRuntimeEnv` half uses `fetch`, and `selectRuntimeEnvVars` pulls in
 * `node:crypto` (via `envBackupBox`) to unseal secrets sealed at rest in the
 * `.env` backup copy — both are intended for server code; keep this module out
 * of the browser-safe `.` barrel.
 */

import { createEnvBackupBox, isEnvBackupSealedValue, type EnvBackupBox } from './envBackupBox';
import { projectCanonicalMtaRuntimeEnv } from './outboundIdentity';
import { isPluginEnvKey } from './serverSettings';

/**
 * Function-runtime env keys — the single source of truth is the `EnvKey` union
 * in `apps/api/convex/lib/env.ts`. These are read by Convex functions via
 * `lib/env.ts`, so they must be pushed into the backend (with `convex env set`
 * or the admin API) rather than left in the compose `.env` (which only
 * configures the container processes — convex, mta, web — not the Convex
 * function sandbox).
 *
 * Keep this list in sync with `apps/api/convex/lib/env.ts`. The
 * `check-env-keys-sync.sh` lint guard (run as part of the setup-cli `lint`
 * script) asserts that, failing the build if a new `EnvKey` is added here
 * without being pushed — or vice versa.
 */
const CONVEX_RUNTIME_ENV_KEYS = [
	// Auth & instance
	'BETTER_AUTH_SECRET',
	'INSTANCE_SECRET',
	// The PREVIOUS INSTANCE_SECRET — set ONLY during a secret-rotation window
	// for the Sealed Mail key lifecycle. Pushed into the deployment so the E2EE key
	// box's mixed-vault fallback (open under current, else previous) actually
	// reaches the Convex function runtime while the re-seal migration runs; a
	// self-hoster who set it only in the compose .env would otherwise find the
	// fallback silently dead and old-secret rows unopenable mid-migration.
	'INSTANCE_SECRET_PREVIOUS',
	'OWLAT_VERSION',
	'OWLAT_DEV_MODE',
	// Email-verification opt-in. Read at Convex function runtime by
	// auth/auth.ts to enable BetterAuth `requireEmailVerification` / `sendOnSignUp`
	// and the org plugin's `requireEmailVerificationOnInvitation`. Must reach the
	// deployment or the opt-in is un-enableable through the supported flows.
	'REQUIRE_EMAIL_VERIFICATION',
	// Site URLs
	'SITE_URL',
	'ADMIN_SITE_URL',
	// NOT 'CONVEX_SITE_URL': it is a Convex BUILT-IN — the backend derives it
	// from CONVEX_SITE_ORIGIN (set on the convex container from .env) and
	// `convex env set` rejects overriding it (EnvVarNameForbidden).
	'CONTROL_PLANE_URL',
	'ALLOWED_ORIGINS',
	// Email defaults
	'EMAIL_PROVIDER',
	'DEFAULT_FROM_DOMAIN',
	'DEFAULT_FROM_EMAIL',
	'DEFAULT_FROM_NAME',
	// MTA
	'MTA_API_KEY',
	'MTA_API_URL',
	'MTA_INTERNAL_URL',
	// The MTA's public EHLO/MX hostname — pushed so the backend can surface it
	// as the inbound MX target in the admin "Receiving" DNS panel.
	'EHLO_HOSTNAME',
	'MTA_SPF_INCLUDE',
	'MTA_DMARC_RUA',
	// The address Owlat reads DMARC reports at (default dmarc-reports@ on the
	// return-path domain; `off` disables it). The MTA routes it, the backend
	// writes it into the `_dmarc` record, so both must hold the same value.
	'MTA_DMARC_REPORT_ADDRESS',
	'MTA_TLSRPT_RUA',
	// Outbound TLS floor (opportunistic | require | require-verified) — pushed so
	// the backend can surface the current mode in the transport editor and avoid a
	// silent TLS-policy downgrade when an admin re-applies the transport.
	'OUTBOUND_TLS_MODE',
	'MTA_WEBHOOK_SECRET',
	'MTA_IP_POOLS',
	'MTA_RETURN_PATH_DOMAIN',
	// The MTA's VERP signing key. Pushed because the Convex relay adapter stamps
	// the SAME signed envelope sender on relay sends — without it in the
	// deployment the relay arm produces no bounce data of its own.
	'MTA_BOUNCE_VERP_KEY',
	// SPF terms authorising the relay on the return-path host. Read by the
	// routing seam before it lets a relay send carry our VERP envelope sender,
	// so it must be present in the deployment, not just in the MTA's env.
	'MTA_RETURN_PATH_RELAY_SPF',
	// The active transport's effective DKIM d= domain, when it isn't the per-message
	// From-domain. Read by the outbound DMARC-alignment guard at Convex function
	// runtime (delivery status + campaign From-picker), so it must be pushed.
	'OUTBOUND_DKIM_DOMAIN',
	'SPF_QUALIFIER',
	'MAILBOX_HOURLY_RECIPIENT_LIMIT',
	'MAILBOX_DAILY_RECIPIENT_LIMIT',
	// BIMI. The DOMAIN WIZARD generates the `_bimi` record at Convex
	// function runtime, so these must reach the deployment and not merely the
	// MTA's env — a self-hoster who set them would otherwise find the wizard
	// still reporting that no logo is known, with no error to explain it.
	'MTA_BIMI_LOGO_URL',
	'MTA_BIMI_VMC_URL',
	'MTA_BIMI_SELECTOR',
	// Mail sync worker
	'MAIL_SYNC_API_URL',
	'MAIL_SYNC_API_KEY',
	// Provider: Resend
	'RESEND_API_KEY',
	'RESEND_WEBHOOK_SECRET',
	// Provider: Emailit
	'EMAILIT_API_KEY',
	'EMAILIT_WEBHOOK_SECRET',
	// Provider: AWS SES
	'AWS_SES_ACCESS_KEY_ID',
	'AWS_SES_REGION',
	'AWS_SES_SECRET_ACCESS_KEY',
	'SES_CONFIGURATION_SET',
	'SES_SNS_TOPIC_ARN',
	// Provider: Mailchimp Transactional (Mandrill). The send adapter reads the
	// API key (and the optional subaccount/IP-pool defaults) at Convex function
	// runtime, and the webhook route verifies X-Mandrill-Signature with the
	// webhook key — none of them can stay behind in the compose .env.
	'MANDRILL_API_KEY',
	'MANDRILL_IP_POOL',
	'MANDRILL_SUBACCOUNT',
	'MANDRILL_WEBHOOK_KEY',
	// Provider: generic SMTP relay (Mailgun/Postmark/SendGrid/Brevo/custom).
	// The instance-level outbound transport when EMAIL_PROVIDER=smtp — the
	// in-house SMTP relay adapter reads these at Convex function runtime, so they
	// must be pushed into the deployment (not just left in the compose .env) or a
	// relay configured via setup could never send.
	'SMTP_RELAY_HOST',
	'SMTP_RELAY_PORT',
	'SMTP_RELAY_SECURE',
	'SMTP_RELAY_USERNAME',
	'SMTP_RELAY_PASSWORD',
	// Extra NAMED send-transport instances beyond the one each transport kind
	// gets for free: comma-separated `<kind>#<instanceKey>` entries (`smtp#backup`)
	// whose config lives under `<BASE>__<INSTANCEKEY>` variables. The transport
	// resolver (lib/sendProviders/transports.ts) parses this at Convex function
	// runtime via getOptional(), so an unpushed value would leave every extra
	// instance undeclared — silently invisible to dispatch, which then fails
	// closed on it. Unset ⇒ one transport per kind (the shipped
	// single-transport deployment).
	'SEND_TRANSPORT_INSTANCES',
	// LLM
	'LLM_PROVIDER',
	'LLM_API_KEY',
	'LLM_BASE_URL',
	'LLM_MODEL',
	'LLM_MODEL_FAST',
	'LLM_MODEL_CAPABLE',
	'LLM_EMBEDDING_MODEL',
	// Local-by-default embedding plane (an OpenAI-compatible sidecar, e.g. Ollama).
	// Read at Convex function runtime by resolveEmbeddingModel via getOptional(), so
	// they must be pushed into the deployment — a self-hoster who sets
	// LOCAL_EMBEDDING_BASE_URL in .env would otherwise find it silently never applied
	// and the local embedder falls back to the adapter default (http://localhost:11434/v1,
	// unreachable from the Convex container), i.e. the local-by-default plane silently
	// doesn't work.
	'LOCAL_EMBEDDING_BASE_URL',
	'LOCAL_EMBEDDING_MODEL',
	'LLM_COMPLEXITY_ROUTING',
	'OPENAI_API_KEY',
	'OPENROUTER_API_KEY',
	// DECISION plane (the third AI plane). Read at Convex function runtime by
	// lib/decisionProvider.ts via getOptional(), so a self-hoster who configures
	// the plane through .env alone would otherwise find it silently never applied:
	// the resolver would see no key, degrade to the language-backed adapter, and
	// the deployment would keep paying language-plane prices for every decision
	// with nothing on screen to explain why. Every one of these is optional —
	// unset means the plane resolves exactly as it did before it existed.
	'TYPESAFE_API_KEY',
	'DECISION_PROVIDER',
	'DECISION_MODEL',
	'DECISION_BASE_URL',
	// Per-org dollar-spend budget for LLM calls (analytics/spendBudget.ts).
	// Pushed into the deployment so resolveBudgetConfig() reads real ceilings
	// at function runtime; without these the gate reads the '0' default and the
	// budget is never enforced (fail-OPEN on spend).
	'AI_SPEND_DAILY_BUDGET_USD',
	'AI_SPEND_MONTHLY_BUDGET_USD',
	'AI_SPEND_WARN_FRACTION',
	'AI_SPEND_ADVISORY_RESERVE_FRACTION',
	// Analytics & links
	'POSTHOG_API_KEY',
	'POSTHOG_HOST',
	'UNSUBSCRIBE_SECRET',
	// Security
	'GOOGLE_SAFE_BROWSING_API_KEY',
	// Rate-limit client-IP trust mode. Without this, the Convex runtime never
	// receives RATE_LIMIT_TRUSTED_PROXY, getClientIp() returns 'unknown' for
	// every caller, and the public rate-limit buckets collapse to coarse shared
	// keys — so an operator who sets it in .env would still get no per-IP keying.
	'RATE_LIMIT_TRUSTED_PROXY',
	// Shared secret the reverse proxy must present in `X-Owlat-Proxy-Secret` for
	// the `cloudflare`/`xrealip` trust modes to believe their forwarded-IP
	// header. Read at Convex function runtime by lib/clientIp.ts (public and
	// sign-in limiters), so it must be pushed into the deployment — otherwise
	// those modes never trust the header and no client can be told apart.
	'RATE_LIMIT_PROXY_SECRET',
	// Reverse-proxy IPs / CIDRs that front this deployment, used by the
	// sign-in limiter's right-anchored X-Forwarded-For walk. Read at Convex
	// function runtime by auth/auth.ts, so it must be pushed into the deployment —
	// otherwise a multi-hop XFF chain degrades to single-value-only trust.
	'RATE_LIMIT_TRUSTED_PROXIES',
	// Inbound channel webhooks
	'TWILIO_AUTH_TOKEN',
	'META_APP_SECRET',
	'META_VERIFY_TOKEN',
	'GENERIC_WEBHOOK_SECRET',
	// Code-work / GitHub PR merge webhook
	'GITHUB_WEBHOOK_SECRET',
	// Calendar / availability grounding for scheduling replies (mail/availability.ts).
	// Read at Convex function runtime by fetchOpenSlots via getOptional(), so they
	// must be pushed into the deployment — without them a self-hoster who sets them
	// in .env would find them silently never applied and availability grounding stays
	// off. Optional read-only ICS/CalDAV URL for the owner's own calendar + the IANA
	// timezone used to label open slots. Unset ⇒ exactly today's sender-phrase-only
	// scheduling replies.
	'CALENDAR_FREEBUSY_ICS_URL',
	// Google OAuth client for connecting an external Gmail mailbox with Google
	// sign-in. Read at Convex function runtime (`mail/external/googleOAuth*`), so
	// it must reach the deployment env store — left in the compose `.env` alone,
	// the Gmail card would silently keep offering only the app-password path.
	'GOOGLE_OAUTH_CLIENT_ID',
	'GOOGLE_OAUTH_CLIENT_SECRET',
	// The Microsoft app registration for connecting an Outlook.com / Microsoft 365
	// mailbox with Microsoft sign-in, read at function runtime
	// (`mail/external/microsoftOAuth*`) like the Google pair above.
	'MICROSOFT_OAUTH_CLIENT_ID',
	'MICROSOFT_OAUTH_CLIENT_SECRET',
	'MICROSOFT_OAUTH_TENANT',
	'CALENDAR_TIMEZONE',
	// Web Push VAPID key pair + contact subject, read by the push sender
	// (apps/api/convex/push/) via getOptional(). Left in the compose `.env`
	// alone, the deployment would never see the keys and the Preferences card
	// would stay hidden.
	'VAPID_PUBLIC_KEY',
	'VAPID_PRIVATE_KEY',
	'VAPID_SUBJECT',
	// Microsoft SNDS "Automated Data Access" feed URLs, read at Convex function
	// runtime by the SNDS poller via getOptional(). Without the push a self-hoster
	// who sets it in .env would find getOptional('SNDS_DATA_FEED_URLS') always
	// undefined and the poller silently dead in production. Unset ⇒ the poller
	// returns immediately: SNDS enrollment is additive-only.
	'SNDS_DATA_FEED_URLS',
] as const;

const RUNTIME_KEYS: ReadonlySet<string> = new Set(CONVEX_RUNTIME_ENV_KEYS);

/** Whether Convex functions read this variable: a listed one, or a plugin's own. */
export function isConvexRuntimeEnvKey(key: string): boolean {
	return RUNTIME_KEYS.has(key) || isPluginEnvKey(key);
}

/**
 * From a `.env` map, pick the function-runtime vars that have a value. Compose-
 * only vars (ports, image versions, `NUXT_PUBLIC_*`, `REDIS_*`) are excluded —
 * they never belong in the Convex deployment.
 *
 * This is also the deploy-time RESEED step for secrets sealed at rest in the
 * `.env` backup copy (see `envBackupBox.ts`): a value carrying the
 * `envsealed:v1:` prefix is unsealed with the map's own INSTANCE_SECRET before
 * being pushed, so the live deployment env store always receives the WORKING
 * plaintext credential. Plain values pass through untouched — a legacy
 * plaintext `.env` keeps deploying exactly as before.
 *
 * FAIL CLOSED: a sealed token that cannot be opened (tampered, or the
 * INSTANCE_SECRET it was sealed under is gone) throws a clear error naming the
 * key — ciphertext must never be pushed as a live credential, where it would
 * silently break the path that reads it (e.g. SMTP relay auth).
 */
export function selectRuntimeEnvVars(env: Record<string, string>): Array<[string, string]> {
	const projectedEnv = projectCanonicalMtaRuntimeEnv(env);
	const out: Array<[string, string]> = [];
	let box: EnvBackupBox | null = null;
	for (const key of [...CONVEX_RUNTIME_ENV_KEYS, ...Object.keys(env).filter(isPluginEnvKey)]) {
		const value = projectedEnv[key];
		if (value === undefined || value === '') continue;
		if (!isEnvBackupSealedValue(value)) {
			out.push([key, value]);
			continue;
		}
		const instanceSecret = projectedEnv['INSTANCE_SECRET'];
		if (!instanceSecret) {
			throw new Error(
				`Refusing to push ${key}: its .env value is sealed (envsealed:v1:…) but INSTANCE_SECRET is missing from the same .env, so it cannot be unsealed. Restore INSTANCE_SECRET or re-enter the credential.`
			);
		}
		box ??= createEnvBackupBox(instanceSecret);
		let plaintext: string;
		try {
			plaintext = box.open(value);
		} catch (e) {
			throw new Error(
				`Refusing to push ${key}: its sealed .env value could not be opened (${(e as Error).message}). The token is tampered/corrupt or was sealed under a different INSTANCE_SECRET — re-enter the credential rather than deploying ciphertext as the live value.`,
				{ cause: e }
			);
		}
		out.push([key, plaintext]);
	}
	return out;
}

/**
 * Derive the Convex backend's admin/cloud-port URL (where the admin API lives)
 * from the site-proxy URL the web tier already uses to reach the HTTP routes.
 *
 * Self-hosted Convex serves the sync/admin API on one port (3210) and the HTTP
 * routes (`/seed/admin`, …) on the site-proxy port (3211). The setup endpoint
 * holds the site-proxy URL (`CONVEX_SITE_URL`, e.g. `http://convex:3211`); the
 * admin API is the same host on the cloud port, so we swap a trailing `:3211`
 * for `:3210`. If the URL doesn't carry the site-proxy port we return it as-is.
 */
export function deriveConvexAdminUrl(siteUrl: string): string {
	const trimmed = siteUrl.replace(/\/+$/, '');
	return trimmed.replace(/:3211(?=$|\/)/, ':3210');
}

/**
 * Push function-runtime env vars into a self-hosted Convex deployment over HTTP
 * — the equivalent of `convex env set`, for callers that can't shell out to the
 * Convex CLI (e.g. the read-only web container running the setup wizard).
 *
 * Hits the deployment's admin API `POST /api/update_environment_variables`
 * (authenticated with `Authorization: Convex <adminKey>`), the same endpoint the
 * Convex CLI uses under the hood. Values are sent in the request body, never
 * interpolated into a shell, so secrets need no escaping. A single request sets
 * every var; an empty value removes it. No-ops when `vars` is empty.
 *
 * Throws on a non-2xx response or a network failure so the caller can surface a
 * clear error and keep the instance retryable.
 */
export async function pushConvexRuntimeEnv(
	adminUrl: string,
	adminKey: string,
	vars: Array<[string, string]>,
	fetchImpl: typeof fetch = fetch
): Promise<void> {
	if (vars.length === 0) return;
	const base = adminUrl.replace(/\/+$/, '');
	// Convex stores an empty string as a set variable; a change without a value removes it.
	const changes = vars.map(([name, value]) => (value === '' ? { name } : { name, value }));
	let res: Response;
	try {
		res = await fetchImpl(`${base}/api/update_environment_variables`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Convex ${adminKey}`,
			},
			body: JSON.stringify({ changes }),
		});
	} catch (e) {
		throw new Error(
			`Could not reach the Convex admin API at ${base} to set runtime env vars: ${(e as Error).message}`,
			{ cause: e }
		);
	}
	if (!res.ok) {
		const detail = await res.text().catch(() => '');
		throw new Error(
			`Convex admin API rejected the runtime env update (status ${res.status})${detail ? `: ${detail}` : ''}.`
		);
	}
}
