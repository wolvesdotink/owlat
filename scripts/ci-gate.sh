#!/usr/bin/env bash
# The one lint/verify gate. `bun run ci:lint` (test.yml, every PR) and
# the local `bun run ci:verify` both run this file, so a
# gate added here fires in both places and the two chains cannot drift apart.
#
#   bash scripts/ci-gate.sh lint     plugin smokes + turbo lint + the ratchets
#   bash scripts/ci-gate.sh lint <leg>
#                                    one leg of that, as CI's lint job splits it
#                                    over runners (LINT_LEGS in gates.ts); the
#                                    legs together run exactly what lint runs
#   bash scripts/ci-gate.sh verify   the same, with turbo typecheck, the scripts/
#                                    typecheck and test
#
# The plugin smokes and the root gates, and their order, live in
# scripts/ci/gates.ts; `bun run check:changed` reads the same list to pick the
# ones a change can affect. The smokes are ordered so provider-kit and
# plugin-kit are built ONCE. The first smoke deletes packages/plugin-kit/dist
# and proves the API tests do not rebuild it; `plugins:test-clean` then deletes
# it again and runs `plugins:check`, whose `plugins:prepare` is the single build
# of the run. The smokes after that need the dist, so they call their scripts
# directly instead of the package.json entries, which each prepend another
# `plugins:prepare` so they also work standalone.
set -euo pipefail
cd "$(dirname "$0")/.."

leg="${2:-}"
case "${1:-}${leg:+ $leg}" in
	lint | "lint workspaces" | "lint gates" | "lint script-tests")
		turbo_tasks=(lint)
		turbo_concurrency_args=()
		;;
	verify)
		turbo_tasks=(lint typecheck test)
		# A cold full-workspace verify gives every test runner its own worker pool.
		# Bound the number of simultaneous Turbo tasks so those pools do not starve
		# one another. CI can keep its runner-specific lower override.
		turbo_concurrency_args=(--concurrency="${TURBO_CONCURRENCY:-4}")
		;;
	*)
		echo "usage: bash scripts/ci-gate.sh lint [workspaces|gates|script-tests] | verify" >&2
		exit 2
		;;
esac

step() {
	echo
	echo "== ci-gate: $*"
	"$@"
}

# Each line of the list is one command of plain words. It is read from fd 3 so
# no step can consume the rest of it from stdin (and without mapfile, which the
# Bash 3.2 that macOS ships lacks).
run_smokes() {
	local commands line argv
	commands=$(bun scripts/ci/gates.ts)
	[[ -n "$commands" ]] || { echo "ci-gate: empty smoke list" >&2; exit 1; }
	while IFS= read -r line <&3; do
		read -ra argv <<<"$line"
		step "${argv[@]}"
	done 3<<<"$commands"
}

if [[ -z "$leg" || "$leg" == workspaces ]]; then
	run_smokes

	step bunx turbo "${turbo_tasks[@]}" "${turbo_concurrency_args[@]}" --filter='!@owlat/desktop'
fi
# scripts/ is not a workspace, so turbo typecheck never reaches it; the root
# scripts and their tests get their own tsc run (ci:typecheck does the same).
if [[ "$1" == verify ]]; then
	step bun run typecheck:scripts
fi

# The root gates, side by side: they only read the tree (scripts/ci/run-gates.ts).
# lint:plugin-imports runs without its plugins:prepare prefix (see above).
# script-tests is the single vitest boot for scripts/__tests__, the unit tests
# for the gate scripts themselves. Don't prefix each lint:* entry with
# `vitest run <file>` instead: that boots vitest once per gate, and a test file
# without a matching lint:* entry would not run in this gate at all.
bun scripts/ci/run-gates.ts ${leg:+"$leg"}
