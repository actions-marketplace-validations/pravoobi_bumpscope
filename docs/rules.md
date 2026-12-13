# Rules

Every finding carries evidence. A rule that cannot cite evidence does not fire. Within a package, the winning rule is chosen
**per symbol**: the highest severity wins (ties go to the rule listed first). Package-wide *fallback* rules
(`major-used-no-api-diff`, `component-lib-minor-used`, `minor-patch-used`, `no-usage-found`, `transitive-only`, `no-types`) only speak when no
symbol-level finding exists. `dev-only` is exclusive. `ignore` forces `info`; `severityOverrides` only raise.

| Rule | Fires when | Severity | Confidence |
|---|---|---|---|
| `package-removed-still-imported` | direct package removed from the lockfile but still imported | critical | high |
| `api-removed-used` | a used export (or whole entry point/subpath) was removed | critical | high |
| `prop-removed-used` | a removed component prop is passed (explicitly) | critical | high |
| `prop-removed-used` | a removed prop could be passed through `{...spread}` | high | low |
| `prop-made-required-not-passed` | a prop became required (or a required prop was added) and a usage neither passes it nor spreads props | critical | high |
| `overload-removed-used` | a used function lost some overloads while the others are unchanged (added-only overloads are not reported) | medium | low |
| `signature-changed-used` | a used function/hook/class signature changed (parameter names are ignored) | high | medium |
| `prop-type-changed-used` | a used prop's type changed | high | medium |
| `mf-singleton-mismatch` | Module Federation: a changed shared package conflicts with a peer (see below) | critical / high / medium | high |
| `token-changed-used` | a design token your CSS reads via `var(--x)` was removed (high) or changed value (medium) | high / medium | high / medium |
| `peer-dep-unsatisfied` | a new/changed peer range is not satisfied by any installed version | high | high |
| `critical-package-major` | major bump of a `criticalPackages` entry (global blast radius) | high | medium |
| `changelog-breaking-mentions-used-symbol` | a "breaking" changelog line mentions a symbol you use | high | medium |
| `dev-only` | devDependency; build/compiler majors (vite, webpack, typescript, …) become medium | info / medium | high / medium |
| `no-types` | used, minor/major, but neither the package nor `@types/<pkg>` provides declarations: API cannot be diffed | unknown | low |
| `major-used-no-api-diff` | major bump, used, no API difference found (manifest/changelog shown as evidence) | medium | low |
| `component-lib-minor-used` | component library minor bump with used components | medium | low |
| `replaced` | `npm:` alias changed the package source | medium | low |
| `deprecated-used` | a used symbol became `@deprecated` | low | high |
| `minor-patch-used` | minor/patch/prerelease/new dependency, used | low | low |
| `transitive-only` | transitive change (low if major); see [Transitive changes](#transitive-changes) | info / low | low |
| `no-usage-found` | direct dependency with no static import found: it may still be used by config, CSS or tooling | info | low |

`perf-budget-exceeded` (high) and `perf-static-hint` (low) come from `--perf`; see [perf.md](perf.md).

## Grouped findings

Libraries released together are collapsed: ten `@angular/*` packages going 17 → 18 give one finding per rule and
severity instead of ten.

```
Major upgrade of critical packages: 3 @angular/* packages (17.3.0 → 18.0.0): @angular/common, @angular/core, @angular/router
```

- Only package-level rules are grouped: `critical-package-major`, `major-used-no-api-diff`, `component-lib-minor-used`,
  `minor-patch-used`, `no-usage-found`, `transitive-only`, `dev-only`, `no-types`, `replaced`, `advisory-fixed`. A finding
  about a symbol, prop or peer range (`api-removed-used`, `prop-removed-used`, …) is a specific breakage and stays on its own.
- A group needs at least two findings with the same rule and severity, so a used package and an unused one in the same
  scope stay apart.
- **Families** (default on): the same npm scope and kind of bump, and for a major the same majors (`@mui/material` 5 → 6
  and `@mui/x-date-pickers` 6 → 7 are not grouped). Unscoped transitive changes are grouped by the direct package that
  brings them in, so a new dependency tree arrives as one finding:
  `Transitive changes: 21 packages via @gitbeaker/rest (20 added, 1 removed): call-bind-apply-helpers, …`
- **Named groups**: checked first, and the only way to group unscoped packages:

```ts
grouping: {
  families: true,                                        // false: only the named groups
  groups: [{ name: "React", packages: ["react", "react-dom", "@types/react*"] }],
},
```

The grouped finding has the union of the members' routes, files and evidence (usage sites capped at 8). In the JSON
report, `package` is the lead (the member with the most affected files) and `packages` lists every member.

## Transitive changes

A package the app does not declare is reached through the direct dependencies that bring it in (the lockfile path, up to
three shortest paths). bumpscope scans where the app imports those direct packages, changed or not, and attributes the
transitive change to those sites with low confidence:

```
Transitive minor: lodash (4.17.20 → 4.18.0) via @acme/ui → lodash; @acme/ui used in 3 file(s)
```

For major, minor, added and removed transitive changes, the sites count as affected components and their routes are listed.
Patch and prerelease bumps only cite the sites as evidence, so a routine patch deep in the tree does not touch every route.
Paths through dev dependencies (build and test tooling) are not followed.

**Internal libraries.** A workspace library the app links (`"@acme/ui": "workspace:*"`, `link:`, `file:`) has no installed
version, so the lockfile has no edges from its name. bumpscope reads each workspace member's `package.json` (members as the
pnpm, npm and Yarn Berry lockfiles list them) and follows its `dependencies` and `optionalDependencies`, not its dev
dependencies. A change below the library is reported `via @acme/ui → …` and attributed to the files that import `@acme/ui`.
Yarn 1 lockfiles do not list workspace members; for a linked library outside the project, a coverage note says its
dependencies were not followed.

