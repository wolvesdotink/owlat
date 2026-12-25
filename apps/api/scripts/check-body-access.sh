#!/usr/bin/env bash
# Enforce the message-body accessor family (lib/messageBody*.ts). A message body
# lives in one of three shapes — inboundMessages inline `textBody`/`htmlBody`
# (or a `*BodyStorageId` blob, with a sealed `bodyExcerpt` stand-in),
# mailMessages inline `textBodyInline`/`htmlBodyInline` (or a `*BodyStorageId`
# blob), unifiedMessages `content` JSON — and every STORED-ROW read of a body
# must go through the cohesive core/export sibling modules so Sealed Mail's
# "unseal on read" hook stays centralized.
#
# Like check-boolean-naming.sh / check-errors.sh this is a build gate, but with a
# BASELINE OF ZERO from day one (piece E8a migrated every reader): a single
# violation fails the build. There is no baseline file to grow.
#
# Three forbidden patterns, scoped to apps/api/convex/ source:
#
#   1. A dot-read of a body-content field —
#      `<recv>.textBody` / `.htmlBody` / `.textBodyInline` / `.htmlBodyInline` /
#      `.bodyExcerpt` —
#      where <recv> is NOT a validated call argument / wire-payload receiver.
#      Object-literal KEYS (`textBody: …`) are writes, not reads, and never
#      match (the pattern requires a leading `.`). Reads off `args.`, `params.`,
#      `input.`, or `mp.` are excluded: those are mutation arguments, pure guard
#      parameters, or MailParser output — the ingest/write boundary, not a stored
#      row. `*BodyStorageId` is excluded (it is a storage handle, not body text).
#
#   2. A body-blob CONTENT read — `storage.get(<x>.textBodyStorageId)` /
#      `...htmlBodyStorageId` — anywhere but lib/messageBody.ts. Turning a body
#      blob id into bytes is exactly what `readMailMessageText` owns.
#
#   3. A DESTRUCTURING read of a body field — `const { textBody } = row;` — which
#      would otherwise slip past pattern 1 (that pattern requires a leading `.`).
#      Object-literal WRITES (`= { textBody: … }`) put the brace on the right of
#      `=` and never match; only `{ … } =` (a binding target) does.
#
# Excluded paths: _generated, __tests__, *.test.ts, schema/ (type declarations,
# not reads), lib/messageBody*.ts (the accessor family, incl. messageBodyStore.ts
# which resolves the `mailMessageBodies` row), and webhooks/dispatcher.ts
# (the webhook-event dispatcher — its `e.mail` payload is wire input translated
# straight into a mutation call, never a stored DB row).
#
# Optional first arg overrides the scan root (default `convex`) so the self-test
# can point it at a fixture tree.

set -uo pipefail

cd "$(dirname "$0")/.." || exit 2

root="${1:-convex}"
fields='textBody|htmlBody|textBodyInline|htmlBodyInline|bodyExcerpt'
allowed='args|params|input|mp'

# Files to scan: *.ts under the root, minus generated/tests/schema/self/dispatcher.
# A plain newline-delimited loop (not `mapfile`) so this runs on macOS bash 3.2.
files=$(
	find "$root" -name '*.ts' \
		-not -path '*/_generated/*' \
		-not -path '*/__tests__/*' \
		! -name '*.test.ts' \
		-not -path '*/schema/*' \
		-not -path '*/lib/messageBody.ts' \
		-not -path '*/lib/messageBodyExport.ts' \
		-not -path '*/lib/messageBodyInbound.ts' \
		-not -path '*/lib/messageBodyStore.ts' \
		-not -path '*/webhooks/dispatcher.ts' \
		2>/dev/null | sort
)

# Every `path:line:text` hit of one pattern over $files, in list order. One grep
# reads them all: a process per file and per hit is most of this gate's time.
scan() {
	printf '%s\n' "$files" | grep . | tr '\n' '\0' | xargs -0 grep -nHE "$1" -- 2>/dev/null || true
}

fail=0

# ── Pattern 1: stored-row body-field dot-reads ───────────────────────────────
read_violations=""
while IFS= read -r hit; do
	read_violations="${read_violations}${hit}"$'\n'
done < <(
	# Remove the allowed-receiver reads, then see if any body-field dot-read
	# survives. This is per-occurrence, so a line mixing an allowed read and a
	# real one is still caught.
	scan "\.(${fields})\b" | perl -ne "
		my \$line = \$_;
		s/^[^:]*:\\d+://;
		s/\\b(${allowed})\\.(${fields})\\b//g;
		print \$line if /\\.(${fields})\\b/;
	"
)

if [ -n "$read_violations" ]; then
	count=$(printf '%s' "$read_violations" | grep -c .)
	echo "FAIL: $count direct message-body read(s) outside lib/messageBody*.ts:"
	echo ""
	printf '%s' "$read_violations"
	echo ""
	echo "Read the body through the lib/messageBody*.ts accessor family instead:"
	echo "  inboundMessages         -> await openInboundMessageBody(row, ctx.storage | null)"
	echo "  mailMessages inline     -> mailMessageInlineBody(row).text / .html"
	echo "  mailMessages inline+blob-> await readMailMessageText(ctx.storage, row)"
	echo "  unifiedMessages.content -> parseUnifiedMessageContent(row.content)"
	fail=1
fi

# ── Pattern 2: body-blob CONTENT reads ───────────────────────────────────────
# Scan the SAME `$files` list pattern 1 uses so "in scope" has one definition.
blob_violations=""
while IFS= read -r hit; do
	blob_violations="${blob_violations}${hit}"$'\n'
done < <(scan 'storage\.get\([^)]*(textBodyStorageId|htmlBodyStorageId)')

if [ -n "$blob_violations" ]; then
	count=$(printf '%s' "$blob_violations" | grep -c .)
	echo "FAIL: $count body-blob content read(s) outside lib/messageBody*.ts:"
	echo ""
	printf '%s' "$blob_violations"
	echo ""
	echo "Resolve a body blob via readMailMessageText(ctx.storage, row) so the one"
	echo "place that turns a body-storage id into bytes stays inside the accessor."
	fail=1
fi

# ── Pattern 3: destructuring body-field reads ────────────────────────────────
# `const { textBody } = row;` bypasses pattern 1's leading-dot requirement. Match
# a destructuring binding target (`{ … } =`) that names a body field. An object
# literal write (`= { textBody: … }`) puts the brace after `=` and never matches.
destructure_violations=""
while IFS= read -r hit; do
	destructure_violations="${destructure_violations}${hit}"$'\n'
done < <(scan "\{[^}]*\b(${fields})\b[^}]*\}[[:space:]]*=")

if [ -n "$destructure_violations" ]; then
	count=$(printf '%s' "$destructure_violations" | grep -c .)
	echo "FAIL: $count destructuring body-field read(s) outside lib/messageBody*.ts:"
	echo ""
	printf '%s' "$destructure_violations"
	echo ""
	echo "Read the body through the lib/messageBody*.ts accessor family instead."
	fail=1
fi

[ "$fail" -eq 1 ] && exit 1

echo "ok:   message bodies read only through lib/messageBody*.ts (baseline 0)"
