# Claude Code Instructions

## Ways to hurt yourself

Several agents and dev servers usually share one machine, one Docker daemon and
one git object store. Each of these has cost a run before:

1. **Killing by pattern.** Never `pkill -f`, `pgrep <pattern> | xargs kill`,
   or kill a PID you found by matching a name, path or worktree string. Your
   own agent's command line contains the worktree path, and other worktrees run
   the same scripts. Kill only a PID you captured when you started the
   process, or the owner of your port from `ss -H -ltnp` after confirming
   `/proc/<pid>/cwd` is your worktree.
2. **Running the updater against the host Docker daemon.** Never run
   `scripts/e2e-update-flow.sh`, the updater, or
   `docker system|image|volume prune` on the machine's own daemon. The script
   names its compose project `owlat`, like a production install, and ends with
   `docker compose down -v`. The updater's reclaim step prunes every dangling
   image and the unused images of the stack's repositories, whoever pulled
   them. Run the update flow inside a `docker:dind` container
   (`scripts/e2e-update-flow-dind.sh` does that), or leave it to
   `update-flow.yml` in CI.
3. **Formatting or staging the whole tree.** Never bare `npx oxfmt` or
   `bunx oxfmt` (both ignore `oxfmtrc.json` or fetch another version), and
   never `bun run ox:fmt` followed by `git add -A`. The repo predates its
   formatter config, so a whole-tree run rewrites several hundred files you did
   not touch. Format the files you changed with
   `./node_modules/.bin/oxfmt --config oxfmtrc.json <paths>`, check with
   `bun run lint:format`, and stage paths by name.
4. **Throwing away someone else's work.** Never `git checkout -- <file>`,
   `git restore` or `git reset --hard` a file you did not change. In a shared
   checkout it may hold another session's uncommitted edits. Never bare
   `git stash` / `git stash pop` either, because every worktree of the
   repository shares one stash stack. Set work aside with a WIP commit.
5. **Filling `/tmp`.** On many dev hosts `/tmp` is a RAM-backed tmpfs with a
   quota. Builds, Playwright traces, Docker contexts and second checkouts fill
   it. Writes then fail with `ENOSPC` or `EDQUOT`, and the files take memory
   from everything else. Point `TMPDIR` and scratch files at disk (for example
   under `~/.cache/`), and add a second worktree next to this one, not in
   `/tmp`.
6. **Trusting `ci:lint` for types.** `bun run ci:lint`
   (`scripts/ci-gate.sh lint`) runs no typecheck, so a green lint gate says
   nothing about types. Run the touched workspace's `typecheck` script, or
   `bun run ci:typecheck`.
7. **Running out of memory.** The web `typecheck` (vue-tsc) peaks at about
   8 GB when it checks everything, and at 3.5 to 4.6 GB when it can reuse the
   last run. Full vitest suites take several gigabytes too, and the API
   typecheck takes about 3 GB for half a minute (`HEAVY_MB=3500`). Start each
   of them through the machine-wide queue: `bun run heavy -- <command>`. It
   waits for a slot and for free memory, then runs the command and ends with its
   exit code (75 means it gave up waiting). `HEAVY_MB=9000` asks for more room,
   for example for the web typecheck. `check:changed` queues its own heavy
   steps. Don't write a lock of
   your own: two queues that don't know each other don't limit anything.
8. **Reading a pass that isn't one.** The exit code you see has to be the
   check's own. `check | tail` and `check > log; tail log` both end with tail's
   0, also in the background, when the check failed or was killed. Write
   `check > log 2>&1; code=$?; tail -40 log; exit $code`. A check that was
   killed (137), gave up waiting (75) or printed no summary did not pass: say so
   and run it again before you open or merge anything on it.

## Worktrees and the local stack

A new worktree is set up by `bun run setup:worktree` (T3 Code starts it
through `t3.json`). Check `.owlat-dev/` before installing or building
anything: while `setup-running` exists (it starts with the PID), setup is still
installing, so wait for `setup-done`. On `setup-failed`, read the file, fix
the cause and run `bun run setup:worktree` again. Never start your own
`bun install` while setup runs.

`bun run dev:stack` boots a complete local Owlat for this checkout: Convex and
Redis in containers, the functions pushed, demo data seeded, Nuxt and the
Convex watcher in the foreground. Ports derive from the worktree path, so
parallel checkouts do not collide; `bun run dev:stack ports` prints them.
Stop only your own stack: Ctrl-C, then `bun run dev:stack down`.
[`docs/operations/development.md`](docs/operations/development.md) has the
details.

