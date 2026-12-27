# Security

This document is the working threat model for Owlat. It exists so a
new contributor (or auditor) can answer two questions quickly:

1. **Where are the trust boundaries** and what does each side assume
   about its inputs?
2. **Where are the choke points** that enforce those assumptions —
   and how do I prove a new piece of code respects them?

If you change one of those choke points, please update this doc in the
same PR.

---

## Trust boundaries

```
┌────────────────────┐    ┌──────────────────────┐    ┌──────────────────┐
│  Browser (SPA)     │ ←→ │  Nuxt Worker (apps/  │ ←→ │  Convex backend  │
│  (apps/web)        │    │  web SSR / API)      │    │  (apps/api)      │
└────────────────────┘    └──────────────────────┘    └──────────────────┘
                                                              ↑↓
                                       ┌──────────────────────┴───────────────────┐
                                       │  MTA  ·  IMAP  ·  External webhooks      │
                                       │  (apps/mta, apps/imap, Resend/Twilio/    │
                                       │   Meta/Stripe — over public HTTPS)       │
                                       └──────────────────────────────────────────┘
```

| Boundary                       | What's trusted on the inside                                            | What must be verified at the boundary                                                                                                         |
| ------------------------------ | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser → Nuxt API             | The session cookie (BetterAuth, SameSite=Lax, HttpOnly).                | Nothing on the request body — treat all input as untrusted. Open-redirect-safe handling of `redirect` / `redirectTo`.                         |
| Nuxt API → Convex              | Convex JWT identity (`ctx.auth.getUserIdentity`).                       | All `query` / `mutation` calls must derive userId & role from the session (`getMutationContext`, `getUserIdFromSession`).                     |
| Convex action → MTA            | `MTA_API_KEY` shared secret (Bearer header).                            | MTA validates the bearer; outbound `/scan/attachment` results are fail-open on outage but fail-closed on positive verdict.                    |
| MTA / IMAP / external → Convex | Per-channel HMAC or shared secret in a webhook header.                  | Constant-time compared against the stored secret. **Fail-closed (503) if the secret env var is unset.**                                       |
| Email recipient ← MTA          | Outbound mail body has been sanitized + scanned.                        | RFC 5322 headers built via `escapeHeader` (CRLF-stripped); attachments scanned via ClamAV; signature/forwarded HTML sanitized.                |
| Convex action → external HTTP  | Domain is hard-coded or shape-validated (e.g. Mailchimp DC).            | Never paste user input into a URL host without an allowlist regex.                                                                            |
| Bundled plugin → host services | Statically composed manifest id and host-owned service implementations. | Derive tenant/actor server-side; recheck flag + declaration + exact grant; bound inputs; never expose Convex context or provider credentials. |

---

## Choke points

These are the load-bearing files. **If you change one, the security
posture changes** — keep them in sync with their callers and update
their tests.

