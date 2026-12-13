import path from "node:path";
import type { FrameworkAdapter, SourceAnalysis, SourceSnapshot } from "./adapter";
import type { Config } from "./config/schema";
import { detectChanges } from "./changes/detector";
import { WORKTREE, type GitService } from "./git";
import { buildImpactIndex, globalFiles as computeGlobals } from "./graph";
import { buildAllIntel, scanTokenRefs, withOrigins, type PackageSource } from "./intel";
import { evaluateFederation } from "./mf";
import { buildBundle, citationChecker, selectCandidates, type Annotator, type EvidenceBundle } from "./agent";
import { runPerf, staticPerfHints, type CommandRunner, type LighthouseDeps } from "./perf";
import { fetchStoryIndex, storyLinks, type FetchLike, type StoryIndex } from "./storybook";
import { typesPackageName as typesName } from "./intel";
import { advisoryFindings, applyAdvisories } from "./osv";
import { evaluatePackage, sortFindings } from "./severity/engine";
import { groupFindings } from "./severity/group";
import { isSourceFile, MAX_FILE_BYTES, scanImports } from "./usage/imports";
import { matchesAny, maxSeverity, severityRank, type Logger } from "./util";
import type { Finding, PackageChange, PackageIntel, Report, RouteImpactSummary, RouteRef, Severity, UsageSite } from "./types";

export interface Ctx {
  cwd: string;
  config: Config;
  git: GitService;
  log: Logger;
  tool: { name: string; version: string };
  /** Test seams for the Lighthouse step (preview server, readiness check). */
  lighthouse?: LighthouseDeps;
  /** Registered framework adapters (the core never imports them directly). */
  adapters?: FrameworkAdapter[];
  /** Tarball source for package intel; omit to skip S2. */
  source?: PackageSource;
  /** Analysis cache directory (default `<cwd>/.bumpscope/cache`). */
  cacheDir?: string;
  /** HTTP client for Storybook indexes and MF manifests (default: global fetch). */
  fetch?: FetchLike;
  /** No network beyond the tarball cache. */
  offline?: boolean;
  /** Shell runner for installs and builds (default: real shell). */
  run?: CommandRunner;
  /** Agent annotator (packages/agent-acp); used only when `AnalyzeOptions.llm` is set. */
  annotator?: Annotator;
}

export interface AnalyzeOptions {
  base?: string;
  head?: string;
  maxPackages?: number;
  failOn?: Severity | "none";
  /** Diff bundle sizes (builds both refs unless stats files are given). */
  perf?: boolean;
  /** Ask the annotator to review the riskiest packages. Deterministic findings are never changed or removed. */
  llm?: boolean;
  /** Precomputed stats for base/head (webpack stats, Vite manifest, esbuild metafile). */
  baseStats?: string;
  headStats?: string;
}

export interface AnalyzeResult {
  report: Report;
  exitCode: 0 | 1 | 2;
}

const DEFAULT_ENTRIES = ["src/main.tsx", "src/main.jsx", "src/main.ts", "src/main.js", "src/index.tsx", "src/index.jsx", "src/index.ts", "src/index.js", "index.tsx", "index.jsx"];

