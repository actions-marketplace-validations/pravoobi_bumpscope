# bumpscope

## 0.4.0

### Minor Changes

- 42fd419: Transitive changes are attributed to the files that import the direct package bringing them in, with low confidence (major and minor changes list those files and their routes; patches only cite them). Internal workspace libraries (`workspace:*`) are followed: a change in one of their dependencies is reported `via @acme/ui → …` instead of being dropped when bumpscope runs in the app's directory. Also fixes a pnpm lockfile with only empty importers being ignored.

## 0.3.0

### Minor Changes

- ad0e80d: Find the lockfile outside the directory bumpscope runs in. In a workspace app (`apps/web`), the repo-root lockfile is used and limited to the packages that app depends on; a single lockfile in a subdirectory is used with the manifests under it; `lockfile` in the config picks one explicitly. `bumpscope ci` no longer skips a pull request that changes only a workspace lockfile above the app.

## 0.2.1

### Patch Changes

- 7318aad: Read `pnpm-lock.yaml` files written by pnpm 11+/12, which start with a document recording pnpm itself; they used to fail with "multiple documents" and fall back to `package.json` ranges. `engines` now states the real minimum (`^22.22.3 || ^24.15.0 || >=26.0.0`, set by `@angular/compiler` and `pacote`), and the ACP SDK accepts any `^2.12.1`.

## 0.2.0

### Minor Changes

- 42c7a30: Fetch packages from private registries the way npm and Yarn do: `.npmrc` and `.yarnrc.yml` from the repository root down to the working directory, `NPM_CONFIG_USERCONFIG`, `npm_config_*` variables, proxies and `cafile`. Tarballs come from the lockfile's URL and must match its integrity. A failed fetch now says why (401, not found, unreachable, TLS, integrity). Private package names are never sent to OSV or used for `@types` lookups; `network.privatePackages` lists more.

## 0.1.1

### Patch Changes

- 4752980: Pin `@gitbeaker/rest` to 43.8 so installs on Node 22 no longer warn about unsupported engines (44.x requires Node >=24.16).

## 0.1.0

### Minor Changes

- fb1b7ae: First release: lockfile diff, API/props/option diff, usage scan, route mapping, severity rules, React and Angular adapters, GitHub/GitLab CI, perf budgets (with opt-in Lighthouse), Module Federation checks, optional agent annotation.