## Module Federation (`moduleFederation` in the config)

The bundler config (webpack/rspack `ModuleFederationPlugin`, `@module-federation/*`, rsbuild, vite `federation()`) is read **statically** from the
TypeScript AST; it is never executed. `shared` entries, `name` and `exposes` are understood when written as literals (identifiers that
point at a `const` in the same file are followed; `requiredVersion: deps.react` counts as "the app's own range"). Anything else (spreads,
computed options) yields a coverage note; override it with inline `moduleFederation.shared` / `exposes` / `name`.

Peers come from `peers[].versions` (a JSON file `{ "react": "18.3.1" }`, read at the head ref) or `peers[].manifest` (an `mf-manifest.json` URL;
skipped with `--offline`). Only shared packages that **changed in this upgrade** are checked; pre-existing drift is not blamed on the PR.

| Condition | Severity |
|---|---|
| singleton (here or declared by the peer) and different major | critical |
| `strictVersion` and the peer's version is outside `requiredVersion` | critical |
| the peer's version is outside this app's `requiredVersion`, or this app's version is outside the peer's required range (manifest) | high |
| singleton, same major, different minor | medium |

Findings are `global` (a shared runtime affects every route). A peer that cannot be loaded makes the run `incomplete` (exit code 2).
For `role: "remote" | "both"`, each `exposes` entry becomes a route `mf:<name>/<expose>` (source `mf-exposed`), so a usage inside an exposed module is
attributed to it.

## Design tokens

List token files per library in `componentLibraries[].tokens` (paths inside the package tarball). CSS custom properties (`--x: v`) and token JSON
(plain, Style Dictionary `value`, DTCG `$value`; `color.primary` ↔ `--color-primary`) are diffed between versions. References are found as
`var(--x)` in stylesheets (`.css/.scss/.sass/.less`) and in source (CSS-in-JS). Stylesheets are connected to the files that import them so a
token used in `globals.css` reaches the routes (and counts as global when the root layout imports it). Tokens that changed but are not referenced stay silent.

## Storybook links

With `componentLibraries[].storybook.index` (a Storybook 7+ `index.json`, or 6.4 `stories.json`) a finding about a symbol links to its docs/story
(matched on the last segment of the story title, then the story file name). Otherwise the finding links to the Storybook root. `network.storybook: false`
or `--offline` skips the fetch.

## Evidence you can rely on

- **lockfile**: the version delta and, for transitive changes, the dependency path.
- **api-diff / props-diff**: derived from the packages' own `.d.ts` files (both tarballs, never executed).
  React props are detected only when React's types resolve (from `node_modules` of the project); otherwise a component is
  treated as a plain function and no prop evidence is invented.
- **usage**: `file:line` of each import, JSX element (with the props passed), call and hook call. Alias shadowing is not tracked. Angular: template elements, attribute directives and pipes (`template-element` sites), which the prop rules treat like JSX; see `adapters.md`.
- **chain**: the shortest import chain from the usage file to the route file.

## Known limits

- Wildcard `exports` patterns (`./*`) cannot be enumerated: they are expanded only for the subpaths the app imports (`pkg/button`), and a pattern with no used subpath is skipped with a note. Packages without `exports` get the same treatment for used files and folders.
- `@types/<pkg>` fallback: when a package ships no types, its API is diffed from DefinitelyTyped (`@types/scope__name` for scoped packages). The versions the project already has (`@types/<pkg>` in the change set) are used; otherwise the latest patch of the same major.minor as the package. If a side has none, the package stays `no-types` (unknown). The result is noted in coverage (type packages can lag the library).
- Route kinds: `angular-router` (see `adapters.md`), react-router object/JSX, `nextjs-app`, `nextjs-pages`, `manual`, and `// @bumpscope-route`. Next.js: route groups, parallel slots and dynamic segments are mapped (`[id]` → `:id`, catch-alls → `*`); middleware, `route.ts` handlers, `generateStaticParams` and `rewrites` are not modelled. Layout/template/loading/error/not-found files count as wrappers of their subtree.
- Module Federation: runtime-only remotes (`loadRemote`, dynamic `remotes`) are not analysed; version drift is judged from the versions you list in `peers`.
- Token references written as computed strings (`var(${name})`) are not found.
- Dynamic `import()` with non-literal specifiers is not followed (counted in coverage notes).

### `advisory-fixed` (info, high confidence)
Opt-in with `network.osv: true`. Emitted when OSV lists advisories for a package's `from` version that no longer apply to its `to` version. It documents why to upgrade; it never raises severity or changes exit codes. Not run with `--offline`.

## Options objects
Calls, hooks and constructors are diffed by the keys of their object-typed parameters (`useQuery({ cacheTime })`, `new Client({ defaults: { retry } })`). Removed, newly required and retyped keys use the prop rules (`prop-removed-used`, `prop-made-required-not-passed`, `prop-type-changed-used`) with call and `new` sites in place of JSX. Nested keys are dotted paths (`defaultOptions.queries.cacheTime`, three levels deep).

- A key counts as passed when it is a literal key of an object literal argument (or of a local `const` object).
- An argument that may carry options but cannot be read statically (a parameter, a call result, a spread) is treated as an unknown: removals become low-confidence "may be passed", and "required option not passed" is not reported.
- Arrays, class instances, service-like interfaces, built-in types and `_`/`#` members are not treated as options.
- All overloads are merged, so a key is reported once even if only some overloads accepted it.
