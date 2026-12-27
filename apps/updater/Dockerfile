# syntax=docker/dockerfile:1.7-labs

# Owlat updater sidecar — drives `docker compose pull && up -d` on behalf of
# the web app. Built from the MONOREPO ROOT context (like web/mta/setup-cli):
# the package.json uses bun workspace `catalog:` versions, which only resolve
# inside the workspace — a standalone `npm install` cannot parse them.

FROM oven/bun:1.5-alpine AS builder
WORKDIR /build
COPY package.json bun.lock* ./
COPY patches/ patches/
# ALL workspace manifests — bun validates the frozen lockfile against the full
# workspace shape (same idiom as apps/web/Dockerfile), examples/* and
# examples/plugins/* included.
COPY --parents apps/*/package.json packages/*/package.json examples/*/package.json examples/plugins/*/package.json ./
RUN bun install --frozen-lockfile --filter @owlat/updater

# The app tsconfig and every copied package tsconfig `extends` this file; without
# it tsc aborts with TS5083 and bun build silently drops the compiler options.
COPY tsconfig.base.json ./
COPY apps/updater/tsconfig.json apps/updater/
COPY apps/updater/src apps/updater/src
# @owlat/shared ships raw TS through its package exports; `bun build` bundles
# the imported modules (featureFlags + composeOverride) into dist/index.js so
# the runtime image still needs no node_modules.
COPY packages/shared/src packages/shared/src
# `errorMessage` comes from the @owlat/shared BARREL, and the barrel re-exports
# ./address, which parses through @owlat/mail-message. Bundling therefore has to
# resolve mail-message's source too — the manifest copied above is not enough.
COPY packages/mail-message/src packages/mail-message/src
# …which in turn declares @owlat/mail-canon. Copy the whole declared closure,
# not just what today's tree-shake happens to keep, so an added import through
# mail-message cannot break this image.
COPY packages/mail-canon/src packages/mail-canon/src
# Request-body decoding (@owlat/worker-protocol/decodeJson). Its runtime imports
# are only @owlat/shared's bounded reader; `convex/values` is type-only.
COPY packages/worker-protocol/src packages/worker-protocol/src
RUN cd apps/updater && bun run build

FROM node:26-alpine

# The updater needs docker CLI to drive `docker compose pull && up -d` on the host.
# The docker.sock is mounted from the host (see docker-compose.yml).
RUN apk add --no-cache docker-cli docker-cli-compose

WORKDIR /app

# No node_modules: the updater's workspace dependencies (@owlat/shared,
# @owlat/worker-protocol) are bundled into dist at build time.
COPY --from=builder /build/apps/updater/dist ./dist
COPY apps/updater/package.json ./
# The host's `owlat` command and every script it calls, which the updater brings
# to this release when it starts (src/hostScripts.ts). This line is the one list
# of them; scripts/__tests__/owlat-host-scripts.test.ts holds it complete.
COPY scripts/owlat scripts/backup.sh scripts/restore.sh scripts/setup.sh scripts/read-feature-flags.mjs ./owlat-scripts/

# Version metadata — injected by CI on release
ARG OWLAT_VERSION=dev
ARG OWLAT_GIT_SHA=unknown
ARG OWLAT_BUILD_DATE=unknown

ENV OWLAT_VERSION=${OWLAT_VERSION} \
    OWLAT_GIT_SHA=${OWLAT_GIT_SHA} \
    OWLAT_BUILD_DATE=${OWLAT_BUILD_DATE}

# The release this image was built as, which the environment above stops saying
# once compose sets OWLAT_VERSION from the install's `.env`.
RUN printf '%s\n' "${OWLAT_VERSION}" > owlat-scripts.version

EXPOSE 3200

CMD ["node", "dist/index.js"]