## Testing

While you work, run `bun run check:changed`. It runs what CI's fast checks would
run for your change and nothing else: format, lint, the affected typechecks, the
root gates whose inputs changed, and the tests related to the changed files. Add
`-- --dry-run` to see the plan first.

A pass is not CI's answer. The run ends with a `NOT CHECKED` list when your
change can still fail something it leaves out (the bundle budgets, the component
tests in Chrome). Run what it lists before you push, or name it under
Verification in the PR as not checked. Check against the `main` you will merge
into: `git fetch`, and rebase first when `main` changed files you changed too.

Leave the full `apps/web` and `apps/api` suites and `bun run ci:verify` to CI,
which runs them for every pull request that affects them. One of them takes
several gigabytes for minutes, so on a shared machine two or three at once end
in the kernel's out-of-memory killer. Run one locally only to reproduce a CI
failure that the single test file does not show.

All packages use **vitest**, not bun's built-in test runner. To run single files:

```sh
(cd apps/web && npx vitest run app/components/__tests__/foo.test.ts)
```

The parentheses keep your shell at the root, where the next command expects it.

Do **not** use `bun test` — it skips the vitest setup file that polyfills Nuxt auto-imports (`ref`, `computed`, etc.) and will produce false failures.

`npx vitest related <file>` and `npx vitest --changed` narrow a run to what
imports a file. Don't use either in `apps/api`: its tests glob every Convex
module, so one backend file selects most of the suite and the run goes out of
memory. Name the test files there, or let `check:changed` pick them.

`bun run ci:test` runs every suite through turbo. Results are cached and
dependency-aware (via the `transit` node in `turbo.json`), so an unchanged
package replays instantly, but a change in `packages/shared` re-runs nearly all
of them.

CI mirrors this: pull requests run only the workspaces Turborepo reports as
affected (`scripts/ci-select-affected.sh`); pushes, the nightly schedule and
manual dispatch run the full matrix as a safety valve. Small suites share two
bounded jobs; web/API coverage uses three/four identified shards and merged
threshold checks. Releases reuse full main CI only for the exact commit and
verified run/attempt evidence, or invoke the same full graph as a fallback.

## Verifying

The proof a change needs depends on what it changes:

- **Logic, data, state, auth and protocol bugs** get a failing test first: the
  fewest tests that fail on `main` for that reason, in the module's existing
  test file. Then the fix. The PR says the test failed before the fix.