export async function loadSnapshot(git: GitService, ref: string, extra?: RegExp): Promise<SourceSnapshot> {
  const all = await git.listFiles(ref);
  const sources = all.filter(isSourceFile).sort();
  const extras = extra ? all.filter((f) => extra.test(f) && !isSourceFile(f) && !/(?:^|\/)(?:node_modules|dist|build|coverage|\.bumpscope|\.git)\//.test(f)).sort() : [];
  const files = await git.readMany(ref, [...sources, ...extras, ...(all.includes("tsconfig.json") ? ["tsconfig.json"] : [])]);
  const tsconfig = files.get("tsconfig.json");
  files.delete("tsconfig.json");
  const assets = new Map<string, string>();
  for (const f of extras) { const t = files.get(f); if (t !== undefined) { files.delete(f); if (t.length <= MAX_FILE_BYTES) assets.set(f, t); } }
  for (const [f, t] of files) if (t.length > MAX_FILE_BYTES) files.delete(f);
  return { files, tsconfig, ...(extra ? { assets } : {}) };
}

function pickAdapter(ctx: Ctx, deps: Set<string>): FrameworkAdapter | undefined {
  const { adapters = [], config } = ctx;
  if (config.framework !== "auto") return adapters.find((a) => a.id === config.framework);
  return adapters.find((a) => a.detect(deps));
}

export async function analyze(ctx: Ctx, opts: AnalyzeOptions = {}): Promise<AnalyzeResult> {
  const { git, config, log } = ctx;
  const head = opts.head ? await git.resolve(opts.head) : WORKTREE;
  const base = await git.resolve(opts.base ?? (await git.defaultBase()));
  log.debug(`comparing ${base} → ${head}`);

  // S1
  const det = await detectChanges(git, config, base, head);
  let { changes } = det.changeSet;
  let complete = det.complete;
  const notes = [...det.notes];

  const cap = opts.maxPackages ?? 200;
  if (changes.length > cap) {
    const rank = (c: PackageChange) => (c.direct ? 0 : 1) + (c.bump === "major" ? 0 : 2);
    changes = [...changes].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).slice(0, cap);
    notes.push(`More than ${cap} packages changed; only the first ${cap} (direct and major first) were analyzed (--max-packages).`);
    complete = false;
  }

  // S3 + S4: usage, routes, graph
  const direct = changes.filter((c) => c.direct);
  // A transitive change reaches the app through the direct packages that bring it in (`introducedBy`): scan their
  // usage too, unchanged ones and linked workspace libraries included. Dev tooling is not followed.
  const viaRoots = (c: PackageChange) => [...new Set(c.introducedBy.map((p) => p[0]!))].filter((r) => !det.headDevOnly.has(r)).sort();
  const wanted = new Set([...direct.map((c) => c.name), ...changes.filter((c) => !c.direct).flatMap(viaRoots)]);
  const adapter = pickAdapter(ctx, det.headDirect);
  const snapshot = await loadSnapshot(git, head, adapter?.extraFiles);
  if (adapter?.criticalPackages) for (const c of changes) if (matchesAny(c.name, adapter.criticalPackages)) c.isCritical = true;

  const importScan = scanImports(snapshot.files, wanted);
  let analysis: SourceAnalysis | undefined;
  let usages = importScan.usages;
  if (adapter && wanted.size + (config.routes.length ? 1 : 0) > 0) {
    try {
      analysis = await adapter.analyzeSource(snapshot, { packages: wanted, config });
      usages = mergeUsages(analysis.usages, importScan.usages);
      notes.push(...analysis.notes);
    } catch (e) {
      complete = false;
      notes.push(`Framework adapter "${adapter.id}" failed (${(e as Error).message}); using import-level usage only.`);
    }
  } else if (!adapter) {
    notes.push(
      config.framework === "auto" ? "No framework adapter matched; usage is import-level only (no props, symbols or routes)." : `Framework adapter "${config.framework}" is not registered; usage is import-level only.`,
    );
  }

  // Tarballs come from where the lockfile says they were installed from (private registries included).
  const source = ctx.source && withOrigins(ctx.source, det.origins);
  const isPrivate = (c: PackageChange) => matchesAny(c.name, config.network.privatePackages) || !!source?.isPrivate?.(c.name, det.origins.get(`${c.name}@${c.to ?? c.from}`));

  // Advisories (opt-in: sends package names and versions to api.osv.dev). Private packages are never sent.
  if (config.network.osv) {
    if (ctx.offline) notes.push("Advisory lookup (OSV) skipped: --offline.");
    else {
      const publicChanges = changes.filter((c) => !isPrivate(c));
      const held = changes.length - publicChanges.length;
      if (held) notes.push(`Advisory lookup (OSV): ${held} package(s) from private registries were not sent to api.osv.dev.`);
      const note = await applyAdvisories(publicChanges, ctx.fetch ?? (globalThis.fetch as unknown as FetchLike));
      if (note) notes.push(note);
    }
  }

  // S2: package intel (tarballs). Dev tooling is not diffed.
  const intelByName = new Map<string, PackageIntel>();
  const noTypes: string[] = [];
  const libs = new Map(config.componentLibraries.map((l) => [l.package, l]));
  if (source) {
    const targets = direct.filter((c) => c.dependencyType !== "dev" && !matchesAny(c.name, config.ignore));
    const results = await buildAllIntel(targets, {
      source,
      detector: adapter?.components,
      projectRoot: ctx.cwd,
      cacheDir: ctx.cacheDir ?? path.join(ctx.cwd, ".bumpscope", "cache"),
      tokenFiles: (name) => libs.get(name)?.tokens ?? [],
      usedEntries: (name) => [...new Set((usages.get(name) ?? []).map((u) => u.entry).filter((e): e is string => !!e && e !== name && e.startsWith(`${name}/`)))].sort(),
      typesFor: (name) => { const t = changes.find((c) => c.name === typesName(name)); return t ? { from: t.from, to: t.to } : undefined; },
    });
    const failed: string[] = [];
    for (const r of results) {
      intelByName.set(r.intel.change.name, r.intel);
      notes.push(...r.notes.filter((n) => !n.includes("unavailable")));
      if (!r.fetched) failed.push(r.intel.change.name);
      else if (!r.intel.typesAvailable) noTypes.push(r.intel.change.name);
    }
    if (failed.length) {
      complete = false;
      notes.push(`Tarballs unavailable for ${failed.length} package(s) (${failed.slice(0, 5).join(", ")}${failed.length > 5 ? ", …" : ""}); API/manifest evidence is missing for them.`);
      for (const name of failed.slice(0, 5)) {
        const c = changes.find((x) => x.name === name);
        const why = c && ((c.to && source.failure?.(name, c.to)) || (c.from && source.failure?.(name, c.from)));
        if (why) notes.push(`${name}: ${why}.`);
      }
    }
  } else {
    notes.push("Package intel (API, props and manifest diff) skipped: no package source configured.");
  }
  if (analysis && adapter?.refineUsages) {
    const api = [...intelByName.values()].flatMap((i) => i.api);
    const all = adapter.refineUsages([...usages.values()].flat(), api);
    usages = new Map();
    for (const s of all) (usages.get(s.package) ?? usages.set(s.package, []).get(s.package)!).push(s);
  }
  if (!analysis) notes.push(`Usage scan is import-level only (${importScan.filesScanned} source files).`);

  // Design tokens: where does the app read the tokens that changed?
  const graph = analysis?.graph ?? new Map<string, string[]>();
  const changedTokens = new Map<string, string>(); // token → package
  for (const intel of intelByName.values()) for (const t of intel.tokens) if (t.kind !== "added") changedTokens.set(t.token, intel.change.name);
  if (changedTokens.size) {
    const styles = (await git.listFiles(head)).filter((f) => STYLE_FILE.test(f) && !SKIP_STYLE_DIR.test(f));
    const styleText = await git.readMany(head, styles);
    const searchable = new Map([...snapshot.files, ...styleText]);
    for (const ref of scanTokenRefs(searchable, new Set(changedTokens.keys()))) {
      const pkg = changedTokens.get(ref.token)!;
      (usages.get(pkg) ?? usages.set(pkg, []).get(pkg)!).push({ package: pkg, symbol: ref.token, file: ref.file, line: ref.line, column: ref.column, kind: "token-ref" });
    }
    if (analysis) linkStylesheets(graph, snapshot.files, styleText);
  }

  // Module Federation: shared-version compatibility and exposed modules.
  let mfResult: Awaited<ReturnType<typeof evaluateFederation>> | undefined;
  if (config.moduleFederation) {
    try {
      mfResult = await evaluateFederation({ git, config, head, changes, headVersions: det.headVersions ?? new Map(), files: snapshot.files.keys(), fetch: ctx.fetch ?? (globalThis.fetch as unknown as FetchLike), offline: ctx.offline });
      notes.push(...mfResult.notes);
      if (!mfResult.complete) complete = false;
    } catch (e) {
      complete = false;
      notes.push(`Module Federation check failed (${(e as Error).message}).`);
    }
  }

  const routes = [...(analysis?.routes ?? []), ...(mfResult?.routes ?? [])];
  const entries = (config.entries.length ? config.entries : DEFAULT_ENTRIES).map((e) => path.posix.normalize(e.replace(/\\/g, "/"))).filter((e) => graph.has(e));
  const roots = [...new Set([...entries, ...(analysis?.globalFiles ?? []).filter((f) => graph.has(f))])];
  const globals = analysis ? computeGlobals(graph, roots, new Set(routes.map((r) => r.file))) : new Set<string>();
  if (analysis && !roots.length) notes.push("No entry files found (configure `entries`); app-shell/global blast radius is not computed.");
  if (analysis && !routes.length) notes.push("No routes discovered; configure `routes` to map findings to pages.");
  const impact = analysis ? buildImpactIndex(graph, routes, globals) : undefined;

  // Storybook: link affected component-library symbols to their stories.
  const storyIndexes = new Map<string, StoryIndex | undefined>();
  if (config.network.storybook && !ctx.offline) {
    const f = ctx.fetch ?? (globalThis.fetch as unknown as FetchLike);
    await Promise.all(
      [...libs.values()].filter((l) => l.storybook?.index).map(async (l) => {
        const idx = await fetchStoryIndex(l.storybook!.index!, f);
        storyIndexes.set(l.package, idx);
        if (!idx) notes.push(`Storybook index for ${l.package} could not be loaded (${l.storybook!.index}); linking to the Storybook root instead.`);
      }),
    );
  }
  const links = (pkg: string, symbol: string | undefined): string[] => {
    const sb = libs.get(pkg)?.storybook;
    if (!sb || symbol?.startsWith("--")) return [];
    const hit = symbol ? storyLinks(storyIndexes.get(pkg), sb.url, symbol) : [];
    return hit.length ? hit : [sb.url.replace(/\/+$/, "") + "/"];
  };

  // S5
  const findings: Finding[] = [];
  for (const change of changes) {
    const via = change.direct ? [] : viaRoots(change).flatMap((r) => usages.get(r) ?? []);
    findings.push(...evaluatePackage(change, usages.get(change.name) ?? [], { config, intel: intelByName.get(change.name), installed: det.headVersions, impact, storyLinks: links, via }));
  }
  if (mfResult) findings.push(...mfResult.findings);
  findings.push(...advisoryFindings(changes));
  // Libraries released together (one scope, or a configured group) give one finding per rule and severity.
  findings.splice(0, findings.length, ...groupFindings(findings, changes, config));

  // S7: performance (opt-in)
  let perfResult: Awaited<ReturnType<typeof runPerf>> | undefined;
  if (opts.perf) {
    findings.push(...staticPerfHints(intelByName.values()));
    // Lighthouse measures the routes with the most severe deterministic findings first.
    const rankedRoutes = config.perf.lighthouse.enabled ? summarizeRoutes(sortFindings(findings), routes).map((r) => r.route.path) : undefined;
    perfResult = await runPerf({ cwd: ctx.cwd, config, git, log, packageManager: det.changeSet.packageManager, run: ctx.run, base, head, routes, baseStats: opts.baseStats, headStats: opts.headStats, rankedRoutes, lighthouse: ctx.lighthouse });
    findings.push(...perfResult.findings);
    notes.push(...perfResult.notes);
    if (!perfResult.complete) complete = false;
  }
  const sorted = sortFindings(findings);

  // S6: agent annotation (opt-in). Annotates; never removes or re-rates deterministic findings.
  if (opts.llm) {
    if (!ctx.annotator) {
      notes.push("Agent annotation requested but no annotator is registered.");
    } else {
      const changeByName = new Map(changes.map((c) => [c.name, c]));
      const bundles: EvidenceBundle[] = selectCandidates(sorted, config.llm.maxPackages)
        .filter((n) => changeByName.has(n))
        .map((n) => buildBundle(n, changeByName.get(n)!, sorted, usages.get(n) ?? [], intelByName.get(n)));
      const checkers = new Map(bundles.map((b) => [b.package, citationChecker(b, snapshot.assets ? new Map([...snapshot.files, ...snapshot.assets]) : snapshot.files)]));
      if (!bundles.length) notes.push("Agent annotation: no package qualified for review.");
      else {
        try {
          const outcomes = await ctx.annotator.annotate(bundles, { isCitable: (pkg, c) => checkers.get(pkg)?.(c) ?? false });
          let annotatedCount = 0;
          for (const [pkg, out] of outcomes) {
            if ("failed" in out) { notes.push(`Agent annotation failed for ${pkg}: ${out.failed}`); continue; }
            const primary = sorted.find((f) => f.package === pkg && f.severity !== "info");
            if (primary) { primary.agent = out.annotation; annotatedCount++; }
          }
          notes.push(`Agent ${ctx.annotator.id} annotated ${annotatedCount} of ${bundles.length} package(s). Agent opinions are advisory; severities shown are deterministic.`);
        } catch (e) {
          notes.push(`Agent annotation failed (${(e as Error).message}); deterministic results are unaffected.`);
        }
      }
    }
  }
  const routeSummary = summarizeRoutes(sorted, routes);
  if (perfResult) for (const r of routeSummary) { const p = perfResult.routePerf.get(r.route.path); if (p) r.perf = p; }

  const report: Report = {
    schemaVersion: 1,
    tool: ctx.tool,
    changeSet: { ...det.changeSet, changes },
    findings: sorted,
    routes: routeSummary,
    coverage: {
      packagesAnalyzed: changes.length,
      packagesWithoutTypes: noTypes.sort(),
      unresolvedImports: analysis?.unresolvedImports ?? 0,
      routesDiscovered: new Set(routes.map((r) => r.path)).size,
      notes: [...new Set(notes)],
    },
    ...(mfResult && mfResult.problems.length ? { mf: mfResult.problems } : {}),
    ...(perfResult?.perf ? { perf: perfResult.perf } : {}),
    ...(perfResult?.lighthouse ? { lighthouse: perfResult.lighthouse } : {}),
    complete,
  };
  return { report, exitCode: exitCodeFor(report, opts.failOn ?? "none", config.perf.failOnBudget) };
}

