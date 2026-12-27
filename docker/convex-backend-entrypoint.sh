#!/bin/sh
# Entrypoint of the convex-backend image: empty the backend's scratch folder,
# then hand over to upstream's start script.
#
# run_backend.sh points TMPDIR into the data volume. The backend makes randomly
# named folders there on every start (search and vector index files, the Node
# executor) and removes them only when it exits cleanly, so a crash, a kill or a
# power cut leaves them behind for good. No backend runs on the volume yet at
# this point, and none of them is read again after a restart.
#
# The path is written out rather than taken from TMPDIR, so a changed setting
# can never point this at the database or the stored files. find follows no
# links, neither below the folder nor the folder itself.
scratch=/convex/data/tmp
if [ -d "$scratch" ]; then
	find "$scratch" -xdev -mindepth 1 -delete ||
		echo "Could not remove all old temporary files in $scratch; starting anyway." >&2
fi

exec ./run_backend.sh "$@"
