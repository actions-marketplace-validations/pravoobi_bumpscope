---
"bumpscope": minor
---

Transitive changes are attributed to the files that import the direct package bringing them in, with low confidence (major and minor changes list those files and their routes; patches only cite them). Internal workspace libraries (`workspace:*`) are followed: a change in one of their dependencies is reported `via @acme/ui → …` instead of being dropped when bumpscope runs in the app's directory. Also fixes a pnpm lockfile with only empty importers being ignored.
