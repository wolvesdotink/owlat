# Convex Backend Conventions

This document captures the conventions for organizing files in
`apps/api/convex/`. The tree (161 flat files when this was written, well over a
thousand now) has outgrown the legacy single-prefix-per-file pattern; new code
should follow the rules below, and existing files migrate to them as touched.

---

## File layout

### Domain folders

Each business area lives in its own folder under `apps/api/convex/`:

```
convex/
├── mail/          # SMTP/IMAP, mailboxes, messages, drafts, identities
├── campaigns/     # Marketing campaigns + scheduling + archives
├── contacts/      # CRM contacts, identities, segments
├── automations/   # Trigger-based workflows
├── topics/        # Topics + DOI flows
├── webhooks/      # Outbound webhooks + delivery logs
├── inbox/         # Shared inbox + threading
├── analytics/     # Funnels, reports, AI-driven viz
├── domains/       # SPF/DKIM/DMARC, warming, reputation
├── delivery/      # Provider-agnostic send pipeline
├── forms/         # Embeddable signup forms
├── auth/          # BetterAuth integration, sessions, roles
├── plugins/       # Plugin host seams, hosted services, Tier-3 job queue
├── connectedApps/ # Tier-2 apps, sealed secrets, signed hooks, delivery logs
├── lib/           # Shared helpers (env, permissions, providers)
├── _utils/        # Lower-level utilities (errors, IDs)
└── _generated/    # Convex codegen output
```

Convex generated function paths mirror the folder structure: a query in
`mail/imap/session.ts` is reached via `api.mail.imap.session.<funcName>`.

**Magic root files never move into domain folders.** `schema.ts`,
`convex.config.ts`, `http.ts`, `auth.config.ts` and `crons.ts` are filenames
the Convex CLI resolves at the convex root, exactly. `env.d.ts` (ambient type
declarations for the Convex tsconfig) stays there too. `auth.config.ts` in
particular is the instance auth (JWT provider) configuration evaluated at push
time — a past
reorg moved it to `auth/config.ts` and every freshly-pushed deployment silently
lost all auth providers: sessions kept working, but every
`ctx.auth.getUserIdentity()` returned null and all authed queries threw
"Not authenticated".

**The root is frozen.** The convex root holds exactly seven files: the five
magic files above, `env.d.ts`, and `codeWorkTasks.ts`. Every other module goes
in a domain folder or `lib/`. `scripts/check-convex-root.sh` (part of
`bun run lint`) carries that set and fails on any other `convex/*.ts` file and
on a listed file that is missing; it has no baseline to add to.
`codeWorkTasks.ts` stays because the code-worker calls its functions by string
path (`codeWorkTasks:claim`, ...) and `apps/convex-fn-proxy` admits exactly
those paths, so moving it needs a worker wire-version bump, a proxy allowlist
carrying both paths for a release, and shims, with no behaviour gained (see
"Worker wire versions"). Moving any module changes its function paths
(`api.foo.bar` becomes `api.domain.foo.bar`), so a module whose public
functions clients call by path, or whose functions are scheduled, needs a
one-release shim at the old path.

### One file per `<domain>/<feature>.ts`

Default: queries, mutations, and actions for one feature live in a single file
mixing them together.

```ts
// mail/<feature>.ts
export const listFolders = query({ ... });
export const fetchMessage = query({ ... });
export const setFlag = mutation({ ... });
export const syncMailbox = action({ ... });
```

### Split only above ~500 LOC

When a single feature file grows past ~500 LOC, split into siblings:

```
mail/
├── outbound.ts                  # entry-point types/helpers
├── outboundQueries.ts
├── outboundMutations.ts
└── outboundActions.ts
```

Don't pre-emptively split — the cost of locating a function across three files
outweighs the cost of scrolling. Wait for real growth.

This is enforced by `scripts/check-file-size.sh` (wired into `bun run lint`
via `ci:lint`/`ci:verify`): it fails when any `.ts`/`.vue` file under `apps/**`
or `packages/**` (tests and fixtures aside) crosses ~500 LOC. There is no
baseline and no exception list; a file that grows past the cap is split into
siblings in the same change.

### Drop redundant prefixes

Once a file lives in its domain folder, drop the prefix from the filename:

| Before                    | After                                  |
| ------------------------- | -------------------------------------- |
| `mailAliases.ts`          | `mail/aliases.ts`                      |
| `mailMailbox.ts`          | `mail/mailbox.ts`                      |
| `campaignArchive.ts`      | `campaigns/archive.ts`                 |
| `contactsOrganization.ts` | `contacts/index.ts` (or feature-named) |

The `*Organization.ts` suffix should disappear — it was a workaround for the
flat namespace. Within a domain folder, just use the feature name.

### `*Http.ts` is preserved

Files ending in `Http.ts` register HTTP routes (`http.route(...)`) and run on
a different runtime than queries/mutations. Keep them separate from sibling
queries to make that distinction obvious:

```
forms/
├── api.ts        # queries/mutations
└── apiHttp.ts    # HTTP routes that call into api.ts
```

The rule holds for a file that grew an `httpAction` next to its
queries/mutations: move the route into the `*Http.ts` sibling rather than
renaming the whole module, so the generated paths its callers already use
(`internal.<domain>.<feature>.*`) do not move. `webhooks/channels.ts` +
`channelsHttp.ts`, `auth/apiAuth.ts` + `apiAuthHttp.ts`, `devShortcuts/reset.ts`

- `resetHttp.ts` and `seedDemo/index.ts` + `indexHttp.ts` are that split; a file
  that is ONLY routes is simply named `*Http.ts` (`mail/webhookHttp.ts`,
  `auth/seedAdminHttp.ts`).

---

## Imports & paths

- Within `apps/api/convex/`, prefer relative imports for siblings (`./helpers`)
  and parent helpers (`../lib/env`).
- The generated API surface (`internal.mail.imap.*`, `api.mail.imap.*`) is the
  cross-runtime call shape — never reach across via direct file imports for
  queries/mutations/actions. Use the generated `internal` / `api` objects.
- External callers (`apps/web`, `apps/imap`, `apps/mta`) consume the generated
  types via `@owlat/api` and the `api` / `internal` objects from
  `convex/_generated/api`.

## Public function builders (secure by default)

Convex publishes **every** non-`internal` `query`/`mutation`/`action` on the
deployment's public client API — an anonymous internet caller can invoke any of
them. Never reach for the bare `query`/`mutation`/`action` builders from
`_generated/server`; use the secure-by-default wrappers in
[`lib/authedFunctions.ts`](lib/authedFunctions.ts):

- `authedQuery` / `authedMutation` / `authedAction` — require an authenticated
  session (mutations require an active org + member role). This is the default.
- `authedIdentityMutation` — authenticated identity only, no org membership;
  for the narrow pre-org signup path (e.g. `auth/userProfiles.create`).
- `publicQuery` / `publicMutation` / `publicAction` — explicit opt-out for
  endpoints that are intentionally reachable unauthenticated (token-gated
  share/DOI/unsubscribe links, signature-verified webhooks, tracking pixels,
  the pre-auth setup page). Every use **must** carry a `// public: <reason>`
  comment.

### Agents reach public functions through a catalog

An API key with an admin scope runs public functions as the person who created
it (`agentAccess/`). A new public function therefore needs a decision, and
`agentAccess/__tests__/catalog.test.ts` fails without one: add it to the catalog
of its area in `agentAccess/catalog/`, or name it with a reason in
`agentAccess/__tests__/notExposed.ts`. Leave out what sends to people, grants
access or answers with a secret. List each argument that takes a secret under
`secretArgs`. After a change to the arguments of a listed function, run that test
with `-u`.

### The floor's session is threaded into the handler

The org-scoped builders (`authedQuery`, `authedMutation`, `adminQuery`,
`adminMutation`, `ownerMutation`, and the `featureGated` builders composed from
them) resolve a full `MutationSessionContext` — `userId`, `role`,
`activeOrganizationId` — to decide the floor, and pass it to the handler as its
**third argument**:

```ts
export const getCenter = adminQuery({
	args: {},
	handler: async (ctx, _args, session) => read(ctx, session.activeOrganizationId),
});
```

