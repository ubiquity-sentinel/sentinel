# Pinned prior repair controller

This fixture contains public Git objects from commit
`93978391c8ca0f299e23411d85466b8f79eb94fc` of this repository. The pack contains
that commit, the tree objects leading to the listed files, and the source blobs
in `sources.txt`. The files are the runtime imports reachable from
`src/state/mod.ts` and `src/repair/selection.ts`. The pack contains no state
records.

The test imports those actual modules after indexing the pack in a temporary
bare repository. It verifies the pack’s SHA-256 and reads each blob through its
pinned commit path. The test works with an offline shallow checkout.

To regenerate the pack from the pinned commit, identify local runtime imports
with `deno info --json --no-config --no-remote --no-lock --no-check` on the two
entry points and follow the `code` dependencies. Record the Git blob ID and path
of each selected source. Resolve the commit, its root tree, the selected source
blobs, and every ancestor tree of those paths with `git rev-parse`. Sort and
deduplicate the object IDs, then pass them to
`git pack-objects --threads=1 --no-reuse-delta --no-reuse-object --stdout`.
Update the pack hash in the loader and run the rollback suite.
