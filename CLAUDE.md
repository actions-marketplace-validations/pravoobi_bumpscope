# CLAUDE.md — bumpscope

> Working name: **bumpscope** (free on npm as of 2026-12-05; `upgrade-radar` and `upgrade-impact` are taken).
> Rename freely: change only the `name` in the root `package.json`, the bin name, and the `BUMPSCOPE_` env prefix.

This file is the source of truth for architecture and implementation decisions. Read it before you make changes.
If you change a decision recorded here, update this file in the same commit.

---

## 1. What this project is

`bumpscope` is an open-source CLI and CI tool. For a frontend app it answers this question:

> "This branch, MR/PR or working tree only upgrades packages (minor, major, security, component library). **Which components, routes/pages and micro-frontend modules could be affected, how severe is it, and does performance get worse?**"

It produces a ranked **focus list** that developers and QA verify manually, plus tags that narrow the E2E run.
It does **not** replace E2E tests and it never declares an upgrade "safe".

### Primary use cases
1. Developer runs `npx bumpscope` locally on uncommitted or committed upgrade changes.
2. CI runs it on a GitHub PR or GitLab MR and posts or updates a single sticky comment.
3. Release or QA lead uses the HTML report to plan manual verification.

### Non-goals (v1)
- Auto-fixing or codemods. A later milestone may link to known codemods.
- Backend/Node runtime analysis. Prior art exists for that (see §2).
- Proving absence of breakage.

### Core principles (do not violate)
1. **Deterministic first.** Every finding must come from evidence that is reproducible without an LLM.
2. **LLM is optional and off by default.** Turn it on with `--llm` or `llm.enabled: true`. When it is on, the LLM *annotates*. It may add findings that cite evidence, but it may never delete deterministic findings.
3. **Explicit unknowns.** Missing evidence produces `unknown`, never `safe`. An empty report says "no evidence found within supported surface".
4. **Read-only.** The tool never modifies the repo, never runs package lifecycle scripts, and agents get no write or terminal access.
5. **Framework-agnostic core.** Everything React-specific lives behind the `FrameworkAdapter` interface, so Angular (and later Vue) can plug in.
6. **Provider-agnostic.** Local CLI, GitHub and GitLab use the same pipeline. Only the input resolution and output publishing differ.
7. **Offline-capable.** The only required network access is the npm registry, and that respects `.npmrc`. Changelog fetching, OSV lookup and LLM calls are each opt-in.

---

## 2. Prior art and how we differ

| Tool | What it does | Gap we fill |
|---|---|---|
| `upgrade-radar` (npm) | Line-level evidence against curated migration notes. Express/Zod focus. Has explicit unknowns. | No UI, routes, pages, perf or micro-frontends. We borrow its "explicit unknowns" principle. |
| `dep-impact` (npm) | `.d.ts` diff → files using changed APIs, risk per file. | One package per run, no lockfile or git refs, no routes. |
| Endor Labs Upgrade Impact | Commercial call-graph analysis, security-driven. | Paid, vulnerable deps only. |
| Chromatic TurboSnap | Bundler graph → affected Storybook stories. | Story-level, paid, needs Storybook in the app itself. |
| Renovate Merge Confidence / Snyk | Ecosystem-level version risk. | Not about *your* code. |

Our differentiators: **route/page mapping**, **component-library prop-level diff**, **Module Federation host/remote compatibility**, **per-route bundle budgets**, **agent judgement over ACP (Claude Code or Codex)**, and **GitHub + GitLab + local** from one binary.

---

## 3. CLI surface

```bash
# Local: compare working tree (incl. uncommitted) against HEAD
npx bumpscope

# Local: compare refs
npx bumpscope analyze --base origin/main --head HEAD

# Enable agent annotation (Claude Code or Codex via ACP)
npx bumpscope analyze --base origin/main --llm --agent claude

# Include performance diff (builds base and head)
npx bumpscope analyze --base origin/main --perf

# CI mode: auto-detects GitHub/GitLab, posts sticky comment
npx bumpscope ci

# Scaffold config
npx bumpscope init
```

### Commands
- `analyze` (default). Runs the pipeline and writes reports.
- `ci`. Same as `analyze`, plus provider detection, comment publishing and an exit code policy.
- `init`. Generates `bumpscope.config.ts` by detecting the framework, router, package manager and Module Federation config.
- `explain <package>`. Prints the full evidence chain for one package (for debugging).
- `cache clean`. Clears the tarball and analysis cache.

### Key flags
| Flag | Default | Meaning |
|---|---|---|
| `--base <ref>` | merge-base with `main`/`master`, else `HEAD` | Base ref |
| `--head <ref>` | working tree | Head ref; `WORKTREE` means uncommitted files |
| `--config <path>` | auto | Config file |
| `--llm` / `--no-llm` | off | Agent annotation |
| `--agent <id>` | `claude` | `claude`, `codex`, or a custom id from config |
| `--perf` | off | Build both refs and diff bundles |
| `--format <list>` | `terminal,json,md,html` | Outputs |
| `--out <dir>` | `.bumpscope/` | Report directory |
| `--fail-on <sev>` | `none` (local), `critical` (ci) | Exit 1 if any finding ≥ severity |
| `--offline` | off | Use the cache only; no registry fetch |
| `--max-packages <n>` | 200 | Safety cap |

### Exit codes
- `0`: completed, nothing at or above `--fail-on`
- `1`: completed, findings at or above `--fail-on`, or a perf budget exceeded with `perf.failOnBudget`
- `2`: incomplete analysis (e.g. a lockfile parse failed or tarballs were unavailable). The report is still written.
- `3`: tool or config error

---

## 4. Configuration (`bumpscope.config.ts`)

Validated with zod (`packages/core/src/config/schema.ts`). JSON, `.mjs` and `.ts` are supported; TS configs load via `jiti`.

```ts
import { defineConfig } from "bumpscope";

export default defineConfig({
  framework: "react",                     // "react" | "angular" (future) | "auto"
  root: ".",
  tsconfig: "tsconfig.json",
  entries: ["src/main.tsx"],              // app entry points (used for global blast radius)
  lockfile: "../../pnpm-lock.yaml",       // optional; found automatically (here, then ancestors up to the repo root, then a single one below)

  // 1. Routes: user declares where route paths live
  routes: [
    { kind: "react-router-object", files: ["src/routes/index.tsx"] },   // createBrowserRouter([...]) / RouteObject[]
    { kind: "react-router-jsx",    files: ["src/App.tsx"] },            // <Route path element />
    { kind: "nextjs-app",          dir: "app" },                        // file-system routes
    { kind: "manual", map: { "/reports": "src/pages/Reports.tsx" } },   // escape hatch
  ],
  // Inline annotation also supported anywhere:  // @bumpscope-route /settings/billing

  // Shared component libraries (Storybook lives in the library, not the app)
  componentLibraries: [
    {
      package: "@acme/ui",
      storybook: {
        url: "https://ui.acme.dev/storybook",       // deployed library Storybook
        index: "https://ui.acme.dev/storybook/index.json", // optional: resolve component → story ids
      },
      tokens: ["dist/tokens.css", "dist/tokens.json"],      // diffed between versions
    },
  ],

  // 2. Micro-frontends (Module Federation)
  moduleFederation: {
    role: "host",                                   // "host" | "remote" | "both"
    configFiles: ["webpack.config.js"],             // or rsbuild/vite config; auto-detected if omitted
    peers: [                                        // the other side(s) of the federation
      { name: "reports", versions: "./mf/reports.shared.json" },      // file with { "react": "18.3.1", ... }
      { name: "billing", manifest: "https://cdn.acme.dev/billing/mf-manifest.json" },
    ],
  },

  criticalPackages: ["react", "react-dom", "react-router", "react-router-dom", "@tanstack/react-query", "redux", "@reduxjs/toolkit"],
  ignore: ["@types/*", "eslint*", "prettier"],      // still listed, severity forced to info

  severityOverrides: [{ package: "date-fns", minimum: "medium" }],
  grouping: { families: true, groups: [{ name: "React", packages: ["react", "react-dom"] }] }, // one finding for libraries released together

  // 4. Performance thresholds
  perf: {
    buildCommand: "pnpm build",
    statsSource: "auto",                            // "webpack-stats" | "vite-manifest" | "esbuild-metafile" | "auto"
    budgets: {
      totalGzipDeltaKb: 25,
      totalGzipDeltaPct: 5,
      routeGzipDeltaKb: 15,
      routeGzipDeltaPct: 10,
      newDuplicatePackages: 0,
    },
    lighthouse: { enabled: false, startCommand: "pnpm preview", baseUrl: "http://localhost:4173", topRoutes: 5 },
    failOnBudget: false,
  },

  // 3. LLM over ACP (off by default)
  llm: {
    enabled: false,
    agent: "claude",
    agents: {
      claude: { command: "npx", args: ["-y", "@agentclientprotocol/claude-agent-acp@0.115.0"] },
      codex:  { command: "npx", args: ["-y", "@agentclientprotocol/codex-acp@2.13.0"] },
    },
    maxPackages: 15,                                // only top-N risky packages go to the agent
    timeoutSec: 300,
    fallback: "headless",                           // "headless" | "none": use `claude -p` / `codex exec` if ACP fails
  },

  ci: { provider: "auto", comment: "sticky", artifacts: true },
  network: { changelogs: true, osv: false, privatePackages: [] }, // osv is opt-in: it sends package names and versions to api.osv.dev; privatePackages (globs) are never sent
});
```

