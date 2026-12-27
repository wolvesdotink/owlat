# Development

How to get a working local Owlat for one checkout, find its ports and data,
and stop exactly what you started. Every command here has been run against
the scripts it describes. For the architecture and the hosted-deployment
setup, see the [developer guide](https://docs.owlat.app/developer/).

## Prerequisites

- Bun (the version in `package.json` → `packageManager`).
- Docker with Compose v2. The stack runs the Convex backend and Redis in
  containers; nothing else needs Docker.
- On Windows, WSL2 (see [CONTRIBUTING.md](../../CONTRIBUTING.md#developing-on-windows)).

## A fresh checkout or worktree

```sh
bun run setup:worktree
```

`scripts/setup-worktree.ts` does three things and is safe to run again:

1. Links `.env` and `.env.local` from the main checkout when this worktree has
   none. A real file in the worktree is never replaced. Run in the main
   checkout itself, it links nothing.
2. `bun install --frozen-lockfile`. A stale lockfile fails setup; it is never
   rewritten.
3. Builds the workspace packages the web app imports from `dist/`
   (`turbo run build --filter=@owlat/web^...`, which includes the plugin and
   provider kits). Without them `nuxt dev` never becomes ready.

T3 Code runs it when it creates a worktree (`t3.json`). Progress is visible in
`.owlat-dev/`:

| Marker          | Meaning                                                             |
| --------------- | ------------------------------------------------------------------- |
| `setup-running` | Setup is working. Holds `<pid>-<run id>`. Do not run `bun install`. |
| `setup-done`    | Finished.                                                           |
| `setup-failed`  | Failed or cancelled; the file says why (with the output tail).      |

A second run while one is in progress prints `setup is already running (…)`
and leaves it alone. A marker left by a process that died is taken over by the
next run; when several runs find the same dead marker, one takes it over and
the others stand down. A run removes `setup-running` only while it still holds
its own run id. If a run was killed in the middle of a takeover, the next one
stops and names a `setup-takeover-*` file to delete.

## The local stack

```sh
bun run dev:stack
```

In order, it:

1. Prints the ports this checkout uses (see [Ports](#ports)).
2. Starts the Convex backend and Redis with `docker/dev-stack.compose.yml` in
   a Compose project of their own (`owlat-dev-<dir>-<hash>`).
3. Reads the admin key from the backend and writes it into the stage's
   `.env.local` (see [State](#state)).
4. Sets the deployment variables the app needs: `SITE_URL` and
   `ALLOWED_ORIGINS` (the web origin), `BETTER_AUTH_SECRET`,
   `INSTANCE_SECRET`, `UNSUBSCRIBE_SECRET` (signs the recipient links) and
   `OWLAT_DEV_MODE=true`. Variables you set yourself
   (provider keys and the like) are left alone.
5. Pushes the functions once (`convex dev --once`). The first push on a new
   volume takes one to two minutes; later ones take seconds. A failed push
   stops here: nothing is seeded and Nuxt does not start.
6. Seeds demo data with `bun run dev:seed` unless `--no-seed` is given.
7. Runs the Convex watcher and `nuxt dev` in the foreground, with output
   prefixed `[convex]` and `[web]`. Nuxt gets the deployment's
   `INSTANCE_SECRET`, so file uploads and the updater-facing server routes
   work without exporting it yourself; a value in your shell or a `.env` file
   does not replace it. Editing anything under `apps/api/convex` re-syncs the
   stage (`[stage] 1 copied, 0 removed`) and the watcher pushes. With
   `--no-web` only the watcher runs, and the run prints the variables a Nuxt
   you start yourself needs: the desktop app's `tauri dev` uses that as its
   backend ([apps/desktop/README.md](../../apps/desktop/README.md#develop)).

Sign in at the printed web URL as `dev@example.com` / `devpassword12345`
(owner), or `taylor@example.com` (admin) and `jordan@example.com` (member)
with the same password.

### Why functions are pushed from a stage

The Convex CLI pushes every single-dot `.ts` file under `convex/` as a
function module, including test helpers in `__tests__` (`import.meta.glob`,
`node:fs` fixtures). Pushing `apps/api` directly fails on them. The stack
mirrors `apps/api/package.json` and `apps/api/convex` without any `__tests__`
directory into `.owlat-dev/api` and pushes from there, which is what the
deploy image does too (`docker/convex-deploy.Dockerfile`). The watcher runs
with codegen off, so a push never rewrites the committed `_generated/`.

### Regenerating `convex/_generated`

After adding, renaming or removing a function module, run
`bun run --cwd apps/api codegen` and commit what changes under
`apps/api/convex/_generated` and `apps/api/convex/betterAuth/_generated`.
Never edit those files by hand.

The Convex CLI cannot generate offline: it bundles the modules and sends them
to a backend as a push it never finishes, to learn the component APIs. So the
command (`bun run dev:stack codegen`, then a typecheck) starts this checkout's
stack containers if they are not running, runs `convex codegen` in the stage,
and copies the output back. It only talks to this checkout's local backend,
never to a deployment `apps/api` or your shell selects, and it works with the
foreground stack running, stopped or started with `--no-web`. The containers
keep running afterwards; `bun run dev:stack down` stops them.

`bun run --cwd apps/api lint` checks without a backend that `api.d.ts` lists
exactly the modules the CLI would. `fullApi` is split into one
`ApiFromModules` per top-level directory: a single map over all ~1,900 modules
exceeds TypeScript's relation budget and turns `api` and `internal` into
`never`. For the same reason every deploy runs with `--codegen disable` and
typechecks the committed declaration.

### Ports

Every port is a base port plus one offset per checkout:

| Service            | Base | Started by the stack |
| ------------------ | ---- | -------------------- |
| Web (`nuxt dev`)   | 3000 | yes                  |
| Convex             | 3210 | yes                  |
| Convex site (HTTP) | 3211 | yes                  |
| Redis              | 6379 | yes                  |
| MTA                | 3100 | no, reserved         |
| Mail sync          | 3200 | no, reserved         |

- The main checkout uses offset 0, so its ports match `.env.example`.
- A linked worktree hashes its path into an offset between 10000 and about
  26000 in steps of 13. The step keeps two worktrees from ever putting
  different services on the same port; only two paths that hash to the same
  slot collide.
- `OWLAT_PORT_OFFSET=<n>` overrides both (0 included).

```sh
bun run dev:stack ports
```

```text
Compose project  owlat-dev-<dir>-<hash>
Port offset      15005 (hash of the worktree path (slot 385))
Web              http://localhost:18005
Convex           http://127.0.0.1:18215
Convex site      http://127.0.0.1:18216
Redis            redis://127.0.0.1:21384
MTA (by hand)    PORT=18105
Mail sync (hand) MAIL_SYNC_PORT=18205
```

Before binding, `dev:stack` checks that the web port and the container ports
are free (ports held by this checkout's own running containers are fine). A
taken port stops it with the offset to try next:

```text
✗ Already in use: web port 18005.
Another checkout may have hashed to the same ports, or another server is running there.
Pick a different offset, for example: OWLAT_PORT_OFFSET=15018 bun run dev:stack
```

The Nuxt dev server gets `PORT`, `NUXT_PUBLIC_SITE_URL`,
`NUXT_PUBLIC_CONVEX_URL` and `NUXT_PUBLIC_CONVEX_SITE_URL` from the stack.
Process environment wins over the repository `.env` files, so a `.env` that
points at a hosted deployment does not leak in.

Inside the container the backend listens on the same port numbers as on the
host: actions call back into the backend through its public origin, which has
to resolve in the container too.

### State

Everything a stack writes lives in `.owlat-dev/` (gitignored):

| Path             | Contents                                                    |
| ---------------- | ----------------------------------------------------------- |
| `secrets.json`   | Instance, auth and unsubscribe secrets, Redis password.     |
| `compose.env`    | Ports and secrets for Compose interpolation (mode 0600).    |
| `api/`           | The stage: `package.json` and `convex/` without tests.      |
| `api/.env.local` | `CONVEX_SELF_HOSTED_URL`, the admin key, `CONVEX_SITE_URL`. |
| `setup-*`        | Setup markers (see above).                                  |

The data itself is in two named volumes of the Compose project,
`<project>_convex-data` and `<project>_redis-data`. The repository `.env` and
`.env.local` are never written, so a worktree that links them from the main
checkout does not hand its ports or credentials to anyone else.

To run the Convex CLI against this checkout's backend, run it from the stage:

```sh
cd .owlat-dev/api
../../node_modules/.bin/convex data emailSends --limit 1
../../node_modules/.bin/convex logs --history 5 --success
```

## Seeding

`dev:stack` seeds on every start; the seed is idempotent, so existing rows are
reported as skipped. To seed by hand or reset the demo data:

```sh
bun run dev:seed            # owner, teammates, demo content (idempotent)
bun run dev:seed --reset    # delete seed-tagged demo rows, then reseed
bun run dev:seed --wipe     # POST /dev/reset: blank instance, then seed
bun run dev:stack --no-seed # start without seeding
```

`dev:seed` targets the same deployment as the stack for both its Convex CLI
calls and its HTTP requests: the stage `.env.local` when it exists, otherwise
whatever `apps/api` selects. It refuses any site URL that is not localhost.

Besides healthy data, the seed holds one of each state a report or a runs
panel shows, so a UI pull request does not have to add the rows by hand:

- **Failed and bounced sends.** The sent "Summer Sale 2026" campaign has a
  send that failed before it went out (`INVALID_RECIPIENT`) and one the
  receiver soft-bounced (mailbox full), next to delivered, opened and clicked
  ones. The campaign's counters agree with its sends.
- **Automation runs.** "Promo on signup" has a run whose email step failed and
  a run whose email step is waiting for the sending setup (no default
  sender, the first fault a fresh stack has), so its runs panel and the
  automations list's last-7-days column show both. The waiting step is live:
  the re-check cron runs it again every few minutes, and its wait gives up a
  day after seeding, when it fails like any other. `--reset` reseeds both.
- **A connected mailbox.** The owner has `dev.demo@example.net`, an external
  (IMAP/SMTP) mailbox shown as connected. It holds no credential, its hosts
  are on example domains, and mail-sync is never handed it.

A fresh stack has Automations and the Email client off: turn them on under
Settings > Features to see the runs panel and the Postbox.

A suspended instance is a switch rather than seed data, because it blocks
sending in every capture:

```sh
bun run dev:seed --suspend  # suspend sending: Delivery health and the home banner show it
bun run dev:seed --resume   # allow sending again
```

Every `dev:seed` run ends by printing whether the instance may send. The switch
goes through the platform admin's override, so it raises the same notices and
alerts as a real suspension. `--reset` leaves it as it is; `--wipe` clears it.

## The E2E suite

The Playwright suite seeds its own owner, so it needs a blank backend, not one
with demo data:

```sh
bun run dev:stack down --volumes       # deletes this checkout's stack data
bun run dev:stack up --backend-only    # Convex only: push the functions once, then exit
bun run --cwd apps/web test:e2e        # takes Playwright's arguments
bun run dev:stack down --volumes
```

`test:e2e` starts Nuxt itself on this checkout's web port. It stops with an
error when the backend dies while the suite runs. CI does the same
(`.github/workflows/e2e.yml`), with a production build instead of `nuxt dev`;
`CI=1` does that locally. After changing functions, run
`up --backend-only` again: nothing watches them.

## Screenshots for a UI pull request

A PR that changes the UI carries before/after screenshots. `bun run capture`
takes them from the running stack: it signs in through the login form (as the
seeded owner unless told otherwise) and screenshots named surfaces or any
route in system Chrome (Playwright's Chromium if Chrome is missing). Start the
stack and leave it running, then:

```sh
bun run capture --list                        # the named surfaces
bun run capture before --surface postbox,contacts
# ...make the change...
bun run capture after --surface postbox,contacts
```

`bun run capture --help` lists every option. The shots a UI change usually
needs:

```sh
# a German page, as the seeded member
bun run capture before --out ~/.cache/owlat-captures/files-de \
  --locale de --as member --path /dashboard/files
# the login page, signed out
bun run capture before --out ~/.cache/owlat-captures/login --signed-out --path /auth/login
# a dialog: open it, type into it, then shoot
bun run capture before --path /dashboard/audience/topics --name new-topic \
  --click 'role=button[name="New topic"]' \
  --fill 'role=textbox[name="Name"]=Release notes' \
  --wait-for 'role=dialog'
```

- **Surfaces.** Each one reaches a seeded page the way a person would (the
  shared Team inbox with a message open, a contact, the sent campaign's
  report, the draft campaign's editor, ...) and waits for its seeded content.
  They find their controls by English text and need a signed-in account, so a
  German or signed-out pair uses `--path`.
- **Routes.** `--path /dashboard/admin/team` captures any route as
  `path-<route>`. The options after a `--path`, up to the next one, belong to
  it and run in order once the route has loaded: `--click <selector>`,
  `--fill <selector>=<value>`, `--press <key>` and `--wait-for <selector>`. A
  selector is a Playwright selector: `role=button[name="Save"]` finds a control
  by role and its whole accessible name, `name=/verify now/i` by part of it,
  `#some-card >> role=button[name="Save"]` looks only inside an element, and
  CSS works too. It must match exactly one element; a step that matches none
  or several fails and says so. `--name <name>` calls the shot `path-<name>`, so one route can be
  captured with and without its dialog open. After steps, focus stays where
  they left it.
- **Accounts and language.** `--as owner|admin|member` signs in as one of the
  seeded accounts (`dev@example.com`, `taylor@example.com`,
  `jordan@example.com`, all with `devpassword12345`), `--signed-out` does not
  sign in at all. `--locale de` switches the whole UI the way the language
  picker does, through the `owlat-locale` cookie, and gives the browser the
  same language for dates and numbers.
- **Output.** `<label>-<shot>.png` in `~/.cache/owlat-captures/<checkout>/`,
  or `--out <dir>`. A directory inside the checkout is refused, also through a
  symlink. Nothing is written unless every shot succeeded, so a failed sign-in,
  a missing fixture or a page that never finished loading never leaves a PNG
  behind. An existing capture is never replaced without `--force`.
- **Pairs.** The first run in a directory records the theme
  (`--theme light|dark`), the viewport (`--viewport 1440x900`), `--full-page`,
  the language, the account, the app's clock and the steps of each `--path`
  shot in `capture.json`. Later runs reuse them, so relative times such as
  "5m ago" match and `after` takes the same steps as `before` without
  repeating them; a flag that disagrees is refused. Use a new `--out` for a new
  pair.
- **Settling.** A shot is taken once the page shows no loading placeholder and
  its DOM has stopped changing. A page that keeps changing for five seconds
  after loading (a live countdown, a ticking clock) has its timers frozen for
  that shot, so it can settle; anything else that keeps changing it still has
  to stop.
- **Target.** The app URL follows this checkout's ports, so run it with the
  same `OWLAT_PORT_OFFSET` as `dev:stack`. `--url http://localhost:<port>`
  points it at another local app; remote hosts are refused.
  `OWLAT_CAPTURE_EMAIL` and `OWLAT_CAPTURE_PASSWORD` replace the owner's
  credentials, for an owner the seed did not create.
- **Postbox.** The `postbox` surfaces need the Email client feature, which a
  fresh stack has off: turn it on once under Settings > Features. The
  "Services out of sync" banner there does not matter for the dev stack.

Capturing changes a few things in the local data, the same way a person
clicking through would: the first run marks the welcome screen as seen,
`postbox` opens a message (which marks it read) and both postbox surfaces save
the inbox view they show (`--list` says which surface changes what). Those
surfaces always run before the others, so when both labels of a pair name the
same surfaces, every shot of the "before" sees the same state as the "after",
also on freshly seeded data.

Take "before" before you edit: once the change is in the working tree the
original state is gone. The mock-Convex screenshot harness some contributors
keep locally is a different tool and stays out of the repository.

## Stopping what you started

| You want to                                | Run                                                   |
| ------------------------------------------ | ----------------------------------------------------- |
| Stop Nuxt and the watcher                  | Ctrl-C in the `dev:stack` terminal                    |
| Stop this checkout's containers, keep data | `bun run dev:stack down`                              |
| Delete this checkout's data as well        | `bun run dev:stack down --volumes`                    |
| List the data of removed checkouts         | `bun run dev:stack prune` (`--yes` deletes it)        |
| See what is running                        | `bun run dev:stack status`                            |
| Read the container logs                    | `bun run dev:stack logs [convex \| redis] [--follow]` |

Ctrl-C stops only the processes `dev:stack` started (each runs in its own
process group) and returns once those groups are empty, including anything a
process left behind when it exited. The containers keep running so the next start skips the cold
boot; `down` stops them. Every command except `prune` acts on this checkout's
Compose project only. Never stop another checkout's stack by name pattern, and never
`docker system|volume prune` on a shared machine.

Removing a worktree leaves its stack's volumes behind, about 130 MB for each
checkout. `prune` lists the volumes whose checkout is not in `git worktree list`
and that no container uses. It cannot see a second clone of the repository on
the same machine, so read the list before you add `--yes`. To avoid the
leftovers, run `bun run dev:stack down --volumes` before you remove a worktree.

Starting again after `down` keeps the data: the next start reports the owner
account as already present and the demo rows as skipped.

## `bun run dev` and `bun run dev:api`

Both print a pointer to `bun run dev:stack` and exit 1. Running `convex dev`
directly in `apps/api` bundles the functions on your machine for the push, so
it hits the test-helper problem described above whichever deployment `.env` and
`apps/api/.env.local` select. `bun run dev:web` still runs Nuxt alone against
the deployment `.env` selects.

## Troubleshooting

- **A port is taken.** Use the `OWLAT_PORT_OFFSET` the error suggests, or stop
  whatever holds the port if it is yours.
- **The first push fails.** Read the `convex dev --once` output above the
  error. The containers keep running; fix the code and start again.
- **`nuxt dev` never becomes ready.** The web dependencies are not built: run
  `bun run setup:worktree` (or check `.owlat-dev/setup-failed`).
- **Start from scratch.** `bun run dev:stack down --volumes`, then
  `bun run dev:stack`. Secrets in `.owlat-dev/secrets.json` are reused.

For logs, metrics and following one send through the system, see
[observability.md](./observability.md).