/** Adapter sites are authoritative for imports; the import-level scan adds require()/import() sites and non-parsed files. */
function mergeUsages(adapterSites: UsageSite[], scan: Map<string, UsageSite[]>): Map<string, UsageSite[]> {
  const out = new Map<string, UsageSite[]>();
  for (const s of adapterSites) (out.get(s.package) ?? out.set(s.package, []).get(s.package)!).push(s);
  for (const [pkg, sites] of scan) {
    const covered = new Set((out.get(pkg) ?? []).filter((s) => s.kind === "import").map((s) => s.file));
    const list = out.get(pkg) ?? out.set(pkg, []).get(pkg)!;
    for (const s of sites) if (s.kind !== "import" || !covered.has(s.file)) list.push(s);
  }
  for (const list of out.values()) list.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
  return out;
}

export function summarizeRoutes(findings: Finding[], routes: RouteRef[]): RouteImpactSummary[] {
  const byPath = new Map<string, RouteImpactSummary>();
  const ensure = (r: RouteRef) => byPath.get(r.path) ?? byPath.set(r.path, { route: r, maxSeverity: "info", findings: [] }).get(r.path)!;
  const touch = (r: RouteRef, f: Finding) => {
    const s = ensure(r);
    s.maxSeverity = s.findings.length ? maxSeverity(s.maxSeverity, f.severity) : f.severity;
    if (!s.findings.includes(f.id)) s.findings.push(f.id);
  };
  for (const f of findings) {
    for (const r of f.affectedRoutes) touch(r, f);
    if (f.global) for (const r of routes) touch(r, f);
  }
  return [...byPath.values()].sort((a, b) => severityRank(b.maxSeverity) - severityRank(a.maxSeverity) || b.findings.length - a.findings.length || a.route.path.localeCompare(b.route.path));
}