---

## 5. Architecture

```
            ┌───────────── input resolution ─────────────┐
 CLI / CI → │ GitRefs (local) | GitHubPR | GitLabMR       │ → base/head SHAs or WORKTREE
            └──────────────────────┬──────────────────────┘
                                   ▼
  S1 ChangeDetector   lockfile + package.json diff → ChangeSet (direct + transitive, semver class, advisories)
                                   ▼
  S2 ChangeIntel      tarball fetch (cached) → ApiDiff, PropsDiff, ManifestDiff, TokenDiff, Changelog excerpt
                                   ▼
  S3 UsageScanner     [FrameworkAdapter] imports, JSX/template usage, props used → UsageSite[]
                                   ▼
  S4 ImpactGraph      module graph + RouteExtractor + MF checker → component → route chains
                                   ▼
  S5 SeverityEngine   rule table → Finding[] (severity + confidence + evidence)
                                   ▼
  S6 AgentAnnotator   (optional, ACP) → AgentAnnotation[] (behavioural risk, test checklist)
                                   ▼
  S7 PerfAnalyzer     (optional) build base/head → per-route bundle deltas vs budgets
                                   ▼
  S8 Reporters        terminal | JSON | Markdown | HTML | Playwright tags | GitLab Code Quality
                                   ▼
            Publisher: local files | GitHub sticky comment | GitLab MR note
```

Each stage is a pure-ish function `(ctx, input) => Promise<output>` with typed output. Stage outputs are cached under `.bumpscope/cache/<hash>` keyed by input hash, so re-runs are fast.

### Monorepo layout (pnpm workspaces)

```
bumpscope/
├─ packages/
│  ├─ core/                 # pipeline, types, config, severity engine, reporters
│  │  └─ src/
│  │     ├─ config/         # zod schema, loader, defineConfig
│  │     ├─ git/            # ref resolution, `git show`, worktree mgmt
│  │     ├─ lockfiles/      # npm, pnpm, yarn-classic, yarn-berry parsers → normalized graph
│  │     ├─ intel/          # tarball cache, d.ts diff, manifest diff, tokens diff, changelog
│  │     ├─ graph/          # module graph, reverse BFS, global blast radius
│  │     ├─ mf/             # Module Federation config reader + compatibility checker
│  │     ├─ severity/       # rules, scoring
│  │     ├─ perf/           # stats adapters, route-chunk mapping, budgets, lighthouse runner
│  │     ├─ report/         # terminal, json, md, html, playwright, codequality
│  │     └─ types.ts        # shared data model (see §6)
│  ├─ framework-react/      # FrameworkAdapter for React (+ Next.js route kinds)
│  ├─ framework-angular/    # placeholder, implements interface later (see §12)
│  ├─ agent-acp/            # ACP client, agent registry, prompt contract, headless fallback
│  ├─ ci/                   # CiProvider: local, github, gitlab
│  └─ cli/                  # `bumpscope` bin (commander), wires everything; this is the published package
├─ fixtures/                # small real apps used by integration tests (see §13)
├─ docs/
├─ .github/workflows/       # ci.yml, release.yml (changesets version PR; publishing is manual)
├─ action.yml               # GitHub composite action
├─ templates/gitlab-ci.yml  # include-able GitLab job
└─ CLAUDE.md
```

Publishing: only `bumpscope` (packages/cli) is published initially, bundled with `tsup`, with internal packages inlined. Split into scoped packages (`@bumpscope/core` …) once plugin authors need them.

### Tech stack (pin these; versions as of 2026-12-05)
- Node `^22.22.3 || ^24.15.0 || >=26.0.0` (the strictest runtime dependency floor, `@angular/compiler` and `pacote`; keep `engines` equal to it), TypeScript strict, ESM only, pnpm 12 (`packageManager`). **Pin `typescript@5.x`**: TypeScript 7 (native port) ships no JS compiler API (`preProcessFile`, `createProgram`), which S2/S3 need.
- `ts-morph@28` (TS AST, symbol resolution); `typescript` peer-ish (bundled for d.ts diff)
- `dependency-cruiser@18` (optional fast module graph; fall back to ts-morph resolution)
- `semver@7`, `zod@4`, `commander@15`, `jiti` (TS config loading)
- Lockfiles: `@pnpm/lockfile.fs` (or plain `yaml` parse of `pnpm-lock.yaml`), `@yarnpkg/lockfile` (classic), `@yarnpkg/parsers` (berry); npm lock v2/v3 is plain JSON
- Tarballs: `pacote` (respects `.npmrc`, never runs scripts)
- `@agentclientprotocol/sdk@2.12.x`, new fluent `client()` API, **not** the deprecated `ClientSideConnection`
- CI: `@octokit/rest@22`, `@gitbeaker/rest@44`
- Tests: `vitest`; HTML report: a single self-contained file built with Preact + inline CSS (no CDN)

---

## 6. Data model (`packages/core/src/types.ts`)

