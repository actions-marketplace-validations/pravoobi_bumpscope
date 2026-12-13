# bumpscope

Which components, routes and micro-frontend modules could a dependency upgrade affect, and how severe is it?
bumpscope turns a lockfile diff into a ranked **focus list** for developers and QA. It never declares an upgrade "safe";
missing evidence is reported as `unknown`/"no evidence found within supported surface".

```bash
npx bumpscope                                   # working tree vs merge-base with main
npx bumpscope analyze --base origin/main --head HEAD --fail-on high
npx bumpscope init                              # scaffold bumpscope.config.ts
npx bumpscope explain react                     # evidence chain for one package
```

Outputs land in `.bumpscope/` (`report.json`, `report.md`, `report.html`). Exit codes: `0` ok, `1` findings at/above
`--fail-on`, `2` incomplete analysis, `3` tool/config error.

Frameworks: React (react-router, Next.js), Angular and Vue (vue-router, Nuxt) adapters.

Requirements: Node `^22.22.3`, `^24.15.0` or `>=26`. Lockfiles: npm v1–v3 (`package-lock.json`, `npm-shrinkwrap.json`),
pnpm v5–v9 (pnpm up to 12), Yarn classic and Berry. Without a lockfile, bumpscope falls back to `package.json` ranges and
marks the analysis incomplete.

Monorepos: run bumpscope in the app's directory. A workspace lockfile at the repo root is found and limited to the
packages that app depends on. If the repo's only app lives in a subdirectory, its lockfile there is used. Set
`lockfile` in the config to choose one explicitly. Internal libraries the app links (`workspace:*`) are followed, so a
change in one of their dependencies is reported against the files that import the library.

Private registries: packages are fetched from where your lockfile says they were installed from, using your `.npmrc` /
`.yarnrc.yml` credentials, and private package names are never sent to public services. See `docs/private-registries.md`.

Status: M0 and M1 are done for React (react-router): lockfile diff, API/props/manifest diff from the package tarballs, JSX prop usage, route mapping and global blast radius. Rules are listed in `docs/rules.md`. CI: sticky PR/MR comments, Playwright route selection and GitLab Code Quality (M2), see `docs/ci-github.md` and `docs/ci-gitlab.md`. See `CLAUDE.md` §15a for what exists and what is next.

## Releases

Versioning uses changesets: add one with `pnpm changeset`; merging to `main` opens a "version packages" PR, and publishing to npm is manual (see `CONTRIBUTING.md`).

License: Apache-2.0.

Development: `pnpm i && pnpm test && pnpm typecheck && pnpm build`.