export function exitCodeFor(report: Report, failOn: Severity | "none", failOnBudget = false): 0 | 1 | 2 {
  if (failOnBudget && report.perf?.budgetsExceeded.length) return 1;
  if (failOn !== "none" && report.findings.some((f) => severityRank(f.severity) >= severityRank(failOn) && f.severity !== "unknown")) return 1;
  return report.complete ? 0 : 2;
}

const STYLE_FILE = /\.(?:css|scss|sass|less|pcss)$/;
const SKIP_STYLE_DIR = /(?:^|\/)(?:node_modules|dist|build|coverage|\.next|\.bumpscope|\.git)\//;
const STYLE_IMPORT = /(?:import\s+(?:[^'"]*?\sfrom\s+)?|require\(\s*|@import\s+(?:url\()?)['"](\.{1,2}\/[^'"]+?\.(?:css|scss|sass|less|pcss))['"]/g;

/** Stylesheets are not in the module graph; connect each to the files that import it so token usages reach routes. */
function linkStylesheets(graph: Map<string, string[]>, sources: Map<string, string>, styles: Map<string, string>): void {
  const known = (f: string) => styles.has(f);
  const importers = new Map<string, string[]>();
  const edges = (file: string, text: string) => {
    for (const m of text.matchAll(STYLE_IMPORT)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1]!));
      if (known(target)) (importers.get(file) ?? importers.set(file, []).get(file)!).push(target);
    }
  };
  for (const [f, t] of sources) if (t.includes(".css") || t.includes(".scss") || t.includes(".sass") || t.includes(".less") || t.includes(".pcss")) edges(f, t);
  for (const [f, t] of styles) if (t.includes("@import")) edges(f, t);
  for (const [from, tos] of importers) {
    const cur = graph.get(from) ?? [];
    graph.set(from, [...new Set([...cur, ...tos])].sort());
    for (const to of tos) if (!graph.has(to)) graph.set(to, []);
  }
}