Never re-derive that context inside the handler. `getMutationContext(ctx)` /
`requireOrgMember(ctx)` / `getBetterAuthSessionWithRole(ctx)` called under one of
these builders is a SECOND BetterAuth session read plus a second `member`
component query, on every execution of a function the dashboard may
live-subscribe. The `owlat/use-threaded-session` oxlint rule fails lint on such
a call (an error, no baseline); `// session: <reason>` opts a handler out when
the re-resolution is deliberate. `ctx` and `args` are untouched, and a handler
declaring only `(ctx)` or `(ctx, args)` is unaffected — the parameter is there
when you want it.
`authedIdentityMutation` (identity, not an org session) and `authedAction`
(enforced in another function's context) have nothing to thread and keep the raw
builder signature.

The wrapper only enforces the auth floor; privileged writes still layer a
`requirePermission(hasPermission(session.role, '<scope>:<verb>'))` check on the
threaded session inside the handler (`requireOrgPermission(ctx, …)` is for
functions whose builder threads no session, such as an `internalQuery` an
action calls). `internalQuery`/`internalMutation`/`internalAction` and
`httpAction` are unaffected (server-only, or a separately-authenticated HTTP
surface). HTTP routes that call into a session-gated function from an
API-key/no-session context must call an `internal*` sibling (see
`contacts.contacts.getInternal`, `topics.topics.addContactInternal`). The same
holds for crons, scheduled functions and workpool jobs: they run with no
session, so a `ctx.runQuery(api.…)` into an authed builder throws there.
`scripts/check-server-api-calls.sh` fails on any server-to-public call that is
not on its allowlist of calls that only run inside a user's request.

`scripts/check-public-functions.sh` (wired into `bun run lint`) bans the bare
builders outside `lib/authedFunctions.ts` — a forgotten gate fails CI. The
`owlat/no-raw-convex-builder` oxlint rule enforces the same ban by import
rather than by spelling, so an aliased import or a namespace member fails too.

### The workspace write fence

While a workspace deletion runs, no mutation may put data back into a table
the deletion sweeps. [`lib/writeFence.ts`](lib/writeFence.ts) enforces that in
the database handle the builders give their handlers: insert, patch and
replace on a swept table throw `invalid_state` while a `workspaceDeletionJobs`
row is active; deletes and writes to other tables pass. The public mutation
builders above already build on it. For internal mutations, import
`internalMutation` from `lib/writeFence`, never from `_generated/server`:

```ts
import { internalQuery } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
```

`scripts/check-write-fence.ts` (part of `bun run lint`) fails on a raw
`internalMutation` / `mutation` import anywhere except the fence module, the
public builders and the deletion worker (`workspaces/deletion/walker.ts`), the
one writer the fence exempts (it also fails on `import * as` of that module and
on a re-export of a raw builder). A deletion step must therefore run its work
inline on the worker's context: a `ctx.runMutation` callee is fenced.

An HTTP route that ingests deliveries from the MTA or a provider answers a
fence refusal with a final 2xx, not a 5xx that would be retried and parked for
a replay into the emptied workspace: see `webhooks/workspaceDeletionAck.ts`.

### Feature-flag floors

Modules behind an instance feature flag (`chat`, `ai.assistant`, …) must not let
handlers reach the DB when the flag is off. Rather than repeating
`await assertFeatureEnabled(ctx, '<flag>')` at the top of every handler, compose
the flag check into the wrapper with `featureGated`:

```ts
// chat/_helpers.ts
export const chatQuery = featureGated(authedQuery, 'chat');
export const chatMutation = featureGated(authedMutation, 'chat');
```

`featureGated(builder, flag)` returns a builder of the same type that runs
`assertFeatureEnabled(ctx, flag)` **after** the wrapped builder's auth floor and
**before** the handler — the same floor-baking pattern as `adminMutation` /
`ownerMutation`. Per-record authz (e.g. chat `assertCan*Room`, the
`chat:participate` / `chat:manage` role gates, or owner-scoping in the assistant
data plane) still lives in the handler. Only query/mutation builders can be
gated this way — `assertFeatureEnabled` reads `ctx.db`, which **actions** lack,
so feature-gated actions keep the in-handler check against a query they call.

Gated families and their builders:

| Flag(s)                      | Builders                                                                 | Home                               |
| ---------------------------- | ------------------------------------------------------------------------ | ---------------------------------- |
| `chat`                       | `chatQuery`, `chatMutation`                                              | `chat/_helpers.ts`                 |
| `ai.assistant`               | `assistantQuery`, `assistantMutation`                                    | `assistant/conversations.ts`       |
| `postbox` or `mail.external` | `postboxQuery`, `postboxMutation` (`featureGatedAny`)                    | `mail/_helpers.ts`                 |
| `mail.external`              | `externalMailQuery`, `externalMailMutation`, `externalMailAdminMutation` | `mail/external/externalFeature.ts` |
| `transactional`              | `transactionalQuery`, `transactionalMutation`                            | `transactional/_helpers.ts`        |
| `campaigns`                  | `campaignsQuery`, `campaignsMutation`                                    | `campaigns/_helpers.ts`            |
| `automations`                | `automationsQuery`, `automationsMutation`                                | `automations/_helpers.ts`          |
| `forms`                      | `formsQuery`, `formsMutation`                                            | `forms/_helpers.ts`                |
| `ai.knowledge`               | `knowledgeMutation`, `knowledgeAdminMutation`                            | `knowledge/visibility.ts`          |
| `calendar.booking`           | `bookingQuery`, `bookingMutation`                                        | `booking/_helpers.ts`              |
| `mail.mcp`                   | `mcpQuery`, `mcpMutation`                                                | `mcp/_helpers.ts`                  |
| `inbox` (response targets)   | `teamInboxAdminQuery`, `teamInboxAdminMutation`                          | `inbox/sla/policy.ts`              |
| `ai.emailGeneration`         | `emailGenerationQuery`                                                   | `emailGeneration/_helpers.ts`      |

The knowledge soft-auth reads apply `ai.knowledge` through
`resolveKnowledgeViewer` (they return empty rather than throw). The one
exception in `knowledge/` is the message backfill's `getStatus` / `cancel`
(`knowledge/messageBackfill.ts`): that job belongs to `ai.agent`, which starts
and stops it, so it follows that flag instead.

Actions in the `mail.external` family call `assertExternalEnabled(ctx)` from
the same module; campaign actions call `assertCampaignsEnabledInAction(ctx)`
from `campaigns/_helpers.ts`.

A public function in a gated folder whose web caller renders outside the flag's
route (the campaign sender directory on the team admin page, the sending
readiness the dashboard's getting-started card reads, the template test send)
keeps its plain builder and says why in a `// flag-exempt: <reason>` comment
directly above the export. Gate a function only when every web and desktop
caller sits behind the flag.

A soft-auth `publicQuery` keeps its inline `assertFeatureEnabled` — a gated
`publicQuery` would slip past `check-public-functions.sh` and its `// public:`
rule — and marks it with a `// flag-inline: <reason>` comment.

`scripts/check-feature-floors.sh` (wired into `bun run lint`) enforces this. It
reports `path:export` for every inline `assertFeatureEnabled(ctx, '<flag>')`
inside that flag's gated family (the `FAMILIES` map in the script) and for every
bare `authedQuery` / `authedMutation` export under `convex/mail/`.
`scripts/feature-floor-baseline.txt` lists only the justified sites (the
soft-auth reads and the modules `mail/_helpers.ts` exempts), each group with its
reason. A new entry means a handler skipped its gated builder: use the builder.
The `owlat/feature-floor-in-builder` oxlint rule enforces the same thing on the
AST; its families and justified sites are listed under that rule in the root
`oxlintrc.json`, so a new family or site goes there as well as here.
When you give another folder gated builders, add its `<flag> <path prefix>` pair
to `FAMILIES` and the builder names to `EXPECTED_BUILDERS` in
`check-entry-wiring.ts`.

The definition gates (`check-permissions`, `check-query-authz`,
`check-token-redaction`, `check-errors`) need no
edits for a composition: they read their builder families from source through
`scripts/lib/convex-builders.sh`: every `(export )?const X = featureGated(Any)(<base>, …)`
under `convex/` inherits its base's kind and auth floor. A new **base** builder
exported from `lib/authedFunctions.ts` must be classified in that helper's
`CONVEX_BASE_BUILDERS` table; until it is, every one of those gates fails. The
Convex oxlint rules (`owlat/convex-error-taxonomy`, `owlat/use-threaded-session`,
`owlat/feature-floor-in-builder`) derive the same table from the same inputs.

## Permissions

`authedMutation` / `authedAction` only enforce the auth _floor_ (an authenticated
org member of **any** role, including `editor`). Every **state-changing** public
function must additionally make an explicit **authorization** decision — _who_ may
run it. `scripts/check-permissions.sh` (wired into `bun run lint`, baseline 0)
fails CI on any `authedMutation`/`authedAction` that makes none. Satisfy it one of
three ways:

- **Role-bearing wrapper** — `adminMutation` / `ownerMutation` (and `adminQuery`
  for sensitive reads) from `lib/authedFunctions.ts` bake the role check in. Use
  these for admin-only writes. Deployment-level operator functions use
  `platformAdminQuery` / `platformAdminMutation` (and
  `platformSuperadminMutation` for roster management), which pass the
  platform-admin context `{ authUserId, email, role }` as the handler's third
  argument.
- **In-handler gate** — `requirePermission(hasPermission(role, '<scope>:<verb>'))`
  (or `requireAdminContext` / `requireOrgPermission`, or the per-user
  `requireMailboxAccess` / `requireMessageAccess`, chat `assertCan*Room`,
  `requirePlatformAdmin` / `requireSuperadmin`). Prefer the specific `<scope>:<verb>` permission where
  one fits the capability. The accepted helpers are `CONVEX_AUTHZ_GATES` in
  `scripts/lib/convex-builders.sh`, shared with `check-query-authz.sh`.
- **Explicit opt-out comment** — `// authz: <reason>` when the gate genuinely
  lives elsewhere (a delegated `internal*` mutation, or a self-scope check like
  `args.userId === session.userId`), or `// all-members: <reason>` when the write
  is intentionally available to every member.

Do **not** use `isAdminRole`/`isOwnerRole` inline (removed) — they obscure the
capability being checked.

## Read-side token redaction

`authedQuery` / `publicQuery` serialize whatever the handler returns straight to
the browser, so a read that returns a raw `Doc` from a **token-bearing** table
ships a live bearer secret to every reader — the H4/M8 class. Four tables carry
such a secret:

| table        | secret field(s)                              | bearer for                          |
| ------------ | -------------------------------------------- | ----------------------------------- |
| `contacts`   | `doiConfirmationToken` / `doiTokenExpiresAt` | unauthenticated `POST /confirm/doi` |
| `shareLinks` | `token`                                      | unauthenticated `/share` route      |
| `apiKeys`    | `keyHash`                                    | the API-key verifier                |
| `webhooks`   | `secret`                                     | the HMAC signing secret             |

`scripts/check-token-redaction.sh` (wired into `bun run lint`) is the read-side
sibling of `check-permissions.sh`. It has no baseline and fails CI on any query
that serializes to the browser (`authedQuery`, `adminQuery`, `publicQuery` and
their `featureGated` compositions) which scans one of these tables
(`ctx.db.query('…')`) without stripping the secret. Satisfy it one of two ways:

- **Redaction/projection helper** — `redactContactCapabilityFields` (returns the
  `PublicContact` shape, `contacts/listing.ts`) or `stripWebhookSecret`
  (`webhooks/endpoints.ts`). Prefer this. When you add a new per-table redactor,
  add its name to the helper regex in the script.
- **`// token-safe: <reason>` comment** — inside the handler or on the line above
  the `export const`, when the read genuinely returns no secret (projects to a
  token-free shape, returns only counts/ids, etc.). An admin role gate alone is
  not a reason. The one read that returns a secret on purpose,
  `shareLinks.links.listShareLinks`, hands a link manager the token it shares, and is
  also the reviewed exception in `lib/__tests__/publicReturnRedaction.test.ts`.

## Process-log PII

The Convex function log leaves the deployment: operators ship it to an
aggregator and read it without a mail-content grant. A correspondent's address
and a message subject therefore do not go in one — redact them instead of
dropping the field, so the line stays useful:

```ts
import { redactEmailAddress, redactSubject } from '@owlat/shared/logRedaction';

logWarn('[Inbound Email] duplicate delivery', {
	messageId: args.messageId,
	from: redactEmailAddress(args.from), // redacted-<digest>@example.com
	subject: redactSubject(args.subject), // [subject len=24 <digest>]
});
```

The digest is stable and unsalted, so two lines about the same recipient
correlate — across the MTA boundary and across restarts — while the plaintext
never lands.

`scripts/check-log-pii.sh` (wired into `bun run lint`) enforces this with a
**baseline of zero**: a `logInfo`/`logWarn`/`logError`/`logDebug`/`logEvent`/`console.*`
call whose payload (for `logEvent`, its `detail` object too) carries a `from` / `to` / `subject` / `email` / `recipient` /
`rcptTo` / `mailFrom` / `address` / `sender` key fails unless the value passes
through a redaction helper. Qualified names — `fromDomain`, `toCount`,
`senderId`, `recipientHash` — are out of scope by construction; a domain, a
count, an id or a digest is not the address. A value that is genuinely not a
correspondent address opts out with `// log-pii-safe: <reason>` inside the call
or in the comment block directly above it. The `owlat/no-log-pii` oxlint rule
checks each payload property on the AST: shorthand and quoted keys count, a
redacted neighbour on the same line does not excuse a raw value, and a long call
has no line cap.

This is about **process logs only**. `auditLogs`, delivery-log rows and anything
else persisted on purpose and read back by the UI keep the addresses they need;
the gate never looks at them.

## Hosted plugin actions

- Never give plugin code a raw Convex context. Bind host services to the
  server-derived active organization and a validated bundled plugin id.
- Recheck registration, enabled flag, manifest declaration, and the exact
  operator grant on every operation. LLM admission performs that check in the
  same mutation as its fixed-point daily reservation.
- Successful hosted mutations record their plugin audit row in the same
  transaction as the state change. Throwing rolls back both state and audit;
  do not add a misleading best-effort post-commit entry.
- Audit metadata is an allowlisted scalar snapshot. Never persist storage
  keys/values/cursors, LLM prompts/messages/results, provider errors, secrets,
  or caller-defined metadata.
- Plugin LLM calls use `lib/llm/dispatch.ts`, host-owned input/output bounds,
  the shared pricing catalog, and integer micro-USD reservations. Unknown
  pricing and accounting uncertainty fail closed.
- Bundled send transports expose a data-only manifest descriptor and one
  statically generated Node export. Their module performs one attempt only;
  the host owns extras parsing, retries, readiness, health, and audit.
- Before every plugin transport network attempt, recheck singleton scope,
  registration, flag, `send:transport` declaration and grant, and required env
  presence in a mutation. Do not treat manifest declaration as authorization or
  pass secret values into the plugin.
- Plugin transport audit contains only the system actor, plugin id, fixed
  operation/outcome, and attempt count. Never record addresses, message content,
  provider message ids, or raw provider errors. A denied attempt is audited as
  `access_denied` in its authorization transaction with the number of completed
  prior attempts; terminal network outcomes are scheduled after dispatch so
  audit failure cannot cause an already-sent message to be retried.
- Plugin-attributed rows always carry both `organizationId` and `pluginId`.
  Admin reads scope those rows to the active organization; only legacy core
  rows may omit organization attribution under the singleton-org invariant.
- Draft strategies replace only primary generation. The host always performs
  assembled-context injection scanning before selection and quality self-check,
  review-option generation, persistence, routing, autonomy, and sending after
  it. Never move those responsibilities into a strategy module.
- Strategy input is a copied, frozen, bounded projection. Strategy LLM calls use
  the system-attributed budgeted host service and require their own `llm:invoke`
  grant. Timeout, denial, exception, invalid/oversized/injection-like output, or
  stale registration falls back once to the built-in `default` strategy.
- Autonomy gates append after every immutable core final gate in generated
  catalog order. Never add a plugin `before`, `replace`, `skip`, or approval
  path. Preserve the working-hours config-read and handling-rules-read fail-soft
  exceptions as two explicit core compatibility cases; plugin uncertainty is
  always an objection.
- Reauthorize each catalogued autonomy gate immediately before invocation.
  Supply only a copied, frozen, bounded mail projection and `AbortSignal`, never
  a Convex context or another host service. Clamp timeouts to the host maximum;
  abort and drain late work. Missing, duplicate, stale, disabled, revoked,
  environment-incomplete, failed, timed-out, or malformed gates route to human
  review. Audit only fixed taxonomy, never mail, objection, or error text.
- Run extensible autonomy gates once at the route-time approval boundary. Do not
  rerun them at final dispatch; the existing reference monitor owns that later
  boundary.
- Bundled agent steps expose one data-only descriptor and one generated Node
  export. Derive action kinds and Convex validators from the combined catalog;
  never repeat a literal union in the walker, lifecycle, or schema.
- The walker owns plugin insertion and always resumes the original core
  continuation. Recheck singleton scope, registration, flag, `agent:step`
  declaration and grant, and required env presence immediately before invoking
  code. A plugin may continue or request one declared host-approved caution
  edge; it may not choose another step, approve, send, or receive a raw Convex
  context. Invalid output and execution failure fail closed with redacted audit.
- Assistant tools are hosted modules (`assistant/toolRegistry.ts`) carrying flag,
  scope, spend, and scrub metadata; `buildAssistantTools` assembles the AI-SDK
  `ToolSet`. The host injection-scrubs every tool output — synchronous, promised,
  or streamed chunk-by-chunk — before it can reach a prompt; a tool is untrusted
  text regardless of what it scrubs internally. A declared flag that is OFF or
  absent from the resolved map omits the tool (feature-off ⇒ it does not exist for
  the model); when no module is flagged the assembler does zero flag I/O.
- The assistant-tool scope union has no write or send member: no tool mutates
  workspace state or sends mail. Host-side assembled-context re-scan and the
  route-time autonomy gates stay outside tool implementations, and tool errors
  propagate to the runner's `onToolError` unchanged — the scrub wrapper never
  swallows, rewraps, or scrubs a rejection, only a fulfilled output.
- The three automation registries (triggers, steps, conditions) split into an
  isolate-safe metadata catalog (`automations/{triggers,steps}/catalog.ts`,
  `conditions/catalog.ts`) and its executable module registry. Persisted-kind
  validators and kind unions derive from the catalog; never re-declare a core
  kind list beside it. Only automation STEP modules run inside an action (the
  step walker), so only their generated module file carries `'use node'`;
  trigger fanout (mutation) and condition evaluation (query) modules stay
  non-node.
- The step walker owns automation step retries, idempotency (the fenced
  `claimStepRun` claim in `automations/stepOrchestration.ts` and the step-run
  key on the email intake), cancellation, and the circuit breaker. The
  hosted `pluginStep` runner owns exactly one thing: a single authorized attempt.
  Reauthorize (`authorizeExecution`) singleton scope, registration, flag,
  `automation:step` grant, and required env presence immediately before invoking
  the module; env presence is a run-time-only gate — `addStep` checks flag and
  grant only. A denied, malformed, thrown, or deadline-exceeded module becomes a
  `failed` StepOutcome (host-owned 30s deadline; the step contract has no
  `AbortSignal`, so the host stops waiting). A plugin may fail a step; it can
  never force it to complete or advance. Step failure reasons are clamped and
  control-stripped before touching `errorMessage`; a failing audit write logs
  fixed taxonomy and never fails the executed step.
- Plugin trigger contributions are catalogued but have no firing seam. Add one
  only with a concrete producer; recheck catalog attribution, flag, and the
  `automation:trigger` grant in the same transaction as fanout, and clamp any
  plugin-owned trigger data before storing it.
- Plugin crons derive their registrations from the generated catalog. The
  namespaced kind is also the unique Convex registration name, registration is
  idempotent, and every interval is clamped into the host scheduling limits, so
  a stale or hand-edited catalog can never register a hot loop or an
  effectively-never cron. An entry that cannot be expressed as a bounded
  interval is skipped rather than allowed to break core cron registration. A
  cron execution receives `{ signal, logger, llm }` only — never a Convex
  context, tenant id, or credential — and is reauthorized before it runs.
- Plugin webhook events are catalogued data only; there is no publish seam until
  a real host producer exists. A future producer must recheck flag, grant, and
  env and clamp/scrub emit-time payload data before delivery.
- A bundled send transport may declare a FEEDBACK webhook on the same
  contribution; all of them arrive on one route, `POST
  /webhooks/plugin/<pluginId>`, keyed by plugin id (so at most one webhook per
  plugin, enforced at manifest time). The host owns authenticity end to end: it
  recomputes the declared HMAC over `<timestamp>.<rawBody>` in constant time,
  refuses a timestamp outside the declared tolerance, and refuses a delivery
  digest it has already claimed — a claim it releases again when the delivery
  does not complete, so a provider's redelivery after OUR failure is never
  mistaken for a replay. A manifest cannot opt out: a webhook without a signature
  contract, or with one carrying no replay provisions, fails validation. The
  plugin module only parses verified bytes; its output is untrusted and is
  re-validated field by field, with `providerType` stamped from the registry.
  Reauthorize (flag, grant, env, singleton scope) on EVERY delivery — an
  operator disabling a plugin must stop its inbound events as surely as its
  outbound sends — and audit under `transport.feedback`, never `transport.send`,
  on refusal as well as on success: a plugin whose parse half is wrong against
  its provider drops all of its feedback, and an empty audit log is the one way
  an operator cannot find out. Raw-payload retention is opt-in per adapter. Body
  size and batch size are bounded by limits the kit publishes to plugin authors
  (`PLUGIN_WEBHOOK_MAX_BODY_BYTES`, `PLUGIN_WEBHOOK_MAX_BATCH_EVENTS`) and both
  are answered `413`, because an over-limit delivery is redelivered identically
  until the provider gives up. The route reads an unknown plugin id as 404
  before it reads a byte, and never lets an unauthenticated caller write an
  audit row.
- Plugin import providers are catalogued but the core-only import walker cannot
  dispatch them. A future host path must recheck flag, grant, env, and singleton
  scope immediately before opening and continuing a run. A provider's inbound
  signature contract is mandatory and verified by the host in constant time
  against the raw body (`plugins/importProviderSignature.ts` — its own module so
  `lint:convex-orphans` keeps reporting that nothing calls it); it proves origin
  only and carries no replay resistance, so any future inbound HTTP surface must
  add replay defense before accepting plugin-sourced traffic.
- Plugin nav and settings entries are data-only links. Core entries register
  first and registry dedup is by destination href, first-registered-wins, so a
  plugin cannot shadow a core destination. Labels are clamped to 64 UTF-16 code
  units (an astral character counts as two — the same unit the manifest
  validator bounds the name by) with control and bidi-format characters stripped
  when the entry is derived (spoofing defense; Vue's HTML escaping is the XSS
  defense) and the whole entry is flag-gated. The untrusted-text policy seam is
  not wired into this path — a new plugin-text→UI surface must decide for itself
  what it needs.
- The plugin settings module owns only the `pluginSettings` column; enablement
  and capability grants stay owned by the feature-flags module. Secret field
  values are redacted server-side to a presence boolean and never leave the
  backend; an omitted secret in a partial update keeps the stored one. Residual
  settings for a plugin removed from the build are surfaced as orphaned so an
  admin can purge them.
- Enabling a bundled plugin flag requires the request to approve exactly the
  capability set the manifest declares, and all `requiredEnvVars` must be
  present. Disabling deletes the plugin's grant record. Flag state and grants
  are read fresh in each caller's transaction, so a disable or revoke takes
  effect on the very next operation.

## Connected apps (Tier 2)

- Read paths return `toPublicConnectedApp` only; the sealed secret columns are
  omitted by construction. Never add a query that returns a row directly.
- A connected app's requested capabilities are validated against the bound
  plugin's manifest at registration (restrict-only ceiling) and the operator
  grant is rechecked at runtime. Endpoints must be absolute https with a
  hostname and no embedded credentials.
- Secret minting, sealing, and opening live in `'use node'` files; persistence
  mutations stay V8-safe and only ever see the envelope. The plaintext is
  returned exactly once, at register or rotate, and is never stored or logged.
- `hookProtocol` (kinds, headers, response validation) and `hookSignature`
  (canonical signing strings, constant-time verification) are pure and V8-safe
  and define the wire contract the docs and the example apps implement. Keep
  crypto to Web Crypto there. No host-side hook transport exists: the earlier
  client, circuit breaker, outcome mapper, and app-authenticated storage binder
  were removed because nothing in production called them. A future runtime
  adapter must own the SSRF-guarded transport, plugin binding, and outcome
  handling, and open the sealed secret only after resolving the app.
- Hook fail directions are fixed: `gate` fails closed to a caution objection;
  `draft` and `score` fail open. Never add an accept value to a gate response.
- Resolve the app and circuit state before opening the secret: a missing,
  disabled, or revoked app, an ungranted hook kind, or an open breaker
  short-circuits with no network call and no secret opened.
- Scrub and clamp every app-returned string through the host untrusted-text
  policy bound to the app's plugin before any consumer sees it.

## Plugin worker jobs (Tier 3)

- `worker:enqueue` is a reserved capability; no Convex enqueue or operator entry
  is shipped without a concrete host producer and UI. The code-worker protocol
  remains dormant and must not be described as a usable plugin surface.
- A future enqueue adapter must clamp attempts, timeout, payload bytes, result
  bytes, and per-plugin in-flight count in its insertion transaction.
- A cancelled queued job is marked cancelled at claim and never runs; a
  cancelled running job is killed at its next heartbeat; a cancelled job is
  never retried. Lease reclaim of an abandoned `running` row is bounded per
  sweep.
- Job kinds map to a host-controlled command registry in the worker image. Never
  build a command from the payload, and never pass a payload through a shell.
- Every terminal outcome writes a `pluginId`-attributed audit row; terminal
  failure reasons are a fixed taxonomy and error messages are clamped.

## Environment variables

All `process.env.X` reads must go through `lib/env.ts`. Add the key to the
`EnvKey` union there and use `getRequired` / `getOptional` / `getWithDefault`.
Test files (`__tests__/**`, `*.test.ts`) are exempt — they need to mutate the
env at runtime via `vi.stubEnv` and `delete process.env.X`.

The `bun run lint:env` script enforces this.

## Actions commit once

Every `ctx.runMutation` an action makes is its own transaction. An action that
writes through several of them leaves the earlier writes in place when it fails
between two, and the next run starts from a state no code path meant to
produce: a campaign in `sending` with no send job, a version row for a send
that never went out. So an action has three phases, in this order:

1. **Read** with `ctx.runQuery`. Decide what to do from what was read.
2. **External I/O**: provider calls, fetches, LLM calls, anything outside the
   database. Nothing is written yet.
3. **Commit once**: one mutation that writes everything the action decided and
   schedules what comes next (`ctx.scheduler.runAfter` inside the mutation is
   transactional, so the next hop exists exactly when the writes do).

The commit mutation re-checks its preconditions, because the world moved
during phase 2: the status the action read, the guards it applied, the row it
is about to complete, and the identity of what the I/O worked on. When the
input changed (an edited template under a content scan), the commit writes
nothing and either skips or schedules a fresh run; it never commits a decision
made on stale input. It returns an outcome the action maps to its result
instead of throwing on a lost race.

To reuse the writes other modules own, call their `MutationCtx` helpers inside
the commit, not their internal mutations: `transitionCampaign`
(`campaigns/lifecycle.ts`), `captureTemplateVersion`
(`emailTemplates/versions.ts`), `openSendJob` (`campaigns/sendJob.ts`). The
owning module's internal mutation stays a thin wrapper over the same helper,
so there is one implementation. `campaigns/sendCommit.ts` (the commit of
`campaigns/send.ts:startCampaignSend`) is the worked example.

A write that is meant to stand on its own if the action fails after it is a
**checkpoint**, and says so with a `// checkpoint: <why it may stand alone>`
line directly above the statement making the call: one page of a chunked walk
that the next page resumes from, a lease or reservation claimed before an
irreversible external effect, a best-effort cache. One database commit cannot
make an external effect atomic; a claim before it, and a commit after it, is
the protocol for that.

`scripts/check-action-commits.sh` (in `bun run lint`) counts, per action, the
most `runMutation` calls one run can make, from the syntax tree
(`scripts/lib/actionCommits.ts`: branches and early returns take the costlier
path, a `switch` clause that falls through adds to the next, a loop's body,
condition and increment and a per-item callback count twice, same-module helpers are followed by lexical
scope, also when passed by name, other modules are not). There is no
baseline: an action that can commit more than once fails. A marker that
exempts no call, or gives no reason, fails too. Fold the extra commits into
the action's one commit mutation, or mark a write that may stand alone as a
checkpoint; never exempt an action from the gate.

Converting an action leaves the internal mutations it used to call without a
caller. Keep them for one release in `scripts/entryWiringPreviousRelease.ts`:
an action of the previous release still running during the deploy calls them
by path. It can call them after the new commit already did the same work,
so each one must leave that work alone: `createSendJob` and
`setArchiveSnapshot` return early once `findPreparedSendJob`
(`campaigns/sendJob.ts`) finds the send prepared, also after it completed:
the emails it already mailed still point at what the commit wrote.

## Decision cores

A handler loads, decides and writes. When the deciding grows, it moves into a
pure module beside the handler: functions that take what the handler loaded
(rows, query answers, injected `now`, ids and configuration) and return what
to write, what to schedule and what to answer, as typed data. The handler
keeps every read and write, in the order the decisions describe; it calls the
core between them, and a decision that needs the result of a write (an
inserted id, an idempotent enqueue count, a coalescing verdict) is a second
stage the handler calls once it has that result. Never pass an I/O callback
into a core. `delivery/ramp/controller.ts` (`nextShare`) and the
`…Decision.ts` modules next to the longest handlers
(`campaigns/pageDecision.ts`, `transactional/dispatchDecision.ts`,
`inbox/receiveDecision.ts`, `contacts/sunsetSweepDecision.ts`,
`mail/outbound/decision.ts`) are the worked examples.

A core is listed in `scripts/purity-roots.txt`, so `check-purity.sh` refuses a
clock, randomness, environment read, timer, network call or database handle
in it. Its tests drive it with plain objects and check that the same input
gives the same plan; the handler's integration tests stay, to prove the plan
is what runs. Authoritative checks that must be atomic with a write (an undo
token, a status re-check, an idempotency guard) stay in the mutation that
writes; a core may pre-check them, never replace them.

`scripts/check-handler-size.sh` (in `bun run lint`) measures every registered
handler from the syntax tree (`scripts/lib/handlerSize.ts`: the handler
function's own lines, comments included). There is no baseline: a handler
longer than the cap in `scripts/handler-size-census.ts` fails, and the cap is
never raised to admit one.

## Convex best practices

This codebase tracks the official Convex AI/cursor rules
(https://docs.convex.dev/production/best-practices). Some load-bearing ones:

- **Always declare `args:`** on every exported `query`, `mutation`, `action`,
  `internalQuery`, `internalMutation`, `internalAction`. For zero-arg
  functions use `args: {}`. The `lint:patterns` check enforces this.
- **Index, don't filter.** Prefer `.withIndex('by_x', q => q.eq('x', val))`
  over `.query('table').filter(...)`. `scripts/check-convex-patterns.sh`
  holds each anti-pattern count to its exact baseline: a new full-scan
  `.filter()` fails, and fixing one means lowering the baseline in the same
  change.
- **Bound `.collect()`.** Use `.take(n)`, pagination
  (`paginationOptsValidator`), or a cached counter for any table that can
  grow unboundedly. If a scan is intentional (e.g. an intrinsically tiny
  table), trail the call with a `// bounded: reason` comment so the lint
  check ignores it.
- **Cache the singleton-org check.** `assertSingletonOrgInvariant` in
  `lib/sessionOrganization.ts` is process-cached after the first hit — do
  not re-implement the check inline in callers. Per-user auth reads (session,
  membership) are reused only within one query invocation
  (`lib/sessionQueryCache.ts`); never cache them across invocations, and
  mutations and actions always read fresh.
- **Use `console.info`/`warn`/`error`, never `console.log`.** Convex's stdout
  pipe to log sinks treats all four equivalently, but the typed level
  signals intent and dodges the `no-console` ratchet.
- **Load-or-404 with `getOrThrow`.** For the ubiquitous
  `const x = await ctx.db.get(id); if (!x) throwNotFound('Label')` pattern, call
  `getOrThrow(ctx, id, 'Label')` from `_utils/errors.ts` instead — it returns
  the non-null `Doc<T>` or throws the same `not_found` `ConvexError`. It is
  structurally typed on `db.get`, so both `QueryCtx` and `MutationCtx` satisfy
  it. Keep hand-rolling `throwNotFound` only where the guard is not a plain
  `get(id)` null check (e.g. `query().unique()` or outcome-based results).
- **Classify failures by type, never by wording.** A failure one backend
  module raises for another to branch on is an `InternalFailure` from
  `_utils/errors.ts`: a kind from the closed per-domain list there, a
  `retryable` flag and a few bounded attributes. The caller switches on
  `internalFailureOf(error)?.kind`, which also reads the failure after the
  runtime rebuilds it on its way out of a nested `ctx.run*` call (a plain
  `Error` subclass loses its class there). An Operation error is read by
  `extractOperationError(error)?.category`. Never put an address, a message
  body or a raw cause into the attributes; `retryable` describes the failure
  and does not replace the retry policy that owns the decision.
  `scripts/check-error-classifiers.sh` (in `bun run lint`) flags
  `message.includes(…)`-style classifiers; only text this codebase does not
  write (platform errors with no code, external provider replies) is listed in
  its baseline.
- **One UTC day.** Day starts, day keys and zero-filled daily series come
  from `lib/clock.ts` (`utcDayStart`, `nextUtcDayStart`, `utcDayKey`,
  `denseDailySeries`, `resolveNow`), which imports nothing. A writer and a
  reader of the same day-bucketed row must use the same key, so never spell
  the day by hand with `setUTCHours(0, 0, 0, 0)`, `toISOString().slice(0, 10)`
  or `.split('T')[0]`; `scripts/check-utc-day.sh` (in `bun run lint`) flags
  those spellings outside `lib/clock.ts` and tests.
- **One HTML-to-text pass.** Turning an HTML body into text for a snippet,
  preview, prompt, search excerpt, scan or text/plain part uses
  `htmlToPlainText` from `@owlat/shared/html` (`{ preserveBreaks: true }` keeps
  paragraphs). It drops script, style, head and comments, decodes named and
  numeric entities, and stays linear on hostile input. The root
  `scripts/check-html-to-text.sh` (in `ci:lint`) flags a private
  `.replace(/<[^>]+>/g, …)` or `.replace(/<[^>]*>/g, …)` strip.
- **Build a union from a literal list with `literalUnion`.** When a vocabulary
  already exists as a list (an `as const` tuple of strings or numbers, a
  `.filter` subset, a plugin-composed catalog, a `Set`), pass it to
  `literalUnion` from `lib/literalUnion.ts`. It infers the closed union with no
  cast and throws at load on an empty list. Never write
  `v.union(...LIST.map((x) => v.literal(x)))` by hand; the check fails on it.
- **Resumable per-mailbox walks share one job lifecycle.** The attachment
  backfill, the body-search backfill and the retroactive filter run keep one
  job row per subject. Their tables spread `mailboxJobFields` from
  `lib/validators/mail.ts`, and their `status`/`start`/`cancel` go through
  `readJob`, `startJob` and `cancelJob` in `mail/_jobLifecycle.ts`. A new walk
  adds its table to that module's `JobKeys` and lookup instead of copying one
  of the three. Authorization, feature floors and what a start schedules stay
  in the calling module.

The `bun run lint:patterns` script (also wired into `bun run lint`) tracks
these against a checked-in baseline.

## Schema

`schema.ts` composes per-domain table modules from `schema/`:

```ts
import { mailTables } from './schema/mail';
import { campaignTables } from './schema/campaigns';

export default defineSchema({
	...mailTables,
	...campaignTables,
	// ...
});
```

Add new tables to the matching `schema/<domain>.ts` file. `defineSchema` does
not accept spread directly, so the index file is the merge point.

When the matching domain module is already at the file-size cap, add a
feature-named `schema/<feature>.ts` sibling exporting its own
`<feature>Tables` object and spread that into `defineSchema` too — for example
`schema/sendAssignments.ts`, split out because `schema/delivery.ts` sits at the
cap. That is the sanctioned escape hatch: the file-size gate has no baseline,
so a capped domain module cannot keep growing.

A domain that has outgrown one file splits into feature siblings that the
domain module composes, so `schema.ts` keeps importing one name. Personal Mail
is the worked example: `schema/mail.ts` is now only

```ts
export const mailTables = {
	...mailboxesTables,
	...mailMessagesTables,
	// ... one spread per schema/mail*.ts sibling
};
```

with the 41 table definitions living in `schema/mailboxes.ts`,
`schema/mailMessages.ts`, `schema/mailThreads.ts` and the rest. Put a new
Postbox table in the sibling that owns its feature, not in `schema/mail.ts`.

### Validators

A validator that a table shares with the functions reading or writing it has
one home, picked by its shape, not by which file has room:

- `lib/literalValidators.ts`: closed literal unions (`bounceTypeValidator`,
  `blockedEmailReasonValidator`, ...).
- `lib/convexValidators.ts`: the cross-domain composites (objects, records)
  and the unions derived from a shared catalog with `literalUnion`.
- `lib/validators/<domain>.ts`: everything owned by one domain
  (`mailContent`, `mailSettings`, `classification`, `deliverability`,
  `contacts`, `mail`, ...). Add a new domain file here rather than a
  `*Validators.ts` beside a feature.

All three are leaves. A `lib/validators/` module may load only
`convex/values`, `@owlat/*`, its siblings and the few leaf modules listed in
`scripts/check-schema-imports.ts` (`lib/literalUnion.ts`,
`lib/literalValidators.ts` and the AI-provider kind tuples). Never define a validator the schema needs inside a module that
holds functions: the schema would load that module, and through it
`_generated/api` or the BetterAuth session read.

`bun run lint:schema-imports` (part of `bun run lint`) enforces this. It
walks the value imports (`import type` is ignored) of `schema.ts` and
`schema/*.ts` and fails when they reach `_generated/api`,
`_generated/server` or `lib/sessionOrganization`, and it fails when a
`lib/validators/` module loads anything outside its leaf set. The schema may
still import leaf catalogs such as `auditActions/catalog`. The same script
keeps `betterAuth/adapter.ts` from loading anything outside `betterAuth/`,
because every session check evaluates that module on a cold start.

It also guards what every module costs to load. The server evaluates a module
with everything it imports, on a cold start and once per module during a deploy,
where one module that takes longer than 4 seconds fails the whole deploy. Two
imports are therefore refused: a value from the `@owlat/shared` index (take it
from its subpath, `@owlat/shared/address`; `import type` from the index is fine),
and a table definition reached from `lib/writeFence.ts` (table names live in
`lib/tableGroups.ts`).

When a function's arguments are most of a table's row, do not retype the
fields. Export the table's field record from its schema file and pass it to
`defineTable`, then derive the arguments from it with the helpers in
`lib/validators/fields.ts`:

```ts
// schema/askEagerness.ts
export const clarificationAskLogFields = { source: ..., createdAt: v.number() };
clarificationAskLog: defineTable(clarificationAskLogFields).index(...),

// inbox/clarificationLog.ts
args: omit(clarificationAskLogFields, ['createdAt']),
```

`pick` and `omit` select fields, and `optionalFields` makes every field
optional for patch-style arguments. A field that differs from its column,
such as an argument that is optional where the column is required, is written
out next to the derived fields (`mail/vacation.ts:upsert`). Only export a
record that a function uses. A nested object or union that a function reuses
on its own gets a name in `lib/validators/<domain>.ts`.

## Schema evolution (post-launch immutability)

Self-hosted deployments update in place. The updater runs `convex deploy`
against the live backend and only then recreates the web, MTA and worker
containers (`apps/updater/src/update.ts`, step 5 before step 8). Every row the
previous release wrote is still there, and for a while the previous release's
clients and workers call the new functions. So any change to data on disk is a
migration, and external consumers (SDKs, webhook receivers) depend on the wire
contract. The operator-facing side of this policy is the "Migrations" section
of `apps/docs/content/en/3.developer/20.platform-operations.md`.

> **Open decision (Marcel): when reset-based development ends.** Owlat is
> pre-1.0, and the maintenance docs still allow a release to "reset specific
> tables" if its release notes say so. No release has been named after which a
> reset stops being an acceptable upgrade path. Until that decision is recorded
> here, treat every release as carrying data that must survive: follow the
> contract below, and reset only where a release's notes say so explicitly.

### Release data compatibility

**Upgrade window.**

- Release N must upgrade a deployment running N-1 (any patch of it) with no
  step beyond what N's migration manifest lists.
- Skipping releases works across additive releases. The update check offers
  only the latest release, so a deployment several releases behind jumps
  straight to it. A release whose migration a later contract step depends on is
  a _stepping stone_: the contract release's notes name it, and a deployment
  that has not completed the stepping stone's migrations installs it first. A
  contract the schema can see fails safe when skipped (the deploy rejects the
  leftover rows and the updater leaves the old stack running). A contract the
  schema cannot see (a JSON blob's shape, a value's meaning) has to check the
  migration record and refuse to run.
- Downgrades: redeploying N-1's functions works only while N has written
  nothing N-1's schema rejects, which in practice ends with the first row that
  carries a field N added. After that, going back means restoring the
  pre-update backup.

**Expand, migrate, contract.** An incompatible change (renaming a field,
changing its type, narrowing a union, making a field required, dropping a field
or table, a new shape for a JSON blob) ships in three steps over at least two
releases:

1. **Expand** (release N). Add the new shape next to the old one: a new optional
   field, a widened union, a bumped `<field>Version`. Readers accept both shapes;
   writers write the new one or both.
2. **Migrate** (release N, after deploy). A migration listed in N's manifest
   rewrites old rows into the new shape, bounded and resumable (below).
3. **Contract** (N+1 or later, once the migration has completed). Stop reading
   and writing the old shape, then remove it from the schema. A field or table
   leaves the schema only after the migration has emptied it.

Expand and contract for the same field never ship in one release.

**Old clients and workers against new functions.** Between `convex-deploy` and
`docker compose up -d`, and for as long as a browser tab or desktop client stays
open, N-1's web app, MTA, workers and desktop clients call N's functions. So in
N:

- public functions, HTTP routes and the internal functions the MTA and workers
  call keep accepting N-1's arguments: new arguments are optional, and no
  argument is removed or narrowed;
- no result field that N-1 reads is removed or changes meaning;
- rows N-1 code keeps writing in the old shape still validate, which the expand
  step guarantees.

Removing an argument, result field or endpoint is itself a contract step for a
later release. This covers internal functions too, because a deploy does not
drain running functions first and the scheduler keeps every job N-1 queued:

- an N-1 ACTION still running when N deploys finishes on N-1's code, but each
  `ctx.runQuery` / `ctx.runMutation` / `ctx.scheduler.runAfter` it makes
  resolves the function path against N;
- a JOB N-1 queued (a retry with backoff, a delay step days out, a chained
  batch) runs N's function under the path and arguments N-1 recorded. A
  scheduled function keeps its path and N-1's arguments for as long as N-1 can
  have queued it; for a delay step that is the longest delay a user can
  configure, so in practice for good;
- rows N-1 wrote mid-protocol (a claim without the lease N added, a Send
  without the idempotency key N added) must be recognized and finished by N,
  not only accepted by its schema.

When N stops calling a function, keep it for a release at its old path with
its old arguments and result shape, delegating to the new code, and list it in
`PREVIOUS_RELEASE_ENTRIES` in `apps/api/scripts/entryWiringPreviousRelease.ts`.
Such a shim must be safe against N's own code running beside it: it must never
repeat a side effect N already performed, nor move state N already moved. Mark
each one, and each N-1-only branch in N's code, with a `remove after release
N+1` comment; the next release deletes them.
Where N-1 can have left work half done (an action killed between two of its
calls), N also ships the sweep that finds it and finishes or ends it, as
`automations/stalledRuns.ts` does for automation runs.

**IMAP wire version.** The functions the IMAP server calls (the `fn` table in
`apps/imap/src/convex.ts`) are a contract with a separately deployed image,
versioned by `IMAP_WIRE_VERSION` and `IMAP_WIRE_MIN_SUPPORTED` in
`@owlat/shared/imapWire`. The IMAP server reports its wire version
at startup and every 5 minutes (`mail/imap/serverRegistry:report`) and serves
only a backend that speaks it. That handshake only covers servers that report
(not v0.6.7 and older), and a running one only at its next report, so the
backend also refuses callers below the minimum itself:
`assertImapWireSupported` in `mail/imap/serverRegistry.ts`, which treats a
caller without `imapWireVersion` as legacy (0). `mail/appPasswords:verify`
calls it for every IMAP login.

- Bump `IMAP_WIRE_VERSION` in the PR that changes the contract: an argument or
  result field of an IMAP-called function is added, removed or changes meaning,
  or the IMAP server starts calling a function the previous backend lacks. The
  expand rules above still apply; the bump records that the step happened.
- A function whose IMAP contract will be contracted takes an optional
  `imapWireVersion` argument, sent by the IMAP server, at least one release
  before the removal (`mail/imap/move:expungeFolder` has it).
- The removal itself is a contract step that raises `IMAP_WIRE_MIN_SUPPORTED`,
  only to a version every IMAP release inside the N-1 window speaks, and calls
  `assertImapWireSupported(args.imapWireVersion)` at the top of the changed
  function, before any side effect. The PR cites the output of
  `npx convex run mail/imap/serverRegistry:status` (its `safeToRaiseMinTo`)
  from a deployment running the window's oldest IMAP release, and the release
  notes tell operators to run it and update the IMAP container before
  updating the backend.

**Worker wire versions.** Every separately deployed worker (the IMAP server,
mail-sync, the MTA, the code-worker) has its own wire version, independent of
the others, in `@owlat/shared/workerWire` (the IMAP entry reads
`@owlat/shared/imapWire`). Each worker reports it at startup and every 5
minutes to `maintenance/workerRegistry`: mail-sync through `:report`, the
code-worker through `:reportCodeWorker` (its proxy allows nothing that could
record another service), the MTA over the signed `/webhooks/mta-worker-report`
route, and the IMAP server's `mail/imap/serverRegistry:report` records there
too. `npx convex run maintenance/workerRegistry:status` and Settings → System &
updates show, per service, which builds reported and the version skew.

- Bump a worker's `current` in the PR that changes its contract, under the same
  rules as the IMAP wire version; the code-worker also keeps its number in
  `apps/code-worker/src/wireVersion.ts` (its image does not ship the shared
  package; a test keeps the two equal).
- A migration that removes or rewrites what a worker below some version still
  reads or writes is a contract step: its manifest entry declares
  `requiresWorkers: { <service>: <version> }`. Nothing starts or resumes it
  (the runner holds it; `beginMigrationRun` throws for the CLI, a cron or any
  other caller of its `run`) while a worker of that service reported a lower
  version within the last 15 minutes, or while the service runs here (it is
  configured, or reported this week) and no live worker has reported the
  version yet (`readWorkerWaits`).
  Workers from before reporting are invisible to this check, so it does not
  replace the N-1 window: it only adds this deployment's own evidence.

**Migration manifest.** A release that needs data work ships a manifest listing,
per migration: its module (`migrations/NNNN_name:run`), whether it must finish
before users are let back in or may run in the background, whether a later
contract depends on it (stepping stone), and a rough cost. The release notes
carry it for operators, in the form the maintenance docs use for the 0044
chat-media migration. Every ledger-backed migration is also listed in
`migrations/manifest.ts` with its release, its dependencies and whether it is a
stepping stone (`__tests__/manifest.test.ts` fails on one that is missing).
Settings → System & updates reads that list with the ledger to show what is
pending and runs it through each migration's own `run` (`migrations/admin.ts`);
the in-app update refuses to start while a stepping stone is unfinished, and a
contract step with `requiresWorkers` waits there until the workers have moved. When a
later release has made a migration moot (its contract removed what the
migration converts), move it to `RETIRED_MIGRATIONS` in that release.

**Durable progress and completion.** A migration records its progress in the
deployment's database, not only in its return value: the cursor of each pass,
counts, when it started and completed, and the release that introduced it. A
contract step and a stepping-stone check read that record. The record is the
migration's row in the `migrationRuns` ledger (`schema/migrationRuns.ts`),
written through `lib/migrationLedger.ts`: `beginMigrationRun` from the `run`
entry point, `recordMigrationPage` in each page's own transaction, and a
generation check (`isCurrentMigrationPage`) so a resume supersedes a chain that
is still queued. `migrations/0053_project_open_commitments.ts` is the worked
example.

**Bounded, resumable backfills.** A migration pages through its table
(`.paginate()` with a cursor, a fixed page size well under the transaction
limits) and does one bounded mutation per page. It never `.collect()`s a table
that grows with customer data. Every page is idempotent, so a re-run after a
crash, timeout or redeploy either continues from the stored cursor or redoes a
page harmlessly. A row the migration cannot map fails loudly with its id rather
than being dropped.

**Recovery.** Operators take a backup before every update (the maintenance docs
require it; the in-app flow does not enforce it yet). A migration is safe to
re-run after an interruption. A migration that fails leaves the deployment on the
expanded schema, which both the old and the new code accept. The release notes
of any release with a manifest say how to roll back: redeploy the old functions
while the downgrade window is open, restore the backup after it closes.

**The guard.** `convex/__tests__/schemaCompat/compat.test.ts` builds rows from
the previous release's table validators (`previousRelease.json`) and fails when
the current schema rejects any of them, and it proves from the two validators'
structure (`containment.ts`, as for function arguments below) that each current
table validator accepts every row the previous one did. It fails on a field made
required, a type changed or narrowed (a string made an id or a literal), a union
narrowed or split so that a combination of members is lost, a field or table
dropped. Refresh the snapshot at each release
(`release:cut` puts the refreshed snapshot in the release commit; see
`docs/RELEASING.md`), never to make a failure go away. A deliberately retired
table goes in the test's `RETIRED_TABLES` in the contract PR, and a retired
field in `RETIRED_FIELDS` (a path such as `questions[].attribution`), with the
migration that emptied it. The guard then checks the previous release's rows
without that field. The deploy is what enforces the precondition: Convex
validates every stored row against the new schema and refuses one that a row
does not match, so a deployment whose migration has not completed keeps its
old release.

The same snapshot carries the previous release's callable surface: the kind,
visibility and argument validator of every public function and of each internal
function a worker addresses by string path (`'mail/imap/fetch:fetchEnvelopes'`
in `apps/imap`, `apps/mail-sync`, `apps/code-worker`, ...). Its companion
`convex/__tests__/schemaCompat/functionArgs.test.ts` proves from the two
validators' structure that each current function accepts every argument object
the previous one did (`containment.ts`; what it cannot prove counts as a
failure), and fails on the function removed or renamed, its kind changed, a
public function made internal, an argument removed or renamed, a new required
argument, an optional one made required, a type changed or narrowed (a string
made an id or a literal), a union narrowed or split so that a combination of
members is lost. A function deliberately removed after its shim release goes in that
test's `RETIRED_FUNCTIONS`, and an argument the previous release no longer
sends in `RETIRED_ARGUMENTS`, in the contract PR.

The guard does not check result shapes (a removed or changed result field), the
arguments of jobs the previous release scheduled on internal functions, HTTP
routes, JSON stored in strings or what values mean, and it is no substitute for
upgrading a real previous-release dataset. The release E2E install does not do
that either: its seeded leg carries over Redis and ClamAV volumes, not Convex
data. The update flow (`scripts/e2e-update-flow.sh`, run before each release is
published and nightly) does: the previous release writes a contact, a sent and a draft
campaign and a queued Send. After the in-app update, those documents, the
campaign's Sends and every document within two id references of them must still
exist with every field they had, deep-equal, and no added soft-delete marker.
Added fields are allowed, except on the queued Send, which must be identical. A
migration that rewrites such a field on purpose lists it in
`DATA_REWRITE_ALLOWLIST` (`scripts/e2e-update-flow-data.sh`), and so does a
release that raises `EMAIL_RENDERER_VERSION`, because the renderer refresh
replaces the `htmlContent` of saved emails. The update flow
checks that rows survive, not what the functions return, and it does not
interrupt a migration.

### Never do these without a version bump

- Rename a field on a production table. Add a new field, dual-write,
  deprecate the old one, then drop after a deprecation window.
- Change a `v.literal()` literal value. Add a new value; migrate writers
  first; deprecate the old value last.
- Narrow a `v.union(...)` — removes a case that existing rows may already
  use, breaking deserialization on read.
- Change the structure of a JSON blob stored as `v.string()` without
  bumping its sibling `<field>Version`.

### Versioning rules

- Every JSON blob in a `v.string()` or `v.any()` field MUST be paired with a
  sibling `<field>Version: v.optional(v.number())` field. Bump the matching
  constant in `lib/constants.ts` when the shape changes; reader code can
  branch on the stored version.
- `webhookDeliveryLogs.payloadVersion` is the contract version for external
  customer-side webhook receivers. Bumping is a breaking change. Document
  the per-version shape in `docs/webhook-payloads.md`.
- `emailTemplates.contentBlockVersion` / `transactionalEmails.contentBlockVersion`
  / `mailDrafts.bodyBlocksVersion` track the `EditorBlock[]` JSON format.
  `packages/email-renderer` must support every historical version, or write
  a one-shot migration when a version is retired. The stored-shape corpus in
  `packages/email-renderer/src/__tests__/storedBlocks/` holds real stored
  documents of each version and their HTML per renderer version; its
  `corpus.ts` has the rules (add fixtures, never edit them; retiring a version
  names its migration in `retired.json`; snapshots change only with an
  `EMAIL_RENDERER_VERSION` bump), and `bun run lint:stored-block-corpus`
  enforces them against the base branch.
- `*.rendererVersion` tracks the renderer engine. Bump when re-rendering
  the same blocks produces materially different HTML — needed when reading
  a `shareLinks` snapshot or rehydrating cached output. The version is
  `EMAIL_RENDERER_VERSION` in `packages/email-renderer/src/version.ts`
  (history there; `CURRENT_RENDERER_VERSION` re-exports it). Every write that
  stores rendered HTML stamps the version that rendered it. Editor saves,
  publishes, duplicates and translation writes render on the server
  (`lib/publishableEmail.ts`) and stamp the current version; the Node rerender
  passes its own, and `lib/rendererVersion.ts` decides what the row records (a
  write that leaves older HTML in the row keeps the older version; unreported
  means 1). A client's `rendererVersion` argument is ignored. Share links
  carry the source's version. A bump needs no migration:
  `emailBlocks/rendererRefresh.ts` re-renders every email stamped with an older
  version once after the deploy, leaving share links and campaign archives as
  they were. It never sets `htmlRenderState.stale`, which would refuse a publish.

### Boolean naming

All boolean fields use the `is*` or `has*` prefix: `isVerified`, `isEnabled`,
`isActive`, `isDefault`, `isPrimary`, `hasAttachments`, `hasOpened`. Domain
enums that happen to spell `'verified'` as a literal value (e.g.
`domains.status='verified'`) are status strings, not booleans, and are exempt.

`scripts/check-boolean-naming.sh` enforces this on `convex/schema/` with two
lists:

- `scripts/boolean-naming-wire-fields.txt` holds fields whose name mirrors an
  external wire vocabulary: the IMAP flags `apps/imap` serves
  (`mailMessages.flagSeen`, ...), `mailFolders.subscribed`, and the MTA's
  warming report (`warmingIpFields.active`). Renaming one is a protocol
  change, so they are not debt. Each group carries its reason; a new line
  needs the same kind of reason.
- `scripts/boolean-naming-baseline.txt` is debt: production fields whose
  rename is an expand → migrate → contract (above). Never add a line. Where a
  field's name is also external (`showUnsubscribe` in co-editing,
  `doubleOptIn` / `requireDoubleOptIn` in the public forms API), the rename
  keeps the external name at that boundary.

### Soft-delete contract

Tables with `deletedAt: v.optional(v.number())`:

- `contacts`, `userProfiles`, `emailSends`, `transactionalSends`
- `campaigns`, `automations`, `emailTemplates` (Recently deleted, below)

Rules:

- User-initiated deletes mark the row (`softDeleteContact` etc.) — never
  hard-delete from a user-facing mutation.
- All list / search / lookup queries MUST filter `deletedAt === undefined`
  (the indexed `.filter((q) => q.eq(q.field('deletedAt'), undefined))`, or
  the `by_deleted_at*` indexes). A contact looked up by email goes through
  `findLiveContactByEmail` in `lib/contactHelpers.ts`: a soft-deleted row
  keeps its email and sorts before the contact that replaced it.
- A daily cron (`cleanupSoftDeletedContacts`) selects rows whose
  `deletedAt < now - 30 days` through an index range and hands each to the
  contact erasure walker (`contacts/erasure/walker.ts`): a persisted
  `contactErasureJobs` row, bounded transactions (row and byte budget) that
  save their phase and cursor, retries with backoff, and `status` /
  `lastError` on the job when it fails. The same sweep restarts stalled and
  failed jobs. The per-table policy lives in `contacts/erasure/relations.ts`,
  the steps in `contacts/erasure/phases.ts`;
  `lib/contactMutations.ts:permanentlyDeleteContactWithRelations` runs those
  steps inline for callers that already batch (organization wipe, sample
  data). Never `.collect()` a contact's children in one transaction on a new
  erasure path — add a phase.

Marketing items (`campaigns`, `automations`, `emailTemplates`) carry the same
stamp plus `deletedBy` (`lib/validators/softDelete.ts`) and appear in the
dashboard's Recently deleted page:

- Delete, restore and the purge belong to each domain's `deletion.ts`
  (`campaigns/`, `automations/`, `emailTemplates/`). A user delete stamps the
  row and keeps its children; restore needs the permission the delete needed,
  whoever deleted it. Both are idempotent: a repeated delete keeps the first
  stamp and moves no counter.
- Every read that serves a user, an API key or the send path treats a deleted
  row as missing: `getLive` / `getLiveOrThrow` / `isLive` from
  `lib/softDelete.ts` for lookups by id, the `by_deleted_at*` indexes (pinned to
  `deletedAt === undefined`) for scans, so a deleted row never uses up a
  `take`/`first` limit that a live row should fill, and `softDelete: true` on
  the listing descriptor, whose filter and facet indexes then lead with
  `deletedAt`. The listing counters count live rows only
  (`lib/listingCounters.ts`), so a delete and a restore move a row out of and
  back into its bucket.
- The lifecycles refuse every transition of a deleted row, and a delete never
  leaves one on the send path: a scheduled campaign is unscheduled first, a
  sending one, an active automation and a template that a scheduled or sending
  campaign uses are refused. The same check (`campaigns/inUse.ts`) guards what
  is deleted for good: a topic, a segment, a contact property and a sending
  domain. A new delete a person can trigger calls it; the workspace deletion
  never does.
- A deleted row is frozen: nothing rewrites it while it waits (saved-block
  propagation passes a deleted template by; restore catches up its links), and
  what hangs off it is not readable either: a public query keyed by the row or
  by one of its children (a template's history, a campaign's report and sends,
  an automation's runs and step analytics) checks the parent with `getLive`
  first and answers as for an unknown id. The source guard in
  `__tests__/marketingSoftDeleteReads.integration.test.ts` lists every such
  query and fails when a new one has no probe.
- The daily `marketing/recentlyDeleted.ts:purgeExpired` removes rows deleted
  more than 30 days ago through each domain's purge, within one row and byte
  budget per transaction shared by all three kinds, and reschedules itself
  while a backlog remains. A row whose children outrun the budget gets
  `purgeStartedAt` and is resumed next time; restore refuses such a row.

### Polymorphic foreign keys

When a table can reference one of multiple parents (e.g. `shareLinks` →
`emailTemplate | transactionalEmail`), include a `<name>Type` discriminator
literal union alongside the optional id fields. Mutations enforce the xor
invariant at insert time: exactly one id must be set, matching the
discriminator. See `shareLinks.targetType` and `blockedEmails.sourceType`.

### Denormalized & snapshot fields

- Snapshot fields (captured at an event, never updated) are marked with
  a `// SNAPSHOT —` comment in the schema. Examples: `emailSends.contactEmail`,
  `emailSends.contactFirstName`, `emailSends.contactLastName` — they record
  what we sent, not the contact's current state. Touching them post-send is
  a corruption bug.
- Aggregated fields (a cache of what other rows already record) are marked
  with `// AGGREGATED [<id>] —`, where `<id>` is the field's entry in
  `maintenance/derivedFields/registry.ts`. Examples: `campaigns.statsSent` etc.
  Update only via the dedicated aggregator — for campaign send stats this is
  the Send lifecycle's effect system (`campaign_stats_sent` /
  `campaign_stats_failed` etc. in `delivery/sendLifecycle.ts`); never write
  these from a user-facing mutation. Track freshness with
  `statsUpdatedAt`/`cachedCountUpdatedAt`.
- A field may only be marked `AGGREGATED` if it is registered with a
  `recompute(ctx, parent, budget)` adapter (`maintenance/derivedFields/adapters.ts`)
  that recounts one parent from its source rows within a row and byte budget.
  The hourly `derived fields: sample drift` cron
  (`maintenance/derivedFields/sampler.ts`) visits a few parents per field in
  turn, logs a difference once as `derived_field.drift` and repairs it in the
  same transaction as the recount. A recount that would outrun its budget, or
  whose source is incomplete (rows aged out, a rebuild not finished), writes
  nothing. A lifetime total whose source rows may be removed uses the
  `raise_only` policy: the cache is raised to the recount, never lowered.
- A tally or event stamp that is the only record of what it counts (each
  saved-reply use, each SMTP response) is marked `// COUNTER [<id>] —` and
  registered with the reason nothing can recompute it. It is not sampled.
  Moving a field from `AGGREGATED` to `COUNTER` needs that reason; a field
  that other rows do record stays `AGGREGATED`, label or no label.
- `__tests__/derivedFieldRegistry.test.ts` fails on a label without a
  registered id, an id under the other label, a label that does not sit on the
  fields its entry names (including shared validator spreads), or an entry
  whose fields are not in the schema.

### Cascade contracts

Parent tables document their cascade-on-delete contract in the schema header
comment (see `schema/contacts.ts`). Permanent-delete helpers in
`lib/contactMutations.ts` are the only place that performs the cascade —
mutation code calls the helper rather than handling children inline.

For contacts the contract is data: `contacts/erasure/relations.ts` declares
`delete`, `unlink` or `retain` (with the reason) for every field that
references a contact, and for every field that references a row the erasure
deletes (an automation run's step runs, a thread's messages, …). A new
`v.id('contacts')` field, or a new reference to one of those tables, fails
`__tests__/contactErasureRelations.test.ts` until it declares a policy. Never
null a `contactId` whose absence carries meaning — on `clarificationMemory` an
absent contact is the org-wide scope, so a contact-scoped answer is deleted,
not unlinked. Organization-wide knowledge that an admin promoted before the
erasure no longer references the contact and is retained.

A contact merge has the same contract on the other side:
`lib/contactMutations.ts` repoints, dedupes with a routine, or excludes (with
the reason) every contact reference, and
`__tests__/contactMergeRelations.test.ts` fails on one it does not handle.

**A new contact id must be `v.id('contacts')`.** Both gates find those by
walking the schema. They also catch a plain string that names itself
(`contactId`, `contactIds`, or `<x>Id` next to an `<x>Type: 'contact'`
discriminator), but no rule can see an arbitrarily named string or a
plain-string record key. If a contact id has to be a string, declare it in
`lib/contactStringReferences.ts`, and the gates will then require its merge
handling, its erasure policy and a fixture row like any other reference.

### Audit logging

Use `recordAuditLog` from `lib/auditLog.ts`. Never call
`ctx.db.insert('auditLogs', ...)` directly — the helper is the only place
the action/resource literal union is validated against the schema. Every
state-changing mutation on a primary table (campaigns, contacts, topics,
emailTemplates, automations, segments, settings, apiKeys, webhooks,
domains, blocklist) should emit an audit log. See
`docs/audit-log-actions.md` for the action catalog and expected
`details` / `detailsBlob` shapes.

### Embeddings

Every embedding-bearing row (`knowledgeEntries`, `semanticFiles`) MUST
record `embeddingModel: v.string()` and `embeddingGeneratedAt: v.number()`.
Switching models or bumping the model version triggers a re-embed —
the timestamp gates which rows are stale.

## Public write input sizes

All public mutation/action builders in `lib/authedFunctions.ts` reject strings
longer than 1,048,576 UTF-16 code units before the handler runs. The guard visits
nested arrays, object values and dynamic keys, including `v.any()` payloads.
Authenticated builders retain their authentication/role floor before this check.
Internal functions and storage bytes are outside this public text-input policy.

This compatibility ceiling is a backstop, not a suitable limit for every field.
Use `validateStringLength` and `STRING_LIMITS` for tighter domain limits (names,
filenames, addresses, descriptions, tags and questions). Validate bulk entries
before side effects. Length failures use the `invalid_input` operation category.
Store large file content in storage rather than embedding it in text arguments.