```ts
export type Severity = "critical" | "high" | "medium" | "low" | "info" | "unknown";
export type Confidence = "high" | "medium" | "low";
export type BumpKind = "major" | "minor" | "patch" | "prerelease" | "added" | "removed" | "replaced";

export interface PackageChange {
  name: string;
  from?: string; to?: string;
  bump: BumpKind;
  direct: boolean;                    // declared in the app's package.json
  dependencyType?: "prod" | "dev" | "peer" | "optional";
  introducedBy: string[][];           // paths from direct deps for transitive changes
  advisoriesFixed: string[];          // GHSA/CVE ids (OSV)
  isComponentLibrary: boolean;
  isCritical: boolean;
}

export interface ChangeSet { base: string; head: string; packageManager: "npm" | "pnpm" | "yarn" | "yarn-berry"; changes: PackageChange[]; }

export interface ApiChange {
  package: string; entry: string;     // export subpath, e.g. "@acme/ui/button"
  symbol: string;
  kind: "removed" | "added" | "signature-changed" | "type-narrowed" | "made-required"
      | "default-export-changed" | "deprecated";
  detail: string;                     // human-readable diff
  props?: { removed: string[]; madeRequired: string[]; typeChanged: string[] }; // for React components
}

export interface ManifestChange { field: "peerDependencies" | "engines" | "exports" | "sideEffects" | "type" | "main" | "module"; before: unknown; after: unknown; }
export interface TokenChange { token: string; kind: "removed" | "value-changed" | "added"; before?: string; after?: string; }

export interface PackageIntel {
  change: PackageChange;
  api: ApiChange[]; manifest: ManifestChange[]; tokens: TokenChange[];
  changelog?: { source: "tarball" | "github-release"; excerpt: string; breakingLines: string[] };
  typesAvailable: boolean;            // false → findings capped at "unknown"/low confidence
}

export interface UsageSite {
  package: string; symbol: string; entry?: string /* module specifier, e.g. "@acme/ui/button" */; file: string; line: number; column: number;
  kind: "import" | "jsx" | "hook-call" | "call" | "css-import" | "token-ref" | "template-element" | "dynamic-import";
  propsUsed?: string[];
}

export interface RouteRef { path: string; file: string; source: "config" | "annotation" | "filesystem" | "mf-exposed"; }

export interface ImpactChain { usage: UsageSite; chain: string[]; route?: RouteRef; global: boolean; } // chain = file path list usage → route file

export interface Evidence { type: "lockfile" | "usage" | "api-diff" | "props-diff" | "manifest" | "token" | "changelog" | "mf-compat" | "perf" | "agent"; ref: string; text: string; }

export interface Finding {
  id: string;                         // stable hash(package, symbol, file, rule)
  package: string; rule: string;
  packages?: string[];                // grouped finding: every member (package = the lead)
  severity: Severity; confidence: Confidence;
  title: string;
  affectedRoutes: RouteRef[]; affectedComponents: string[]; global: boolean;
  evidence: Evidence[];
  storybookLinks?: string[];
  agent?: AgentAnnotation;
}

export interface AgentAnnotation {
  agent: string; model?: string;
  risk: Severity; rationale: string;
  behaviouralConcerns: string[];
  manualChecks: { route?: string; steps: string[] }[];
  citations: string[];                // MUST reference evidence refs or file:line; uncited claims dropped
}

export interface RouteImpactSummary { route: RouteRef; maxSeverity: Severity; findings: string[]; perf?: RoutePerfDelta; }
export interface RoutePerfDelta { gzipBeforeKb: number; gzipAfterKb: number; deltaKb: number; deltaPct: number; overBudget: boolean; }

export interface Report {
  schemaVersion: 1; tool: { name: string; version: string };
  changeSet: ChangeSet; findings: Finding[]; routes: RouteImpactSummary[];
  perf?: { totalDeltaKb: number; totalDeltaPct: number; duplicates: { name: string; versions: string[] }[]; budgetsExceeded: string[] };
  mf?: { peer: string; package: string; problem: string; severity: Severity }[];
  coverage: { packagesAnalyzed: number; packagesWithoutTypes: string[]; unresolvedImports: number; routesDiscovered: number; notes: string[] };
  complete: boolean;
}
```

The JSON report schema is a public contract. Bump `schemaVersion` on breaking changes and publish a JSON Schema at `docs/report.schema.json`, generated from zod.

---

## 7. Stage implementation details

### S1. ChangeDetector (`core/lockfiles`, `core/git`)
- Resolve refs. Local default: base = `git merge-base HEAD origin/main` (fallback `main`, `master`, `HEAD~1`); head = `WORKTREE`. CI: from the provider (§9).
- Read `package.json` + lockfile at each ref with `git show <ref>:<path>`, and from disk for WORKTREE. Support monorepos: find every workspace `package.json` and analyze each app workspace that changed. Library workspaces are reported but get no routes.
- Lockfile location (`changes/locate.ts`): the configured `lockfile`, else one in the analysis root, else the nearest ancestor up to the repo root (a workspace lockfile, read as `<ref>:./../../x`), else a single one in a subdirectory (several → note, no guess). An ancestor lockfile is shared with sibling projects, so it is scoped to the closure of this project's direct dependencies (`scopeLockfile`, by name); a subdirectory lockfile limits the manifests to that directory. `bumpscope ci` also compares an ancestor lockfile directly, because `git diff --relative` does not list it.
- Normalize every lockfile into `Map<name, Set<version>>` plus a dependency edge list, so transitive `introducedBy` paths can be computed with BFS from the root's direct deps.
- Linked workspace libraries (`workspace:*`, `link:`, `file:`) have no installed version. Parsers record workspace member directories (`NormalizedLockfile.workspaces`: pnpm `importers`, npm `packages` keys without `node_modules/`, Yarn Berry `@workspace:` resolutions; Yarn 1 has none), and the detector reads each member's `package.json` and adds `name → dependencies/optionalDependencies` edges (dev dependencies of a library do not reach the app). Scoping walks through them, so `introducedBy` reads `@acme/ui → lodash`. `DetectResult.linked` = the linked libraries the project reaches.
- Classify with `semver.diff`. A package appearing or disappearing is `added`/`removed`. An alias swap (`npm:`) is `replaced`.
- If a lockfile is missing or out of sync with package.json, fall back to the package.json ranges, set `complete=false` and add a coverage note.
- Advisories (opt-in `network.osv`): batch query `https://api.osv.dev/v1/querybatch` for the `from` versions; an advisory counts as fixed if it's absent for `to`.

### S2. ChangeIntel (`core/intel`)
- Fetch both tarballs with `pacote.extract` into `~/.cache/bumpscope/pkgs/<name>@<ver>` (content-addressed). **Never run lifecycle scripts.**
- **API diff**: resolve the entry points from the `exports` map (each subpath), or from `types`/`typings`/`main`. Build a TS `Program` per version over those `.d.ts` files. For each exported symbol, compare declarations:
  - removed / added / deprecated (`@deprecated` JSDoc)
  - function signatures: parameter count, optionality, param/return type text (normalized via `checker.typeToString` with `NoTruncation`)
  - **React components**: detect components (function returning `JSX.Element`/`ReactNode`, `FC<P>`, `ForwardRefExoticComponent<P>`, `MemoExoticComponent`) and diff the props type member by member: removed, made required, type changed.
  - `@types/<pkg>` is used when the package has no bundled types.
  - No types at all → `typesAvailable=false`; downstream findings become `unknown` with an explanation.
- **Manifest diff**: `peerDependencies` (for example, a new React major required), `engines`, `exports` (removed subpaths break deep imports), `sideEffects`, `type`, `main`/`module`.
- **Token diff** (component libraries): parse CSS custom properties (`--x: value`) and token JSON from the configured files; diff names and values.
- **Changelog**: first `CHANGELOG.md` from the `to` tarball, sliced between the versions; else GitHub releases between tags (opt-in network). Extract "breaking" lines with a heuristic (headings or lines containing BREAKING, removed, renamed, no longer, deprecated). Store the excerpt, capped at 8k chars per package.

### S3. UsageScanner (`framework-react`)
Uses ts-morph with the project's tsconfig (paths/aliases resolved).
- Collect import declarations, `export … from` re-exports (follow internal barrels), namespace imports (`import * as UI`), `require`, dynamic `import()` with string literals (non-literal → coverage note).
- For each imported symbol, find references: JSX elements (`<Button size="sm">` → `propsUsed: ["size"]`; spread props → mark `propsUsed: ["*"]`), calls (hooks are calls whose name starts with `use`), member access on namespaces.
- CSS: `import "@acme/ui/styles.css"`, and `var(--token)` references in `.css`/`.scss`/CSS-in-JS template literals for token diffs.
- Usage of *transitive-only* packages is typically none. Their impact flows through the direct dependency in `introducedBy`, so attribute it to the direct package's usage sites with lower confidence. Implemented: the scan covers the `introducedBy` roots (changed or not, linked libraries included, dev-only roots excluded) and `transitive-only` receives their sites (`RuleInput.via`); major/minor/added/removed changes get those sites as affected components and routes, patch/prerelease only cite them as evidence (avoids flooding every route with deep patches). Severity stays info/low.

### S4. ImpactGraph (`core/graph`, `framework-react/routes`, `core/mf`)
- **Module graph**: build file → imported files (internal only) via ts-morph module resolution, or dependency-cruiser JSON when it's available (faster on big repos). Keep a reverse adjacency list.
- **Route extraction** (`RouteExtractor` per `routes[].kind`):
  - `react-router-object`: find `createBrowserRouter`/`createHashRouter`/`useRoutes` calls or arrays typed `RouteObject[]`; walk the objects, join nested `path` values, and resolve `element: <X/>`, `Component: X` and `lazy: () => import("./x")` to files.
  - `react-router-jsx`: walk `<Routes>/<Route path element>` trees, joining nested paths.
  - `nextjs-app` / `nextjs-pages`: file-system conventions (`page.tsx`, `layout.tsx` → layouts are "global for subtree").
  - `manual` map and `// @bumpscope-route <path>` annotations.
