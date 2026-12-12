# bumpscope

## 0.2.0

### Minor Changes

- 42c7a30: Fetch packages from private registries the way npm and Yarn do: `.npmrc` and `.yarnrc.yml` from the repository root down to the working directory, `NPM_CONFIG_USERCONFIG`, `npm_config_*` variables, proxies and `cafile`. Tarballs come from the lockfile's URL and must match its integrity. A failed fetch now says why (401, not found, unreachable, TLS, integrity). Private package names are never sent to OSV or used for `@types` lookups; `network.privatePackages` lists more.

## 0.1.1

### Patch Changes

- 4752980: Pin `@gitbeaker/rest` to 43.8 so installs on Node 22 no longer warn about unsupported engines (44.x requires Node >=24.16).

## 0.1.0

### Minor Changes

- fb1b7ae: First release: lockfile diff, API/props/option diff, usage scan, route mapping, severity rules, React and Angular adapters, GitHub/GitLab CI, perf budgets (with opt-in Lighthouse), Module Federation checks, optional agent annotation.
