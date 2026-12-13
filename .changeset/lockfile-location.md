---
"bumpscope": minor
---

Find the lockfile outside the directory bumpscope runs in. In a workspace app (`apps/web`), the repo-root lockfile is used and limited to the packages that app depends on; a single lockfile in a subdirectory is used with the manifests under it; `lockfile` in the config picks one explicitly. `bumpscope ci` no longer skips a pull request that changes only a workspace lockfile above the app.