- **Reverse BFS** from each `UsageSite.file` to route files. Record the shortest chain for the explanation. Cap depth at 50 and log cycles.
- **Global blast radius**: files reachable from `entries` *outside* any route element (app shell, providers, root layout), plus anything in `criticalPackages`, mark findings `global: true` → "all routes".
- **Storybook links**: for affected component-library symbols, resolve story ids from the library's Storybook `index.json` (match `title`/`componentPath`/export name). Otherwise link `${url}/?path=/docs/` search. Show these in the report so devs can see the library-side change in isolation.
- **Module Federation checker** (`core/mf`):
  - Read `shared` from the ModuleFederationPlugin (webpack / `@module-federation/enhanced`), rsbuild or the vite federation plugin config. Static AST read; never execute the config. If it can't be read statically, require `moduleFederation.shared` inline.
  - Load peer versions from `peers[].versions` (JSON) or `peers[].manifest` (mf-manifest.json `shared` section).
  - After the upgrade, for each shared package: `singleton` + major mismatch across host/remotes → **critical**; `requiredVersion` not satisfied by a peer → **high**; `strictVersion` violations → **critical**; minor drift on a singleton → **medium**.
  - For a remote app, exposed modules (`exposes`) are treated as routes of `source: "mf-exposed"`.

### S5. SeverityEngine (`core/severity`)
A rule table evaluated per package × usage. The highest matching rule wins, then `severityOverrides` apply. Every rule records its evidence.

| Rule id | Condition | Severity | Confidence |
|---|---|---|---|
| `mf-singleton-mismatch` | MF checker problem | critical/high | high |
| `api-removed-used` | used symbol removed / export subpath removed | critical | high |
| `prop-removed-used` | used prop removed, or made required and not passed | critical | high |
| `signature-changed-used` | used function/hook signature changed | high | medium |
| `prop-type-changed-used` | used prop type changed | high | medium |
| `peer-dep-unsatisfied` | new peer range not satisfied by installed versions | high | high |
| `critical-package-major` | `criticalPackages` major bump | high + global | medium |
| `major-used-no-api-diff` | major bump, used, no API diff found | medium | low |
| `token-changed-used` | referenced design token removed (high) / value changed (medium) | high / medium | high / medium |
| `component-lib-minor-used` | component library minor bump with used components | medium | low |
| `changelog-breaking-mentions-used-symbol` | breaking changelog line mentions a used symbol name | high | medium |
| `deprecated-used` | used symbol newly deprecated | low | high |
| `minor-patch-used` | minor/patch, used, no diff | low | low |
| `transitive-only` | transitive change, no direct usage; attributed to the usage of its `introducedBy` roots | info (low if major) | low |
| `no-types` | used but no types available | unknown | low |
| `dev-only` | devDependency (build/test tooling) | info, except bundler/compiler majors → medium "build pipeline" |

Route severity = max of its findings. Report order: critical → unknown, then by number of routes affected.

**Grouping** (`severity/group.ts`, config `grouping`): after S5, package-level findings (the fallback rules plus `critical-package-major`, `dev-only`, `replaced`, `advisory-fixed`) of libraries that move together are collapsed into one finding per (group, rule, severity), when at least two match. Group = the first configured `grouping.groups` entry matching the name, else (`grouping.families`, default true) the npm scope + bump kind + majors for a major, else for a transitive change its first `introducedBy` root (`N packages via X`). Symbol/prop/peer findings are never grouped. The grouped finding: `package` = lead (most affected files), `Finding.packages` = all members (optional field, schema v1 compatible), union of routes/files/evidence (usage evidence capped at 8), lowest confidence.

### S6. AgentAnnotator via ACP (`agent-acp`). Optional
**Why ACP:** one client, interchangeable agents (`claude-agent-acp`, `codex-acp`, or any ACP agent such as Gemini CLI). The agent reads the repo itself to judge behaviour that static analysis can't see (default value changes, styling/layout, timing, a11y, focus management, SSR).

