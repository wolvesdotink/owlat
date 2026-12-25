#!/usr/bin/env bash
#
# Guard against stale committed Convex codegen.
#
# Verifies that _generated/api.d.ts imports and maps exactly the modules
# `convex codegen` would list: no module missing, no entry for a file that is
# not a module. `bun run codegen` needs this checkout's local backend
# (`bun run dev:stack`); this static check needs nothing, so CI runs it.
#
# The module rules below are the Convex CLI's entry-point rules (the
# `entryPoints` walk in convex/dist/esm/bundler/index.js) applied to the tree
# `bun run codegen` hands the CLI, which leaves out every `__tests__`
# directory (scripts/dev-stack/stage.ts). If the CLI changes them, change
# them here.
#
set -euo pipefail
cd "$(dirname "$0")/.." # apps/api

CONVEX_ROOT="${CODEGEN_SOURCE_DIR:-convex}"
GEN="${CODEGEN_DECLARATION_FILE:-convex/_generated/api.d.ts}"

# A directory below the root with its own convex.config.ts is a component; its
# modules are generated into its own _generated/, not into the root api.
component_dirs=()
while IFS= read -r config; do
	dir="$(dirname "$config")"
	[ "$dir" = "$CONVEX_ROOT" ] || component_dirs+=("$dir/")
done < <(find "$CONVEX_ROOT" -name convex.config.ts -not -path '*/node_modules/*')

in_component() {
	local file="$1" dir
	for dir in ${component_dirs[@]+"${component_dirs[@]}"}; do
		[[ "$file" == "$dir"* ]] && return 0
	done
	return 1
}

# The source files with no import or export line, one per line. Read in one pass:
# a grep per file is some two thousand processes.
without_module_syntax=$'\n'"$(
	find "$CONVEX_ROOT" -type f \( -name '*.ts' -o -name '*.tsx' \) \
		-not -path '*/node_modules/*' \
		-exec grep -LE '^[[:space:]]{0,100}(import|export)' {} + || true
)"$'\n'

is_module() {
	local file="$1" base
	base="${file##*/}"
	case "$base" in
	.* | '#'* | schema.ts | schema.js) return 1 ;;
	esac
	# More than one dot: *.test.ts, *.d.ts, *.config.ts, *.generated.ts.
	[[ "$base" == *.*.* ]] && return 1
	[[ "$file" == *' '* ]] && return 1
	case "$base" in
	*.ts | *.tsx) [[ "$without_module_syntax" == *$'\n'"$file"$'\n'* ]] && return 1 ;;
	esac
	return 0
}

expected=()
while IFS= read -r file; do
	in_component "$file" && continue
	is_module "$file" || continue
	key="${file#"$CONVEX_ROOT"/}"
	expected+=("${key%.*}")
done < <(find "$CONVEX_ROOT" -type f \
	\( -name '*.ts' -o -name '*.tsx' -o -name '*.mts' -o -name '*.cts' \
	-o -name '*.js' -o -name '*.jsx' -o -name '*.mjs' -o -name '*.cjs' \) \
	-not -path "$CONVEX_ROOT/_generated/*" \
	-not -path '*/__tests__/*' \
	-not -path '*/node_modules/*' | LC_ALL=C sort)

# Reads the declaration once and looks every module up in it: its import line,
# then the fullApi entry that maps the module to that import's alias. The key
# in fullApi may be bare or quoted.
missing=0
while IFS= read -r problem; do
	echo "  missing $problem"
	missing=$((missing + 1))
done < <(
	printf '%s\n' ${expected[@]+"${expected[@]}"} | awk '
		FILENAME != "-" {
			if ($0 ~ /^import type \* as [A-Za-z0-9_]+ from / && match($0, /\.\.\/.+\.js/))
				alias[substr($0, RSTART + 3, RLENGTH - 6)] = $5
			else if (match($0, /: typeof [A-Za-z0-9_]+;/)) {
				key = substr($0, 1, RSTART - 1)
				gsub(/^[ \t]+|["\047]/, "", key)
				mapped[key, substr($0, RSTART + 9, RLENGTH - 10)] = 1
			}
			next
		}
		$0 == "" { next }
		!($0 in alias) { print "import from _generated/api.d.ts: " $0; next }
		!(($0, alias[$0]) in mapped) { print "fullApi mapping from _generated/api.d.ts: " $0 }
	' "$GEN" -
)

# An entry for a file the CLI does not treat as a module types a function that
# is never deployed.
extra=0
while IFS= read -r key; do
	echo "  _generated/api.d.ts imports a file that is not a Convex module: $key"
	extra=$((extra + 1))
done < <(
	LC_ALL=C comm -13 \
		<(printf '%s\n' ${expected[@]+"${expected[@]}"} | LC_ALL=C sort -u) \
		<(sed -nE "s#^import type \\* as [A-Za-z0-9_]+ from ['\"]\\.\\./(.+)\\.js['\"];?\$#\\1#p" "$GEN" |
			LC_ALL=C sort -u)
)
while IFS= read -r key; do
	echo "  _generated/api.d.ts maps a path that is not a Convex module: $key"
	extra=$((extra + 1))
done < <(
	LC_ALL=C comm -13 \
		<(printf '%s\n' ${expected[@]+"${expected[@]}"} | LC_ALL=C sort -u) \
		<(sed -n '/^declare const fullApi: ApiFromModules<{/,/^}>;/p' "$GEN" |
			sed -nE "s#^[[:space:]]*['\"]?([A-Za-z0-9_\$/.-]+)['\"]?[[:space:]]*:[[:space:]]*typeof .*#\\1#p" |
			LC_ALL=C sort -u)
)

if [ "$missing" -gt 0 ] || [ "$extra" -gt 0 ]; then
	echo "FAIL: _generated/api.d.ts does not list the Convex modules in convex/."
	echo "      Start this checkout's backend with 'bun run dev:stack', run"
	echo "      'bun run --cwd apps/api codegen', and commit the result."
	exit 1
fi

echo "ok:   _generated/api.d.ts imports and maps every Convex module"

# `convex codegen` declares fullApi as one ApiFromModules over every module,
# which TypeScript cannot type at this size (api/internal silently become
# never); the declaration must stay split into the per-directory chunks that
# scripts/apiDeclarationChunks.ts writes.
bun scripts/codegen-api-chunks.ts --check "$GEN"