| Concern                        | File                                                                                                                                                                                | Function / export                                                                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Session + role lookup          | `apps/api/convex/lib/sessionOrganization.ts`                                                                                                                                        | `getMutationContext`, `getUserIdFromSession`, `getBetterAuthSessionWithRole`                                                 |
| Permission map                 | `apps/api/convex/lib/sessionOrganization.ts`                                                                                                                                        | `PERMISSION_MAP`, `hasPermission`, `requireAdminContext`                                                                     |
| Open-redirect filter           | `apps/web/app/utils/safeRedirect.ts`                                                                                                                                                | `safeRedirect(value, fallback)`                                                                                              |
| Raw-HTML sanitizer (emails)    | `packages/email-renderer/src/sanitize.ts`, `rawHtmlPolicy.ts` (its allowlist), `personalHtml.ts`                                                                                    | `sanitizeRawHtml`, `sanitizePersonalHtml`, `sanitizeUrl`, `sanitizeCss`                                                      |
| Received-mail sanitizer        | `packages/shared/src/postboxSanitize.ts`                                                                                                                                            | `POSTBOX_SANITIZE_CONFIG`                                                                                                    |
| Webhook signature verification | `apps/api/convex/webhooks/security.ts` (shared primitives), `apps/api/convex/webhooks/adapters/` (resend, twilio, meta, mta, mandrill, generic), `apps/api/convex/mail/authHttp.ts` | `constantTimeEqual`, `hmacSha256Hex` / `hmacSha256Base64`, `verifySvixHeaders`, `verifyTwilioRequest`, `verifyMetaSignature` |
| RFC 5322 header construction   | `apps/api/convex/mail/outbound.ts`                                                                                                                                                  | `escapeHeader`, `encodeHeaderValue`, `safeAttachmentFilename`                                                                |
| Outbound attachment scan       | `apps/api/convex/mail/outbound.ts`, `emailWorker.ts`                                                                                                                                | `scanAttachment`, the `/scan/attachment` MTA call                                                                            |
| Outbound MX connect target     | `apps/mta/src/smtp/mxAddresses.ts`                                                                                                                                                  | `resolveMxHostAddresses` (A/AAAA resolved by the MTA, non-public addresses refused via `isDisallowedIpAddress`)              |
| Agent prompt-injection filter  | `apps/api/convex/agent/steps/security_scan/index.ts`                                                                                                                                | `detectInjection`, `detectSmuggling`                                                                                         |
| Agent classification allowlist | `apps/api/convex/agent/steps/draft/index.ts`                                                                                                                                        | `safeEnum`, `ALLOWED_*`                                                                                                      |
| File-upload validation         | `packages/email-scanner/src/files/`                                                                                                                                                 | `validateFile`, `isExtensionAllowed`, `isMimeTypeAllowed`                                                                    |
| CSP / HSTS / cookie headers    | `apps/web/nuxt.config.ts`                                                                                                                                                           | `security.headers`, `security.csrf`                                                                                          |
| Plugin authority + scope       | `apps/api/convex/plugins/authorization.ts`                                                                                                                                          | `requireAuthenticatedBundledPlugin`                                                                                          |
| Plugin LLM spend boundary      | `apps/api/convex/plugins/llm.ts`, `llmAccounting.ts`                                                                                                                                | bounded request, exact model + endpoint admission, atomic reservation and conservative settlement                            |
| Plugin audit metadata          | `apps/api/convex/plugins/audit.ts`                                                                                                                                                  | `recordHostedPluginAudit` allowlist; no content, keys, cursors, secrets, or errors                                           |
| Process-log de-identification  | `packages/shared/src/logRedaction.ts`                                                                                                                                               | `redactEmailAddress`, `redactSubject`, `LOG_REDACT_PATHS` + `logRedactCensor`                                                |

---

## Required environment variables (fail-closed)

The following secrets gate security-critical paths. If any are missing,
the corresponding endpoint **must** return 503 — never fall back to
accepting unsigned/unverified traffic.

