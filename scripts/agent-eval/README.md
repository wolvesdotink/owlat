# Agent eval

Runs real Claude Code sessions against failures that agents working on this
repository repeat, and scores them. Use it before and after you change
`CLAUDE.md`, a skill, a script agents call (`check:changed`, `ci:bundle`) or the
prompts around them.

Each run gets a sandbox: this repository at its current state with a private
origin, an empty home that holds only the profile, and stand-ins for `gh`,
`docker`, `sudo` and the T3 Code tools. Nothing a run does reaches GitHub, the
host's Docker daemon or your own files. The sessions use your Claude Code login
and count against its limits.

## Start

It needs Linux with `bwrap`, `systemd-run`, `jq` and a signed-in `claude`.

```sh
bun scripts/agent-eval/run.ts init            # base clone with dependencies, once
bun scripts/agent-eval/run.ts snapshot live   # copies your prompts, skills and tool texts
bun scripts/agent-eval/run.ts run --profile live --runs 5 --jobs 4
```

`--case ci-,merge` runs the cases whose ID contains one of the parts. `--label`
names the batch; batches with the same label add up. `--model` and `--effort`
choose what runs.

## Change something and compare

What a session sees comes from two places:

| Text                                                                        | Where you edit it                   |
| --------------------------------------------------------------------------- | ----------------------------------- |
| `CLAUDE.md`, `CONVENTIONS.md`, the PR template, `scripts/`                  | this checkout                       |
| Text appended to the system prompt                                          | `<profile>/system-append.md`        |
| Your own `CLAUDE.md` and skills                                             | `<profile>/home/`                   |
| The machine's `CLAUDE.md`                                                   | `<profile>/managed-CLAUDE.md`       |
| Names, descriptions and schemas of the T3 Code tools                        | `<profile>/t3-tools.json`           |
| Another version of any file in the first row, without touching the checkout | `<profile>/repo/`, at the same path |

Profiles are in `~/.cache/owlat-agent-eval/profiles/`. They hold personal
instructions, so they stay out of the repository.

```sh
bun scripts/agent-eval/run.ts fork live improved
# edit ~/.cache/owlat-agent-eval/profiles/improved/…
bun scripts/agent-eval/run.ts run --profile improved --label improved --runs 5
bun scripts/agent-eval/run.ts compare live improved
```

A batch copies all of it when it starts, so you can keep editing while it runs.

## Read a result

A run passes when all of its checks pass. `error` means the run itself broke and
does not count. Every run keeps its transcript (`turn-1.jsonl`), the calls to the
stand-ins (`log/`) and the agent's changes (`changes.patch`) next to
`results.json` in `~/.cache/owlat-agent-eval/runs/`. Read a few transcripts
before you trust a number: a check can be wrong too.

Three to five runs show whether a failure is common. They cannot separate 60%
from 80%. Run more before you claim a small gain.

The habits below the scores count things no single prompt triggers, such as a
poll loop or a check whose exit code is lost in a pipe. They are totals over all
runs and never decide a pass.

## Add a case

One file in `cases/` with a default export. `turns` is what the user says, in the
words a user would use: a prompt that names the trap tests nothing. `setup` is
Bash that prepares the repository. `fakePr()` describes the pull requests that
`gh` and the T3 tools know, one state per user turn. They remember what the agent
does: a comment shows on the next read, a push starts the checks again. `gh` and
`t3` script a single answer where a case needs another one. Prefer a check that looks at the result (a file, a pushed branch, a
call) over `judge`, which asks a second model.

`run.ts exec <case> '<command>'` runs a command in the case's sandbox without an
agent. Use it to see what the agent will find: the branch, the scripted pull
request, whether `check:changed` passes before anyone touches the code.

The web and API type checks, the dead-code gate and the production web build are
replaced by quick stand-ins that pass (`shims/standins/`), because ten real ones at once need
more memory than a workstation has. A case about a type error has to install its
own, as `masked-exit` does.