**Flow per run**
1. Choose candidates: the top `llm.maxPackages` packages by severity, plus all `unknown` items that have usage.
2. Spawn the agent process (`llm.agents[agent]`) with `cwd = repo root`.
3. ACP `initialize`, advertising `fs.readTextFile: true`, `fs.writeTextFile: false`, `terminal: false`.
4. One session per run. Send one prompt per package (keeps context small); include the evidence bundle as JSON.
5. Collect text with `session.readText()`, extract the fenced ```json block, validate with zod (`AgentAnnotationSchema`), and retry once with the validation error appended. On a second failure, record `agent: failed` and continue.
6. Post-filter: drop claims whose `citations` don't match a known evidence ref or an existing `file:line`. The agent may raise or lower the *displayed* severity, but the deterministic severity is always shown alongside it.

**Client permissions (hard rules)**
- `session/request_permission` → select the option whose kind is `reject_once`/`reject_always`, for every tool except read/search tools. Never allow edits, shell or network fetches.
- `fs/read_text_file` → serve only paths inside the repo root and not matching `.env*`, `*.pem`, `.npmrc`, `**/secrets/**`; otherwise return an error.
- `fs/write_text_file` and `terminal/*` → not advertised; reject if called.

**Code sketch** (verify against the SDK examples when implementing; the API is fluent `client()`):
```ts
import * as acp from "@agentclientprotocol/sdk"; // NOTE: sketch only. The installed SDK (2.12.1) differs in detail: see packages/agent-acp/src/acp.ts for the working code (client().onRequest(...).connectWith(stream, cx => cx.request("initialize") ...), cx.buildSession(cwd).withSession(s => s.prompt(p) + s.readText()), RequestError for refusals).
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";

export async function runAcp(agent: AgentSpec, cwd: string, prompts: string[]): Promise<string[]> {
  const proc = spawn(agent.command, agent.args, { cwd, stdio: ["pipe", "pipe", "inherit"], env: agentEnv(agent) });
  const stream = acp.ndJsonStream(Writable.toWeb(proc.stdin!), Readable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>);
  try {
    return await acp.client({ name: "bumpscope" })
      .onRequest("session/request_permission", async (p) => ({ outcome: pickReject(p.options) }))
      .onRequest("fs/read_text_file", async (p) => ({ content: await safeRead(cwd, p.path, p.line, p.limit) }))
      .connectWith(stream, async (cx) => {
        await cx.request("initialize", {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false },
        });
        return cx.buildSession(cwd).withSession(async (session) => {
          const out: string[] = [];
          for (const p of prompts) { void session.prompt(p); out.push(await session.readText()); }
          return out;
        });
      });
  } finally { proc.kill(); }
}
```

**Headless fallback** (`llm.fallback: "headless"`): `claude -p --output-format json --permission-mode plan` / `codex exec --json --sandbox read-only`, behind the same `AgentRunner` interface:
```ts
interface AgentRunner { id: string; annotate(bundle: EvidenceBundle): Promise<AgentAnnotation | AgentFailure>; }
```

**Prompt contract** (`agent-acp/src/prompts/annotate.md`, versioned):
- Role: read-only upgrade reviewer. Must not modify files.
- Input: `PackageIntel` (trimmed), `UsageSite[]` (≤ 50, grouped by file), affected routes, changelog excerpt.
- Task: (a) behavioural risks for *these* usages, (b) concrete manual checks per route (steps a dev can follow), (c) a risk level with rationale.
- Output: exactly one ```json block matching `AgentAnnotation`; every concern cites `file:line` or an evidence ref.
- Auth: rely on whatever auth the agent CLI already has (subscription or API key env). Document `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `CODEX_API_KEY` passthrough for CI. Only allow-listed env vars are forwarded.
- Privacy: print what will be sent (`--llm-dry-run` writes the bundles to `.bumpscope/llm/` without calling anything).

### S7. PerfAnalyzer (`core/perf`). Optional, `--perf`
- Create a base checkout with `git worktree add .bumpscope/wt-base <base>`, then install there (`npm ci` / `pnpm i --frozen-lockfile` / `yarn --immutable`, with `--ignore-scripts` unless `perf.allowScripts`). Build both with `perf.buildCommand`. Head uses the current tree.
- Stats adapters → normalized `{ chunk, files, gzip, brotli, modules[] }`:
  - webpack: `--json` stats or `webpack-stats.json`
  - vite/rollup: `build.manifest: true` + emitted file sizes (computed gzip/brotli with zlib)
  - esbuild/Angular: metafile / `stats.json`
- Route ↔ chunk mapping: a route's lazy import target file → the chunk containing it. Each route's cost = its chunk plus its non-shared static imports. The entry chunk counts toward "global".
- Duplicates: the same package name at >1 version in the final bundle modules.
- Static hints (no build needed): `sideEffects` removed, ESM → CJS-only, new large dependencies (compare tarball `unpackedSize` and dependency count), polyfill packages added.
- Compare against `perf.budgets`; anything over budget is a finding with rule `perf-budget-exceeded` (high) plus per-route deltas in the summary.
- Lighthouse (opt-in): start the app with `startCommand`, run `@lhci/cli`-equivalent collection on the top N affected routes for base and head, and diff LCP/TBT/CLS. This stays opt-in because it is slow and noisy; run 3× and take the median.

### S8. Reporters (`core/report`)
- **Terminal**: summary line + top 10 routes table + "Coverage gaps" section.
- **JSON**: the `Report` object (public contract).
- **Markdown**: for MR/PR comments. Starts with the hidden marker `<!-- bumpscope:report -->`, ≤ 60k chars, collapsible `<details>` per route.
- **HTML**: single self-contained file. Filters by severity, route and package; evidence chains; Storybook links; perf charts.
- **Playwright**: `.bumpscope/affected-routes.json` + `--grep` string from route → tag mapping (`tags` config or the convention `@route:/reports`).
- **GitLab Code Quality**: optional `gl-code-quality-report.json` so findings appear in the MR widget.

---

## 8. Framework adapter interface (key to Angular support)

```ts
// packages/core/src/adapter.ts (as implemented; also optional extraFiles, criticalPackages, refineUsages, see docs/adapters.md)
export interface FrameworkAdapter {
  id: "react" | "angular" | string;
  detect(deps: Set<string>): boolean;          // from head manifest dependency names
  components: ComponentDetector;               // props of an exported symbol in a package .d.ts (React: FC/forwardRef/class props; Angular: ɵcmp inputs)
  analyzeSource(snapshot: SourceSnapshot, input: { packages: Set<string>; config: Config }): Promise<SourceAnalysis>;
}
// SourceSnapshot = in-memory { files, tsconfig } at one git ref (no checkout needed).
// SourceAnalysis = { usages, routes, graph (file -> internal imports), globalFiles, unresolvedImports, notes }.
// The adapter only parses. The core does the generic API diff (using the adapter's ComponentDetector),
// reverse BFS, global blast radius and rules.
```
The core never imports framework packages directly. Adapters register through `packages/cli/src/adapters.ts`.

---

## 9. CI providers (`packages/ci`)

```ts
// packages/ci/src/types.ts (as implemented)
export interface CiProvider {
  id: "local" | "github" | "gitlab";
  detect(env: NodeJS.ProcessEnv): boolean;
  resolveRefs(git?: GitService): Promise<{ base?: string; head?: string }>;   // GitHub diffs against the merge-base
  publish(markdown: string, report: Report): Promise<PublishResult>;          // create-or-update; "cannot post" → { status: "skipped" }, never throws for 401/403/no token
}
```
- **local**: refs from flags/merge-base; publishing = files only.
- **github**: detect `GITHUB_ACTIONS`. Refs from `GITHUB_EVENT_PATH` (`pull_request.base.sha` / `head.sha`); needs `fetch-depth: 0`. Token: `GITHUB_TOKEN` with `pull-requests: write`. Sticky comment: find a comment containing the marker → update, else create (`@octokit/rest`). Also writes `$GITHUB_STEP_SUMMARY`.
- **gitlab**: detect `GITLAB_CI`. Refs: `CI_MERGE_REQUEST_DIFF_BASE_SHA` and `CI_COMMIT_SHA`; MR: `CI_PROJECT_ID` + `CI_MERGE_REQUEST_IID`; API `CI_API_V4_URL`. Token: `BUMPSCOPE_GITLAB_TOKEN` (project access token, `api` scope); `CI_JOB_TOKEN` can't post notes. Sticky note via `@gitbeaker/rest` MergeRequestNotes. Self-hosted GitLab works via `CI_API_V4_URL`.
- Ship `action.yml` (composite: setup-node, `npx bumpscope@<ver> ci`, upload artifact) and `templates/gitlab-ci.yml` (`rules: if $CI_PIPELINE_SOURCE == "merge_request_event"`, `changes: [package.json, "**/package.json", "*lock*"]`).
- Skip quickly (exit 0 with a short note) when the change set touches no package manifests or lockfiles.

---

