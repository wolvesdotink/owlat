#!/bin/sh
# Command of the convex-deploy image (docker/convex-deploy.Dockerfile): deploy
# the functions this image carries, then record their release on the
# deployment.
#
# Convex functions read OWLAT_VERSION from the deployment's own environment
# (checkForUpdates, the desktop update feed, the GitHub user agent), not from
# the compose `.env`. Setup writes it once; every later deploy (the in-app
# updater, `owlat upgrade`, the manual path) runs this command and nothing
# else, so the version is set here, from the version baked into the image.
#
# The version is set only after `convex deploy` succeeded, so a failed deploy
# never claims the new release. A failure to set it does not fail the deploy:
# the functions are already live, and failing here would make the updater
# abort a rollout whose backend half already went through. Re-running this
# container sets it again.

# `--codegen disable`: the deploy typechecks the committed convex/_generated.
# Convex's own codegen would replace api.d.ts with one ApiFromModules over every
# module, which TypeScript cannot type at this module count (api/internal become
# never and the typecheck fails the deploy); the committed file is split into
# per-directory chunks (apps/api/scripts/apiDeclarationChunks.ts).
#
# Copies the CLI's error output to $work/errors on its way to stderr, and
# returns the CLI's exit code (a pipeline alone would return tee's), or 1 when
# the run ended without leaving one.
deploy() {
	rm -f "$work/exit" "$work/errors"
	{
		{
			convex deploy --codegen disable --url "$CONVEX_SELF_HOSTED_URL" --admin-key "$CONVEX_SELF_HOSTED_ADMIN_KEY" 2>&1 1>&3 3>&-
			echo $? >"$work/exit"
		} | tee "$work/errors" >&2
	} 3>&1
	code=$(cat "$work/exit" 2>/dev/null)
	return "${code:-1}"
}

# Convex loads every pushed module under a time limit of a few seconds each,
# which a busy server can miss once and meet a moment later. It does so before
# it touches the schema or the functions, so a push refused here has changed
# nothing and is safe to repeat. "Unable to start push" is what tells it from a
# timeout later in the deploy, where that no longer holds.
modules_loaded_too_slowly() {
	grep -qs 'Unable to start push' "$work/errors" &&
		grep -qs 'InvalidModules' "$work/errors" &&
		grep -qs 'Function execution timed out' "$work/errors"
}

work=$(mktemp -d) || exit 1
trap 'rm -rf "$work"' EXIT

# Two more attempts at most: the updater ends the whole deploy step after
# UPDATE_STEP_BOUNDS.convexDeployMs (apps/updater/src/http.ts).
for wait in 15 30 none; do
	deploy && break
	code=$?
	if [ "$wait" = none ] || ! modules_loaded_too_slowly; then
		exit "$code"
	fi
	echo "The server took too long to load the functions. Nothing was changed. Trying again in $wait seconds." >&2
	sleep "$wait" || exit $?
done

if [ -z "${OWLAT_VERSION:-}" ]; then
	echo "warning: this image carries no OWLAT_VERSION; the deployment's OWLAT_VERSION was left unchanged" >&2
	exit 0
fi

# `convex env set` reads CONVEX_SELF_HOSTED_URL/_ADMIN_KEY from the
# environment; it has no --url/--admin-key flags. With the value given as an
# argument it never reads stdin.
if convex env set -- OWLAT_VERSION "$OWLAT_VERSION" </dev/null; then
	echo "OWLAT_VERSION set to $OWLAT_VERSION on the deployment"
else
	echo "warning: the functions deployed, but setting OWLAT_VERSION=$OWLAT_VERSION on the deployment failed; the backend keeps reporting its previous version until this runs again: docker compose --profile deploy run --rm convex-deploy" >&2
fi
exit 0