- **Purely visual bugs** (spacing, colour, alignment, a layout shift) get
  before/after screenshots as their proof (see [Pull requests](#pull-requests))
  and no test. Don't add a UI test for a nitpick, and don't ask for one in
  review when a capture already shows the fix.
- **Backend behaviour with no visible surface** ships focused tests for that
  behaviour, plus the command output when a run shows something a test can't.

A change to the web app, or to a package it imports (`shared`, `ui`,
`email-builder`, `email-renderer`), can fail the bundle budgets, which only CI's
Docker Build (web) job checks. Run `bun run ci:bundle` before pushing it
([CONTRIBUTING.md](CONTRIBUTING.md#web-bundle-budgets)).

Tests are deterministic. **A test that needs a timeout to pass is wrong.**

- Don't sleep on the real clock (`setTimeout` in a promise, `timers/promises`,
  a `sleep`/`delay` helper). Await the thing that marks the milestone: the
  promise, the emitted event, the socket's `data` or `close` event, the drained
  queue. Timer logic runs under `vi.useFakeTimers()` and
  `vi.advanceTimersByTimeAsync()`. Protocol fixtures that need real sockets
  (MTA, IMAP, SMTP, mail-sync) still await a socket event, not a delay.
- Don't measure elapsed time. No `performance.now()`, and no `Date.now()`
  stored and subtracted later; assert on events and counts. Fixture timestamps
  such as `createdAt: Date.now()` are fine, and time-dependent logic pins the
  clock with `vi.setSystemTime()`.
- Scaling tests count work (loop iterations, regex calls, queries) and assert
  that it grows linearly with input size. Wall-clock ratios belong in
  `bun run perf:bench`, outside CI's test step.
- No polling loops (`while (!done) await tick()`, deadline loops). Await the
  event itself; for a DOM update, `await nextTick()` or `vi.waitFor()`.
- No numeric per-test timeouts. A suite with a large fixed setup cost takes its
  budget from the shared constants in `vitest.timeouts.ts`. Don't add `retry`
  to a config or a test: flaky tests are fixed, not retried.
- `it.skip` and `it.todo` need a tracking issue on the line above:
  `// quarantine: #1234 <why>`. `skipIf`/`runIf` on an environment condition
  (a missing binary, a platform) need no comment.

These points are the policy behind the `owlat/` test lint rules. If one fires,
this section is the reason. `owlat/no-real-time-wait-in-tests` flags sleeps,
`owlat/no-wall-clock-in-tests` elapsed-time measurement,
`owlat/no-polling-loop-in-tests` polling loops, and
`owlat/no-test-timeout-or-unreasoned-skip` per-test timeouts and skips without a
quarantine comment. A rule that `oxlintrc.json` does not enable yet does not
make its practice optional.

## Convex backend

File layout, naming, and permission rules for `apps/api/convex/` are documented
in [`apps/api/convex/CONVENTIONS.md`](apps/api/convex/CONVENTIONS.md). Read it
before adding new files, splitting existing ones, or touching mutation auth.

Environment variables in the Convex backend must go through `lib/env.ts` —
direct `process.env.*` reads outside that module are blocked by
`bun run --cwd apps/api lint:env` (part of that workspace's `lint` script).

## Hit every surface

The most common review finding here is a change that works on the path you
tested and is missing everywhere else. Before calling work done, walk this list
and name the entries that applied under "Surfaces touched" in the PR:

- **Every caller and every copy.** Before you edit, search the repository for
  the function you change and for the old value or wording, as a digit and as a
  word. Fix the other callers that have the same bug. A limit or a rule usually
  also stands in a second constant, an error message, both locale files, both
  docs languages and the OpenAPI document.
- **Entry points.** A behaviour reachable from a page is usually also reachable
  from the command palette (`apps/web/app/lib/commandPaletteRegistry.ts`), a
  keyboard shortcut (`apps/web/app/utils/shortcutCatalog.ts`) and settings.
  Fixing one entry point is not fixing the feature.
- **Web and desktop.** The desktop app (Tauri) ships the web app as a static
  SPA (`generate:desktop`, so no Nitro server routes) and reaches Rust through
  `invoke()`. Command names must match
  `apps/desktop/src-tauri/src/ipc_commands.rs` (`bun run lint:desktop-invoke`).
- **Convex.** Every public function goes through a builder in
  `lib/authedFunctions.ts` with the right floor; a feature behind a flag uses
  the `featureGated` builders; a data backfill is a ledger migration listed in
  `migrations/manifest.ts`; recurring work is registered in `crons.ts`. Open tabs
  and installed desktop apps keep calling the old version, so an existing
  function keeps its result shape: add a field or a new function, never turn a
  list into an object. See [`CONVENTIONS.md`](apps/api/convex/CONVENTIONS.md).
- **Loading and failure.** Until an answer arrives it is unknown, not "off" or
  "empty". `useFeatureFlag().isEnabled()` returns a default while the flags load,
  so wait for its `isLoading` before you show that a feature is off. The same goes
  for a list that is still loading or failed to load.
- **Services.** `apps/mta`, `apps/imap`, `apps/mail-sync`, `apps/code-worker`,
  `apps/updater` and `apps/decision-local` run as their own processes and
  Docker images. A change to a shared package they import (`packages/shared`,
  `mail-message`, `smtp-*`, `mta-protocol`) reaches them. A new import of
  another workspace package must also be copied in by every Dockerfile that
  builds a consumer, `apps/web/Dockerfile` included. `lint:deploy-closure`
  checks the convex-deploy image; the **Docker Build** CI job catches the rest.
- **Copy and docs.** UI strings go into both `apps/web/i18n/locales/en.json`
  and `de.json` (German copy uses informal, lowercase "du"). Check whether the
  change makes `apps/docs/content/en` or `de` inaccurate.
- **Self-hosting.** A new environment variable is read through `lib/env.ts` in
  the backend, documented in `.env.selfhost.example`, in both languages of the
  docs' environment variable page (and in `SECURITY.md` when it is a secret), and
  offered by `apps/setup-cli` when an operator has to choose it. A container sees
  only what its Compose service lists: pass the variable in `docker-compose.yml`
  and in `infra/templates/docker-compose.vps.yml`, or the setting does nothing.
- **Kits and SDKs.** What plugins and send-provider bundles see is defined in
  `packages/plugin-kit` and `packages/provider-kit`; a change to the public
  HTTP API reaches `packages/sdk-js` and `packages/sdk-java`.
- **Mailbox scope.** `mailboxes.scope` is the only record of whether a mailbox
  is personal or a team inbox, and it decides who sees it and who may act on
  it. A mail feature needs an answer for both kinds.
- **AI agent tools.** A capability a user can trigger is often one the
  assistant should reach through a tool in `assistant/toolRegistry.ts` (with
  its feature flag, data scope and spend tag). Decide, even if the decision is
  "not exposed".
- **Reverse states.** If you added a way in, add the way out and a way to see
  the current state. Snooze needs unsnooze, archive needs restore, hide needs a
  place to unhide. A one-way door is a bug.

## Design decisions

There are no ADRs; the series was removed in October 2026. Put the reason for a
decision where the next maintainer would get it wrong: a comment next to the
code it constrains, or a rule in `apps/api/convex/CONVENTIONS.md` when it spans
modules. Comments state the constraint, not its history or an issue number. The
PR description records why the change was made. Don't add a numbered decision
record or a new decisions folder. To read a removed record, use
`git log --diff-filter=D --name-only -- docs/adr` and `git show <sha>^:<path>`.

## Comments

A comment says why the code is the way it is: a constraint, an external quirk,
or an invariant the code cannot show. What changed, when and in which issue is
history, and the PR and `CHANGELOG.md` hold it.

- No issue or PR numbers (`#1234`). The quarantine line above a skipped test
  (`// quarantine: #1234 <why>`) is the one exception, because it tracks open
  work.
- No narration of earlier code: "until now", "previously", "used to be",
  "this PR".
- No tags into documents the repository does not hold: spec and plan sections
  (`SPEC §4.2`, `plan §06`) or decision and ADR numbers (`D13`, `ADR-0040`).
  Write the rule out in words.
- No commented-out code. Version control keeps it.

`bun run lint:comment-policy` (part of `ci:lint`) checks every comment in the
tree, in code, Vue templates and styles, shell scripts and YAML, for issue
numbers, the narration phrases above and document tags. Test titles are checked
for the document and decision tags only. When a comment fails it, rewrite the
comment to state the constraint it carries; don't just delete the reference.

## Documentation

Most changes need no documentation change. The code, its types and its tests
already record what it does. [`docs/README.md`](docs/README.md) lists the docs
that exist and says what each kind holds.

Before adding a paragraph anywhere, ask what a maintainer would get wrong
without it. If reading the code answers the question, leave it out.

- **Code comments** hold the local explanation: why this code is shaped this
  way, and the trap in it.
- **`apps/api/convex/CONVENTIONS.md`** holds rules that span Convex modules.
- **Internal docs under `docs/`** hold constraints and traps that cross
  services or packages and that the source does not show. Link to the code
  instead of copying it. A new page needs a reason that will still hold in a
  year, and an entry in `docs/README.md`.
- **`CONTEXT.md`** is the glossary. It defines shared vocabulary, one term at a
  time. It is not a feature index, so don't list fields, functions, files or
  counts in it, and don't narrate control flow. When you edit a term, move any
  implementation detail it carries into a code comment or `CONVENTIONS.md` and
  keep the definition. Cross-references keep the `**§ Section name**` spelling,
  which `apps/docs/__tests__/contextVocabularyDocs.test.ts` checks.
- **The docs site** (`apps/docs/content/en` and `de`) helps users and operators
  do a task: what a feature does, how to start, and what is surprising about
  it. It leaves out implementation details and contributor tooling. A new
  control does not need its own page, and a UI tweak needs no entry.
- **Maintainer procedures** (releasing, the local stack, observability) live in
  `docs/RELEASING.md` and `docs/operations/`.

When a documented rule or behaviour changes, rewrite or delete the text that
describes it. Don't append a dated note about the new behaviour or a PR
summary. The PR and `CHANGELOG.md` hold the history.

## Plans and work artifacts

Don't commit implementation plans, research notes, review reports or agent
scratch files. Keep them outside the worktree. The GitHub issue that owns the
work tracks it, and the merged PR records what was built. PR evidence
(screenshots, recordings) goes into the PR description, never into the tree.

`bun run lint:no-pr-assets` (part of `ci:lint`) fails when the index holds a
file under `docs/plans/`, `docs/ux-plan/`, `docs/ui-polish/`,
`docs/screenshots/`, `scripts/uiaudit/` or `apps/web/app/lib/uiMock/`, an image
or recording anywhere under `docs/`, or a `*_PLAN_*` or `*-plan.html` file at the
repository root. `.gitignore` lists the same directories. The gate cannot see the
harness's mock branch inside `apps/web/app/plugins/convex.client.ts`, so revert
that file yourself before committing.

## Pull requests

Titles and commit subjects are conventional and in plain language:
`fix(web): the reader keeps its scroll position after a reply`. The body
follows [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md):
problem, change, the surfaces touched (see
[Hit every surface](#hit-every-surface)), and verification: what you ran, what
you saw, and what you couldn't check. Types and scopes are listed in
[`CONTRIBUTING.md`](CONTRIBUTING.md#commit-messages).

**A PR that changes the UI must include before/after screenshots in its
description.** "Changes the UI" means any edit that alters what a user sees:
a `.vue` file under `apps/web/app/` or `apps/marketing/`, a component's copy,
a layout, a token or a palette class. Post one pair per affected surface — the
same page/viewport/theme in both shots, so the diff is the change and nothing
else.

Take captures with `bun run capture` against the real local stack
(`bun run dev:stack`, seeded with demo data): it signs in as the seeded owner,
screenshots named surfaces (`--list`) or any route (`--path`), and writes the
PNGs outside the checkout, never into the tree. Run it once with the label
`before` and once with `after`; the second run reuses the first one's theme,
viewport and clock. See
[docs/operations/development.md](docs/operations/development.md#screenshots-for-a-ui-pull-request).
The script is committed tooling. The older mock harness (a mocked Convex
client and mocked better-auth endpoints) is not: if you still use it for a
state the seed cannot show, keep it out of the repository, none of it may ever
be committed.

Capture the "before" shots _before_ you start editing: once the change is in
the working tree the original state is gone.

If it makes sense, feel free to also include video of the changes.

### After you open it

A PR you open is yours until all its checks have finished. Watch it
(`watch_pull_request` in T3 Code), fix what goes red, and hand over after that.

Branch protection requires only three or four checks. Lint, types, tests and
image builds are not among them, so "all required checks passed" does not mean
that CI is green. Call a PR green or ready, and merge it when asked to, only
when no check is pending or failed.

Read the PR again right before you call it ready or merge it: new comments, the
checks, and whether `main` moved. GitHub lets a branch that is behind `main`
merge on an old result. Update the branch first, push, and wait for the checks.

### Attaching images and video

Upload screenshots and recordings with the GitHub CLI's `--attach` flag. It
works on `gh pr create|edit|comment` and `gh issue create|edit|comment`.
Reference each file in the body by a path relative to the body file, and pass
the same file to `--attach`. The CLI uploads it and rewrites the reference to
the hosted URL:

```sh
# body.md contains: ![Inbox, before](./before-postbox.png)
gh pr edit 1234 --body-file body.md \
  --attach before-postbox.png --attach after-postbox.png
```

- An attached file that the body doesn't reference is appended at the end.
  `gh issue edit` or `gh pr edit` with `--attach` and no body flag keeps the
  current body and appends the files.
- Alt text comes from the Markdown, or from `--attach 'file.png#alt text'` for
  a file the body doesn't reference.
- A video needs its reference alone in its own paragraph to render as a player.
- If some uploads fail, the command still updates the body with the ones that
  worked and exits non-zero. Check the exit code and re-run for the missing
  files.
- Only images and video can be uploaded, at most 50 files per command, and you
  need push access to the repository.
- `--attach` is recent. Distribution packages often ship a `gh` without it. If
  `gh pr edit --help` doesn't mention `--attach`, install a current release
  from https://github.com/cli/cli/releases (into `~/.local/bin` when you have
  no root).
- Keep the files outside the checkout (`bun run capture` already writes to
  `~/.cache/owlat-captures/`). Check that they show only demo data before
  uploading. Removing the reference from the body later doesn't delete the
  uploaded file.

Issues about something visible get screenshots the same way.

## Issues

If you find things along the way that can be improved, feel free to fan out a sub agent that investigates the issue and then optionally creates an issue on GitHub. If it is a real issue. When the issue is about something a user sees, attach a screenshot (see [Attaching images and video](#attaching-images-and-video)).

## Personal Info

Please make sure to not include personal information in PRs or commits. So for example, private IP addresses or domains should not be included. Use general Owlat addresses.