## 10. Security and privacy
- Never execute package code: `pacote` extraction only, `--ignore-scripts` for perf installs, configs read via AST rather than `require` (except the tool's own TS config via jiti).
- No source leaves the machine unless `--llm` is on. With `--llm`, only the evidence bundle plus the files the agent explicitly reads (served by our guarded `fs/read_text_file`) leave it.
- Secret redaction in bundles and comments (regex set for tokens/keys + `.env` denylist).
- Tokens only from env; never logged. A `--verbose` log masks them.
- Supply chain: publishing is manual for now (decided 2026-12-07; no npm provenance, which needs a CI publish), pin agent adapter versions in default config, Renovate on this repo itself (dogfood bumpscope on its own PRs).

---

## 11. Performance targets for the tool itself
- 2k-file React app, 30 changed packages, no `--perf`/`--llm`: **< 30 s cold, < 8 s warm** (cache).
- Memory < 1.5 GB. Use a single ts-morph `Project`, and avoid `getPreEmitDiagnostics`.
- Parallelize tarball fetch (p-limit 8) and per-package d.ts diffs (worker_threads when > 20 packages).

---

## 12. Angular support (future milestone. Design for it now)
The `framework-angular` adapter needs:
- **API surface**: Angular library `.d.ts` files carry `static ɵcmp: i0.ɵɵComponentDeclaration<Cls, "selector", ..., {inputs}, {outputs}, ...>` and `ɵdir`/`ɵpipe` declarations. Parse the type arguments to get selector, inputs and outputs, then diff them like React props (removed input, renamed selector, output removed). Also diff `NgModule` exports and provider tokens.
- **Usage**: parse component templates (inline `template` and `templateUrl` HTML) with `@angular/compiler`'s `parseTemplate`; match element and attribute selectors to library components and directives, and record the bound inputs (`[size]`, `size="sm"`) and outputs. Also check TS imports in `imports: []` of standalone components/NgModules, DI tokens (`inject(X)`, constructor params) and pipes in templates.
- **Routes**: `Routes` arrays (`provideRouter(routes)`, `RouterModule.forRoot/forChild`) with `path`, `component`, `loadComponent: () => import()`, `loadChildren` (recurse into child route files).
- **Global**: `app.config.ts` providers, root `AppComponent`, `AppModule`.
- **Perf**: Angular CLI `ng build --stats-json` (esbuild metafile); lazy chunks map via `loadComponent`/`loadChildren`.
- **Critical packages default**: `@angular/core`, `@angular/router`, `@angular/common`, `rxjs`, `zone.js`, `@angular/material`/CDK.
Nothing in core may assume JSX, React or hooks. Keep React-specific code inside `framework-react`.

---

## 13. Testing strategy
- **Unit** (vitest): lockfile parsers (fixtures for npm v2/v3, pnpm v6/v9, yarn classic/berry), semver classification, d.ts diff cases (one fixture pair per `ApiChange.kind`), props diff, route extractors (each `kind`), MF checker matrix, severity rules (table-driven), budget evaluation, markdown size limits.
- **Integration**: `fixtures/` apps with committed lockfiles and git history built by a setup script:
  - `react-router-vite/`: object routes + lazy routes + a fake `@fixture/ui` component library (local tarballs v1.0.0 → v2.0.0 with removed prop, made-required prop, token change)
  - `react-router-jsx-webpack/`: JSX routes, webpack stats
  - `nextjs-app/`: app router
  - `mf-host/` + `mf-remote/`: Module Federation singleton mismatch
- **Golden tests**: report JSON snapshot per fixture (stable ids, sorted output, no timestamps in snapshot mode via `BUMPSCOPE_DETERMINISTIC=1`).
- **No network in tests**: a local registry (`verdaccio` in-process) or pre-seeded `~/.cache/bumpscope` from `fixtures/registry/`.
- **ACP tests**: a fake ACP agent built with the SDK's `agent()` API, connected in-process (`client.connect(agentApp)`), scripted to return valid/invalid JSON, request write permission (must be rejected), and read `.env` (must be refused).

---

## 14. Repo conventions (for Claude Code and contributors)
- Commands: `pnpm i`, `pnpm build`, `pnpm test`, `pnpm test:int`, `pnpm lint` (eslint + prettier), `pnpm typecheck`, `pnpm dev -- analyze --base HEAD~1` (runs CLI via tsx against cwd), `pnpm fixtures:setup`.
- TypeScript `strict`, no `any` except at JSON boundaries (validate with zod right away).
- Pure functions per stage; IO (git, fs, network, process) only through `ctx` services so tests can fake them.
- Every finding must carry at least one `Evidence`. No evidence → don't emit.
- Stable ordering everywhere (sort by severity, package, file, line) so reports and snapshots are deterministic.
- Errors: a stage failure degrades to `complete=false` + a coverage note; only config errors throw.
- Logging via `ctx.log` (levels; `--verbose`, `--json-logs` for CI).
- Changesets for versioning; conventional commits; every PR updates `docs/` when CLI flags or config change.
- When unsure about a third-party API (ACP SDK, pacote, ts-morph), read the installed package's `.d.ts` or examples first. Don't guess.

---

## 15. Roadmap
- **M0: skeleton**: monorepo, config schema, CLI wiring, git ref resolution, npm + pnpm lockfile diff, terminal/JSON output.
- **M1: React MVP**: d.ts + props diff, usage scanner, react-router object/JSX route extraction, severity engine, Markdown/HTML reports. Dogfood on one real app.
- **M2: CI**: GitHub + GitLab providers, sticky comments, action + GitLab template, yarn lockfiles, Playwright tags.
- **M3: micro-frontends + component libraries**: MF checker with peer versions, token diff, Storybook links, Next.js routes.
- **M4: perf**: worktree builds, stats adapters, route budgets, duplicate detection; Lighthouse opt-in.
- **M5: agents**: ACP annotator (Claude + Codex), headless fallback, dry-run, citation filtering.
- **M6: Angular adapter** (§12).
- Later: Vue adapter, codemod suggestions, a VS Code view of the report, an MCP server exposing `bumpscope` results to agents.

---

## 15a. Implementation status (update when a milestone lands)
- **M0 done**: monorepo (`packages/core`, `packages/cli`), zod config + jiti loader (`import { defineConfig } from "bumpscope"` is aliased to a shim so it works under npx), git service, lockfile parsers (npm v1/v2/v3, pnpm v5/v6/v9, yarn classic + berry), ChangeDetector (lockfile diff, bump classification, `introducedBy` paths, package.json fallback with `complete=false`), terminal/JSON/Markdown/HTML reporters, `analyze`/`ci`/`init`/`explain`/`cache clean`, exit codes, `docs/report.schema.json` (`pnpm schema`).
- **M1 done**: S2 intel (`core/intel`: pacote source honouring .npmrc, entry resolution from `exports`/`types`/`main`, symbol + prop + signature diff, manifest diff, changelog slice, cache in `.bumpscope/cache/intel`); S3 (`framework-react/usage.ts`: symbols, JSX props incl. spread/children, hooks, namespace members, css imports); S4 (`framework-react/routes.ts` for react-router object + JSX, manual, `@bumpscope-route`; `core/graph` reverse BFS with layout subtrees and global blast radius); the source is loaded into an in-memory project from git refs (`git cat-file --batch`), so no checkout is needed. All rules in `docs/rules.md` except MF/token/perf. Reports show routes.
- **Rule semantics** (see `docs/rules.md`): highest severity wins **per symbol**; package-wide fallback rules only speak when no symbol-level finding exists; `dev-only` is *exclusive* (usage rules never escalate dev tooling). `ignore` forces `info`; `severityOverrides` only raise.
- **M2 done**: `packages/ci` (local/GitHub/GitLab providers; sticky comment via `@octokit/rest` / `@gitbeaker/rest`, marker `<!-- bumpscope:report -->`, step summary, merge-base refs, 401/403 degrade to `skipped`), `bumpscope ci` (auto provider, `--provider`, fast skip when no manifest/lockfile changed, default formats add `playwright`, plus `codequality` on GitLab, comment failure never changes the exit code), Playwright selection (`affected-routes.json`: `@route:<path>` convention + `tags` config; `runAll` when a global finding exists), GitLab Code Quality report, `action.yml`, `templates/gitlab-ci.yml`, `docs/ci-github.md`, `docs/ci-gitlab.md`. Provider tests run the real SDKs against local HTTP servers; `packages/cli/test/ci.e2e.test.ts` runs the CLI in a temp repo.
- **M3 done**: `nextjs-app`/`nextjs-pages` route kinds (`framework-react/src/next.ts`; root layout / `_app` are global files); token diff (`core/intel/tokens.ts`: CSS custom properties + token JSON; `var(--x)` references; stylesheets linked into the module graph) and rule `token-changed-used`; Storybook links (`core/storybook.ts`: `index.json` matching, root-link fallback, `network.storybook`); Module Federation (`core/mf`: static AST read of the bundler config, peers from a versions file or `mf-manifest.json`, compatibility matrix, exposed modules as `mf-exposed` routes, rule `mf-singleton-mismatch`, `Report.mf`). Decisions: MF checks only packages that changed in the upgrade; a peer that cannot be loaded sets `complete=false`; peers come from versions files or manifests (open question 3: both supported); `token-changed-used` is high when a referenced token is *removed*; Storybook index is fetched only when `storybook.index` is configured. Tests: `core/test/m3.test.ts`, `framework-react/test/{next,m3.integration}.test.ts`.
- **M4 done**: `core/perf` (`stats.ts` webpack/Vite-manifest/esbuild-metafile adapters, `build.ts` worktree + frozen script-free install + build, `compare.ts` route/total/duplicate budgets, `hints.ts` static hints). `--perf`, `--base-stats`, `--head-stats` (answers open question 2: a cached base stats file is accepted); `git worktree add/remove` in `GitService`; `Report.perf` extended (before/after, basis, newDuplicates, movers) and `RouteImpactSummary.perf`; rules `perf-budget-exceeded` (high) and `perf-static-hint` (low); `perf.failOnBudget` → exit 1; a side that cannot be measured → `complete=false`. Decisions: a budget is exceeded by the absolute limit, or by the percentage limit only when the delta is ≥ 1 KB; sizes are gzip from emitted files, raw (with a note) when they are missing; Vite manifests cannot detect duplicates. Docs: `docs/perf.md`. Tests: `core/test/perf.test.ts`, `framework-react/test/m4.integration.test.ts` (real worktree build). **Not built**: brotli sizes, worker_threads parallelism. Lighthouse: see **Lighthouse done**.
- **M5 done**: `packages/agent-acp` (ACP client over the SDK's `client()` + `methods`, guarded `fs/read_text_file`, permission policy, env allow-list, headless fallback, prompt v1, zod output schema, retry-once, citation filter) and core `agent/` (candidate selection, evidence bundles, redaction, citation checker, `Annotator` interface wired in `pipeline.ts`; the CLI registers `createAnnotator`). `--llm`, `--no-llm`, `--llm-dry-run`, `--agent`. Decisions: the agent only *annotates* (no agent-created findings), the annotation attaches to the package's primary finding, severities and exit codes stay deterministic, an annotation with no valid citation is rejected, agent failure is a coverage note (never `complete=false`). Docs: `docs/agents.md`. Tests: `packages/agent-acp/test/agent.test.ts` runs a scripted fake ACP agent as a real child process (`fake-agent.mjs`). **Not built**: a total-token cap (open question 5), live runs against the real Claude/Codex adapters (untested).
- **M6 done**: `packages/framework-angular` (`docs/adapters.md`). Library API from `ɵcmp`/`ɵdir`/`ɵpipe` `.d.ts` type arguments (inputs = props by alias, outputs = props named `(alias)`, pipes = a `transform` prop; `ApiChange.selector` records the selector); templates (inline + `templateUrl`) parsed with `@angular/compiler` (loaded lazily) incl. control flow, `*structural` directives and pipes; template selectors are mapped to class symbols in `FrameworkAdapter.refineUsages` after the API diff (unmatched template sites are dropped); scope = standalone `imports` or the declaring `NgModule`s `imports`; `angular-router` routes (`component`, `loadComponent`, `children`, `loadChildren` for route arrays and NgModules); bootstrap targets are global; Angular critical packages are added through `FrameworkAdapter.criticalPackages`; `ng build --stats-json` is located. Core changes: `SourceSnapshot.assets` + `FrameworkAdapter.extraFiles`, `UsageSite.kind: "template-element"` counts like JSX in the prop rules, route helpers (`emitRoutes`, `joinPaths`, …) moved from framework-react to `core/src/routes.ts`. **Not built**: NgModule export / provider-token diffs, computed templates, `angular.json` global styles. Tests: `framework-angular/test/{unit,angular.integration}.test.ts` (fake ng-packagr-style library fixtures). The CLI e2e suite has a 120 s timeout because each tsx spawn takes ~11 s on Windows.
- **OSV done**: `core/osv.ts`. `network.osv` (now **default false**, to match principle 7; it sends package names and versions to `api.osv.dev`) batches `querybatch` for each `from` and `to` version (paged, 500 per request); `PackageChange.advisoriesFixed` = present at `from`, absent at `to`; rule `advisory-fixed` (info, evidence type `advisory`) per package; failure or `--offline` is a coverage note, never `complete=false`. Advisories still open at `to` are not reported. Tests: `core/test/osv.test.ts`, `framework-react/test/osv.integration.test.ts`.
- **@types fallback done**: `core/intel/index.ts` (`atTypesEntries`, `typesPackageName`, `PackageSource.resolve`, `PackageIntel.typesFrom`). Per side: no bundled entries → `@types/<pkg>` at the project's own version if it is in the change set, else the latest `~major.minor` (via `pacote.manifest`; falls back to `major.minor.0`); entries are renamed to the real package; a coverage note says the API came from `@types`. A side without `@types` leaves `typesAvailable=false` (rule `no-types`). Confidences are not lowered. Tests: `core/test/types-fallback.test.ts`.
- **Real-app pass 1** (2026-12-06; a Vite + React app on real packages: react-query 4→5, date-fns 2→3, zustand 4→5, react-router-dom 6.20→6.28, vite 5→6; real npm tarballs, OSV, a real worktree install + `vite build`): found and fixed a false `signature-changed` when a function is a component on one side only, unreadable multi-KB overload text (now clipped), and perf build-failure notes that showed a stack-trace tail instead of the error. Confirmed: zustand's removed default export (critical) matches the real build failure; OSV found 5 fixed vite advisories; perf gave +2.72 KB gzip (+3.3%). **Known gaps found**: (1) option-object keys passed to calls/hooks: fixed, see **Options objects done** below; (2) `perf-static-hint` size used unpacked tarball size (date-fns 6→21 MB): fixed, see **Size hint fixed** below; (3) types that reference a dependency not in the tarball resolved to the *installed* version (wrong for the base side) or `any`: fixed, dependencies are now fetched per side; (4) `use*` hooks that are used only through re-exports are fine, but default-vs-named export migrations are only caught by the removed-export rule.
- **Size hint fixed**: `PackageIntel.unpackedBytes` is replaced by `PackageIntel.code` (`core/intel/codesize.ts`): bytes of loadable JavaScript in one module format (ESM > CJS > UMD; no maps, `.d.ts`, docs, tests), plus `treeShakable` (ESM build + `sideEffects` false or a list). The `size` hint fires only for packages that are not tree-shakable, ≥ 200 KB and grown ≥ 1.5× / 100 KB. date-fns 2→3 now measures 1.73 → 1.72 MB, tree-shakable, no hint. `INTEL_VERSION` 8. Tests: `core/test/codesize.test.ts`, `core/test/perf.test.ts`.
- **Lighthouse done**: `core/perf/lighthouse.ts`. After each side's build (`SideSpec.afterBuild`, while the worktree exists) the app is served with `perf.lighthouse.startCommand`, `perf.lighthouse.command` (default `npx -y lighthouse@13`) runs `runs` times per route, and medians of LCP/TBT/CLS are compared against absolute `budgets` (500 ms / 200 ms / 0.05). Routes are ranked by finding severity, parameterised routes need `paths` overrides, a failed server makes `complete=false`, rule `perf-lighthouse-regression` (medium). `Report.lighthouse` added. Tests: `core/test/lighthouse.test.ts`, `framework-react/test/lighthouse.integration.test.ts` (fake server and Lighthouse runner). Verified by hand on the real app (2026-12-06: real Chrome + `lighthouse@13`, `vite preview`, 1 run per route): both sides measured, `/` TBT 160→418 ms flagged. With `runs: 1` TBT is noisy; keep the default 3 for decisions. Not covered by automated tests.
- **Overloads compared one by one**: `SymInfo.overloads`; a function/class that only gained overloads is not reported; one that only lost overloads becomes `ApiChange.kind: "overload-removed"` → rule `overload-removed-used` (medium, low confidence), because the break depends on which form a call uses (found on zustand 4→5, which dropped the deprecated `create(store)` overload; the app uses the curried form). Replaced or modified overloads stay `signature-changed-used`. `INTEL_VERSION` 9. Tests: `core/test/overloads.test.ts`.
- **Release setup done**: repo `github.com/pravoobi/bumpscope`. `.changeset/` (only `bumpscope` publishes; `@bumpscope/*` are private and inlined); `.github/workflows/ci.yml` (Ubuntu + Windows: typecheck, build, test, schema up to date; changeset status on PRs); `release.yml` only opens/updates the "version packages" PR (Actions may create PRs: repo setting enabled). **Decision (2026-12-07): npm publishing is manual** (`cd packages/cli && pnpm publish`; `prepack` runs tsup and copies the README; pnpm rewrites `workspace:` ranges), so there is no `NPM_TOKEN` and no provenance. `0.1.0` was versioned via PR #1. Version PRs opened with `GITHUB_TOKEN` do not trigger CI. **Published** (2026-12-12): `bumpscope@0.1.0` and `0.1.1` are on npm (a `0.0.0-stage` placeholder version also exists). The version PR's `changeset status` job is skipped via `github.head_ref` (it consumes the changesets by design). `@gitbeaker/rest` is pinned to `~43.8.0` (44.x needs Node >=24.16); `engines` is the real floor, `^22.22.3 || ^24.15.0 || >=26.0.0`. Runtime dependencies use `^` ranges except `@gitbeaker/rest` (above) and `typescript` (`^5.9`, never 7); the agent SDK moved from an exact pin to `^2.12.1`. **Release steps**: merge the version PR, `git checkout main && git pull`, run `npm login` if `npm whoami` says 401 (npm answers an expired login with a 404 on PUT), then `cd packages/cli && pnpm publish --access public`. **GitHub Action**: published on the Marketplace as `bumpscope` (primary category Dependency management, other Code review); tags `v0.1.1` and the moving `v0` point at the commit that was published to npm. Move `v0` after each release (`git tag -fa v0 <commit> && git push -f origin v0`). Still open: private vulnerability reporting, a Renovate config.
- **M7 Vue adapter done** (`packages/framework-vue`, `docs/adapters.md`): `.vue` files parsed with `@vue/compiler-sfc` (lazy), scripts become virtual `X.vue.ts` files padded to keep line numbers, `X.vue` resolves through TS module resolution (`@/` falls back to `src/`); library props read from the construct signature's `$props` (Vue-declared props filtered); template usages (kebab/Pascal/namespaced, `<component :is>`, `components: {}` aliases, v-model/@event/v-bind props, calls in expressions); imports-less components are matched by name to changed library components in `refineUsages`; `vue-router` (arrays, lazy, spreads across files) and `nuxt-pages` route kinds; `createApp(Root)` is global. Route kinds `vue-router`/`nuxt-pages` and `framework: "vue"` added to the config. **Core change found on a real app (primevue 3→4)**: `resolveEntries(dir, pkg, used)` expands wildcard `exports` patterns and resolves folder/file subpaths (packages without `exports`) for exactly the subpaths the app imports (`IntelDeps.usedEntries`); `INTEL_VERSION` 11. Verified on real `primevue` 3.53→4.2 and `@vueuse/core` 10→12 (Dropdown newly deprecated found; unused removed props correctly silent). Tests: `framework-vue/test/{unit,vue.integration}.test.ts`, `core/test/entries.test.ts`. **Not verified**: Nuxt on a real app, `lang="tsx"` SFCs, Vue 2.
- **Options objects done**: functions, hooks and constructors with object-typed parameters are diffed key by key (`SymInfo.options`, merged over overloads, nested objects as dotted paths up to depth 3, cap 400 keys). `ApiChange.options = true` marks such a change; its `props` are removed / madeRequired / typeChanged option paths (a removed parent hides its children). Not options: arrays/tuples, class instances, service-like interfaces (mostly methods), lib types, `_`/`#` members. Usage: call and `new` sites carry `propsUsed` = dotted keys of object-literal arguments (also via a local `const`); an argument that might be an options object but cannot be read (identifier, call, spread) adds `*`, which downgrades removals to low-confidence and suppresses "required option not passed" (explicit unknown). New `UsageSite.kind: "new"`. The prop rules are shared (`propSites`, titles read `useQuery() option(s) removed and passed: cacheTime`). **Dependency types per side**: each version's declared `dependencies` (exact or resolved range) are fetched and mapped in the TS program, so re-exported types (react-query to query-core) match the version being diffed. `INTEL_VERSION` 7. Verified on the real react-query 4→5 upgrade (cacheTime, keepPreviousData, onSuccess, `defaultOptions.queries.cacheTime`). Limits: only top-level params of the called symbol, positional-vs-object overloads are merged (a key can be reported against the wrong overload), options built by helper functions are `*`. Tests: `core/test/options.test.ts`, `framework-react/test/options.integration.test.ts`.
- **Private registries done** (`core/intel/registry.ts`, `core/intel/source.ts`, `docs/private-registries.md`): registry settings are read as npm/Yarn read them (user config via `NPM_CONFIG_USERCONFIG` or `~/.npmrc`, `~/.yarnrc.yml`, then `.npmrc`/`.yarnrc.yml` from the git root down to cwd, then `npm_config_*` env and `HTTPS_PROXY`/`NO_PROXY`), translated to npm-registry-fetch option names (`strictSSL`, `httpsProxy`, `noProxy`; `cafile` is read into `ca`; the old code passed `strict-ssl` through, which pacote ignored). Lockfiles record `PackageOrigin {resolved, integrity}` per `name@version` (npm, pnpm `resolution`, yarn classic; Yarn Berry has no URL); `withOrigins` passes them to `PackageSource.fetch`. Fetch order: a non-public lockfile tarball URL, then `name@version` via the scope registry; the lockfile integrity is enforced, so a same-named package from the wrong registry is rejected (dependency confusion), not analyzed. Private tarballs are cached under `pkgs/_r/<host>/`. `PackageSource.failure` gives a host-only reason (401/403, 404, unreachable, TLS, integrity, offline) shown in the coverage notes. **Decision**: private package names never reach public services: OSV skips them (note), and the `@types` fallback is not tried. Private = scope mapped to a non-default non-public registry, or a lockfile URL on a non-public host other than the default, or `network.privatePackages` globs (needed when one private mirror serves everything). Tests: `core/test/registry.test.ts` (real pacote against a local token-protected registry), `framework-react/test/osv.integration.test.ts`. Verified on the real React app with empty caches (same 37 changes / 41 findings). **Not verified**: a real Artifactory/GitHub Packages registry, client certificates.
- **Lockfile outside the analysis root done** (item 2 of the 2026-12-12 list; see S1 above): before, only a lockfile in the directory bumpscope runs in was found, so running in a workspace app (`apps/web`, lockfile at the repo root) fell back to package.json ranges, and `bumpscope ci` skipped a PR that changed only the root lockfile. `GitService.prefix()` added. Tests: `core/test/locate.test.ts` (real git workspaces), `cli/test/ci.e2e.test.ts` (lockfile-only change analyzed from `apps/web`, code-only change skipped). Verified in this repo's own pnpm 12 workspace (`packages/ci` sees the gitbeaker change, `packages/core` none). **Limits**: scoping is by package name; dependencies of sibling workspace libraries the app links (`workspace:*`) are not followed yet (item 11); perf mode still installs from the app directory.
- **Transitive attribution and internal libraries done** (items 1 and 11 of the 2026-12-12 list; see S1 and S3 above): a transitive change used to be a bare `transitive-only` line with no files or routes, and a change below a linked workspace library (`workspace:*`) was invisible from the app's directory because scoping a workspace lockfile could not walk through the library. Also fixed: a pnpm lockfile whose importers are all empty was mistaken for pnpm's environment document. Tests: `core/test/locate.test.ts` (internal workspace libraries, real git, pnpm 9 lockfile, plus an `analyze` run), `core/test/integration.test.ts` (major routed, patch cited only). **Limits**: Yarn 1 lockfiles list no workspace members (a note names linked libraries that were not followed); attribution is per package, not per symbol (which parts of the direct package use the transitive one is unknown).
- **Grouped findings done** (item 8 of the 2026-12-12 list; see S5): ten `@angular/*` majors used to give ten near-identical findings. Decisions: automatic families need a shared npm scope (unscoped packages only via named groups); majors group only with the same majors; grouping runs before sorting and agent selection, so the agent sees the lead package. Verified on this repo's gitbeaker 44 → 43 pin (run in `packages/ci`): 25 changes went from 24 findings to 4 (`21 packages via @gitbeaker/rest`). Tests: `core/test/group.test.ts`.
- **Not yet built**: nothing planned beyond the roadmap. `--offline` only affects the tarball cache.
- Tests: `pnpm test` (vitest; integration test builds a real temp git repo). `pnpm typecheck`. `pnpm build` (tsup; core is inlined into `bumpscope`).
- pnpm 12 (pinned in `packageManager`; pnpm/action-setup reads it) needs `allowBuilds` in `pnpm-workspace.yaml`; esbuild's postinstall is intentionally disabled (platform binary comes from optional deps). pnpm 11+ prepends a YAML document recording pnpm itself (`packageManagerDependencies`) to `pnpm-lock.yaml`; the pnpm lockfile parser skips it (it used to throw "multiple documents", which turned any pnpm 12 project into a package.json fallback).

---

## 16. Open-source setup
- License: **Apache-2.0** (patent grant; matches the ACP SDK). Alternative: MIT.
- Files: `README.md` (30-second demo GIF from the fixture app), `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, issue templates (bug, false positive, new framework adapter).
- "False positive / false negative" issue template asks for the `explain <package>` output. This is the main feedback loop for rule quality.
- Release: changesets opens a version PR; the maintainer publishes manually with `pnpm publish` from `packages/cli` (see CONTRIBUTING.md).
- Docs: `docs/config.md`, `docs/rules.md` (one section per rule id with an example), `docs/ci-github.md`, `docs/ci-gitlab.md`, `docs/agents.md`, `docs/adapters.md`.

---

## 17. Open questions (decide before or during M1)
1. Is `dependency-cruiser` worth the dependency, or is ts-morph resolution fast enough on large repos? Benchmark on a 3k-file app.
2. Perf mode installs dependencies twice. Should a cached base build artifact from `main` CI be accepted instead (`--base-stats <file>`)?
3. Do MF peers publish `mf-manifest.json` in the target environments, or will versions files be maintained by hand?
4. Route → Playwright tag convention: tags in test titles (`@route:/x`) vs a mapping file.
5. Agent cost control in CI: cap by packages only, or also by total prompt tokens?