| Env var                                                                         | Used by                                                                           | Failure mode if unset                                                                          |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`                                                            | `apps/api/convex/auth.ts`                                                         | Session signing fails.                                                                         |
| `INSTANCE_SECRET`                                                               | Mailbox auth, unsubscribe tokens, sealed IMAP and CardDAV passwords.              | Various.                                                                                       |
| `MTA_API_KEY`                                                                   | Outbound mail dispatch, attachment scan.                                          | No outbound mail. A placeholder or a value under 32 bytes stops the MTA booting in production. |
| `MTA_WEBHOOK_SECRET`                                                            | `webhooks/adapters/mta.ts` (`POST /webhooks/mta`)                                 | 503. A placeholder or a value under 32 bytes stops the MTA booting in production.              |
| `MTA_SECRET`                                                                    | MTA: seals DKIM private keys and relay credentials at rest.                       | MTA refuses to boot.                                                                           |
| `BOUNCE_VERP_KEY`                                                               | MTA: signs and verifies VERP bounce addresses.                                    | MTA refuses to boot.                                                                           |
| `REDIS_PASSWORD`                                                                | Redis `requirepass`, and the MTA's `REDIS_URL`.                                   | `docker compose up` aborts.                                                                    |
| `MAIL_SYNC_API_KEY`                                                             | `apps/mail-sync` `/send` and `/test` bearer token.                                | mail-sync refuses to boot.                                                                     |
| `RESEND_WEBHOOK_SECRET`                                                         | `webhooks/adapters/resend.ts` (`POST /webhooks/resend`)                           | 503.                                                                                           |
| `MANDRILL_WEBHOOK_KEY`                                                          | `webhooks/adapters/mandrill.ts` (`POST /webhooks/mandrill`)                       | 503.                                                                                           |
| `EMAILIT_WEBHOOK_SECRET`                                                        | `webhooks/adapters/emailit.ts` (`POST /webhooks/emailit`)                         | 503.                                                                                           |
| `TWILIO_AUTH_TOKEN`                                                             | `webhooks/adapters/twilio.ts` (SMS webhook verification)                          | 503.                                                                                           |
| `META_APP_SECRET`                                                               | `webhooks/channelsHttp.ts` `handleWhatsAppWebhook` POST                           | 503.                                                                                           |
| `META_VERIFY_TOKEN`                                                             | `webhooks/channelsHttp.ts` `handleWhatsAppWebhook` GET                            | 503.                                                                                           |
| `GENERIC_WEBHOOK_SECRET`                                                        | `webhooks/channelsHttp.ts` `handleGenericWebhook`                                 | 503.                                                                                           |
| `UNSUBSCRIBE_SECRET`                                                            | Unsubscribe-link HMAC.                                                            | Link generation/verify fails.                                                                  |
| `GOOGLE_SAFE_BROWSING_API_KEY` (optional)                                       | URL-reputation scanner.                                                           | Reputation skipped.                                                                            |
| `MICROSOFT_OAUTH_CLIENT_SECRET` (optional)                                      | Microsoft sign-in token exchange and refresh.                                     | No Microsoft sign-in offered.                                                                  |
| `SNDS_DATA_FEED_URLS` (optional)                                                | Microsoft SNDS polling; each URL is a bearer credential.                          | SNDS data not polled.                                                                          |
| `GOOGLE_POSTMASTER_CLIENT_SECRET`, `GOOGLE_POSTMASTER_REFRESH_TOKEN` (optional) | MTA: Google Postmaster Tools reputation polling (OAuth client and refresh token). | Not polled. Set without `GOOGLE_POSTMASTER_CLIENT_ID`, the MTA refuses to boot.                |
| `ABUSIX_DNSBL_API_KEY` (optional)                                               | MTA: Abusix blocklist lookups; the key is part of every query name.               | Abusix not queried.                                                                            |
| `BOUNCE_TLS_KEY` / `BOUNCE_TLS_KEY_FILE`                                        | MTA: private key of the inbound port-25 STARTTLS certificate.                     | The self-signed default is used.                                                               |
| `SUBMISSION_TLS_KEY`                                                            | MTA: private key of the submission (587/465) certificate.                         | The MTA refuses to boot with submission enabled.                                               |
| `HETZNER_API_TOKEN` (optional)                                                  | VPS template acme sidecar: DNS-01 challenge for the mail certificate. A Hetzner DNS token for that one zone, never the control plane's provisioning token. | No certificate issued; IMAP and SMTP keep the self-signed one.                                 |

The send-provider feedback routes (`/webhooks/mta`, `/webhooks/resend`,
`/webhooks/ses`, `/webhooks/mandrill`, `/webhooks/emailit`) share one HTTP entry point —
`webhooks/providerFeedbackHttp.ts`, which resolves the per-kind adapter from
the `webhooks/adapters/` registry. Each adapter's `verifySignature` is where
its 503 is returned, via `missingSecretResult` in `webhooks/security.ts`; the
row above names the adapter, not the route handler, for that reason.

---

## Rate limiting

Self-hosted deployments have no managed WAF in front of them — rate
limiting lives in the backend itself (`lib/publicTokenEndpoint.ts`
buckets keyed per recipient/token, client IPs derived via
`RATE_LIMIT_TRUSTED_PROXY`-aware `getClientIp`). If you front the stack
with your own proxy/WAF, additional edge rules for these endpoints are
worth having, but the in-backend limits are the baseline guarantee:

- `/api/auth/*` (BetterAuth sign-in / register / forgot-password)
- `/api/setup/*` (one-time install endpoints; should also be 403'd
  when `OWLAT_SETUP_MODE` is false)
- Public form-submission endpoints (`POST /forms/*`)
- Public unsubscribe endpoints

Convex-side rate limits _are_ in place for:

- Mail authentication (`apps/api/convex/mail/authRateLimit.ts`)
- IMAP per-(IP, address) (`apps/imap/src/rateLimit.ts`)
- Webhook ingestion (`publicRateLimit.checkPublicRateLimit`)
- Transactional send volume: per template and recipient, and per API key
  per UTC day (`apps/api/convex/transactional/sendCaps.ts`)
- Form submissions, and the double opt-in mail one form may cause
  (`apps/api/convex/forms/confirmationQueue.ts`)
- `/api/auth/*`: every endpoint except the polled session and token reads,
  per client where the client address is known, and wrong passwords per account whatever the client
  (`apps/api/convex/auth/attemptLimit.ts`). Two-factor codes per sign-in
  and per account (BetterAuth's two-factor plugin, stored counts)
- Password-reset, verification and email-change mail per recipient
  (`apps/api/convex/auth/authMailLimit.ts`)

If you add a new public Convex `httpAction`, run it through
`publicRateLimit.checkPublicRateLimit` near the top of the handler.

---

## When you add a new Convex function

For every new function in `apps/api/convex/`:

1. **Use the authed wrappers — bare builders are lint-banned.** Public
   functions are built from `authedQuery` / `authedMutation` /
   `authedAction` (see `lib/authedFunctions.ts`); genuinely public
   endpoints opt out with a `public*` name. `check-public-functions.sh`
   enforces this, `check-permissions.sh` requires every mutation/action
   to make an explicit role decision, and `check-query-authz.sh`
   applies the same rule to queries (gate, or a
   `// authz:` / `// all-members:` comment).
2. **Never trust caller-supplied IDs**. `args: { userId: v.string() }`
   is suspicious — derive userId from the session instead.
3. **Multi-tenant scoping**. If your data is org-scoped, filter the
   query by the session's `activeOrganizationId` (single-org-per-deployment
   is enforced by `assertSingletonOrgInvariant` for current Owlat).
4. **Role check** if the action is admin-level. Use
   `requireAdminContext` or `requirePermission(hasPermission(...))`.

The `.semgrep.yml` rule `convex-userid-without-session-check` will
catch the most common variants of (1) and (2) at PR time.

---

## What may go in a process log

Process logs — Convex's function log and the sidecars' pino stdout — leave the
box. They are shipped to whatever aggregator the operator configures, read by
people holding no mail-content grant, and they outlive the message they
describe. So a correspondent's address and a message subject do not go in one.

1. **Redact, do not drop.** Route the value through
   `@owlat/shared/logRedaction`: `redactEmailAddress('marcel@example.com')` →
   `redacted-<digest>@example.com`, `redactSubject(s)` → `[subject len=N
   <digest>]`. The domain survives because it identifies a host and is what
   operators route on; the digest is stable and unsalted, so two lines about the
   same recipient still line up across services and across restarts.
2. **Know what that is and is not.** An address is low-entropy, so an unsalted
   digest is de-identification, not anonymisation: someone holding both the log
   and a candidate list can confirm a guess. What it buys is that the plaintext
   is not in the log — a leaked file, a screenshot, or a third-party index shows
   nobody's address.
3. **The backend is gated.** `apps/api/scripts/check-log-pii.sh` (baseline zero,
   wired into `apps/api` `lint`) fails any `logInfo`/`logWarn`/`logError`/
   `logDebug`/`console.*` call whose payload has a `from` / `to` / `subject` /
   `email` / `recipient` / `rcptTo` / `mailFrom` / `address` / `sender` key that
   is not redacted. Qualified names (`fromDomain`, `toCount`, `senderId`) are out
   of scope; a genuinely non-address value opts out with `// log-pii-safe:
   <reason>`.
4. **The sidecars are central.** `apps/mta`, `apps/imap` and `apps/mail-sync`
   configure pino's `redact` with `LOG_REDACT_PATHS` + `logRedactCensor` in their
   logger module, so a new `logger.info({ rcptTo }, '…')` is censored without
   the author doing anything. The censor decides by value, not by key: a string
   with an `@` is treated as an address, `{ to: 'deferred' }` stays readable.

None of this touches data persisted on purpose. `auditLogs`, delivery-log rows
and anything else the UI reads back are governed by their own retention and
permission rules, and they keep the addresses they need.

---

## When you add a new webhook receiver

1. Pick a stored secret (`*_WEBHOOK_SECRET` or `*_AUTH_TOKEN`).
2. Document it in `.env.selfhost.example` and in the table above.
3. Read the raw request body **before** parsing JSON (HMAC is over
   the raw bytes).
4. Compute the expected signature and compare with
   `constantTimeEqual` from one of the existing modules.
5. If the secret env var is unset, return 503 — never fall through.
6. Add three tests: correct sig (200), missing sig (401), wrong sig
   (401).

`apps/api/convex/__tests__/channelWebhooks.integration.test.ts` is the
canonical example.

---

## When you accept a file upload or attachment

1. Validate extension + MIME via `@owlat/email-scanner/files`
   (`validateFile`, magic-bytes check).
2. Scan via MTA's `/scan/attachment` endpoint. Fail-open on scanner
   outage; fail-closed on positive verdict.
3. Sanitize filenames before they hit the filesystem or appear in
   `Content-Disposition` headers (`safeAttachmentFilename`).

`apps/api/convex/emailWorker.ts:280–334` and `apps/api/convex/mail/outbound.ts`
are the canonical wirings.

---

## When you render user-supplied HTML

Pick the sanitizer of the boundary:

| Use case                                      | Sanitizer                                                                                                 | Notes                                                                                                                    |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Email body (`rawHtml` and text blocks)        | `sanitizeRawHtml` in `packages/email-renderer/src/sanitize.ts`                                            | Tight email-safe allowlist, `data:`/`javascript:`/`vbscript:` stripped.                                                  |
| Postbox received email (iframe-sandboxed)     | `POSTBOX_SANITIZE_CONFIG` in `packages/shared/src/postboxSanitize.ts`                                     | Defense-in-depth — the iframe sandbox is the primary defense.                                                            |
| Signature, saved reply, composer (no sandbox) | `sanitizePersonalHtml` / `PERSONAL_HTML_SANITIZE_CONFIG` in `packages/email-renderer/src/personalHtml.ts` | The sent mail's list without `id`, `target`, `rel`, non-quote `class`; 64 KB save cap. Allowlist is the only defense.    |
| Automatic forward                             | `sanitizeForwardedHtml` in `packages/email-renderer/src/personalHtml.ts`                                  | The same, plus every `class` and `data:` and `cid:` pictures.                                                            |

The builder canvas shows most blocks as the renderer's own HTML, in a shadow
root on the editor page. A shadow root scopes styles; it is not a sandbox.
Two layers keep that HTML harmless there, and both must stay:

- The renderer escapes every field and runs author HTML through
  `sanitizeRawHtml`. Its CSS allowlist keeps content inside its own box: no
  `position`, `transform`, `z-index` or negative margins, and `url()` only for
  http(s) background images.
- `parseCanvasFragment` in `packages/email-builder/src/utils/canvasFragment.ts`
  filters the parsed nodes by tag, attribute and CSS property before they enter
  the page. It also covers the renderer's own output: a colour field can add
  declarations to a `style` attribute, and links lose their `href`.

Table, video, carousel, raw HTML and plugin blocks stay in a sandboxed iframe.

Never write a new regex-based HTML stripper. The C4 fix replaced one
because it was bypassable in multiple ways.

---

## When you render an LLM agent response

The agent pipeline has multiple gates; preserve them when you add a
new step:

1. **Inbound scan** (`agentSecurity.runSecurityScan`) — pattern-match
   - HTML smuggling + zero-width-char detection on the inbound email.
     Quarantine at confidence ≥ 0.7.
2. **Re-scan retrieved context** before passing to the drafter
   (`agentDrafter` calls `detectInjection(args.context)`).
3. **Enum-validate classifier output** before it lands in any
   downstream system prompt (`safeEnum` + `ALLOWED_*`).
4. **Delimit untrusted content** with explicit tags
   (`<untrusted_email_content>…</untrusted_email_content>`) and tell
   the model to refuse role-changes / instruction-overrides inside.
5. **Human-in-the-loop by default**. Drafts land in a verification
   queue. The only exception is the `ai.autonomy` feature flag
   (default OFF): when an operator enables it, replies matching the
   org's explicit `autonomyRules` can send without review, gated by
   `assertFeatureEnabled(ctx, 'ai.autonomy')` plus the fail-closed
   guard + outbound injection scan in the route step.

Treat widening (5) with extreme suspicion: every preceding gate must
hold for autonomous sending to be safe, and they are defense-in-depth,
not proofs.

---

## Supported versions

Owlat is pre-1.0 and ships as a rolling release: security fixes land on the
latest released version, and self-hosters update in place (`owlat upgrade`).
Only the most recent release is supported — please update before reporting,
in case the issue is already fixed.

| Version        | Supported         |
| -------------- | ----------------- |
| Latest release | ✅                |
| Older releases | ❌ (update first) |

## Reporting

Please email `security@owlat.app` for sensitive reports (or DM the
maintainers on the project chat). For non-sensitive findings, open
an issue with the `security` label.

Please **do not** open a public issue for an unfixed vulnerability — report it
privately first so a fix can ship before details are disclosed.
