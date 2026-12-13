import semver from "semver";
import type { Config } from "../config/schema";
import type { ApiChange, Confidence, Evidence, PackageChange, PackageIntel, Severity, UsageSite } from "../types";

export interface RuleInput {
  change: PackageChange;
  usages: UsageSite[];
  config: Config;
  intel?: PackageIntel;
  /** Installed versions at head (name → versions), for peer-range checks. */
  installed?: Map<string, Set<string>>;
  /** For a transitive change: usage sites of the direct packages that bring it in (`introducedBy` roots). */
  via?: UsageSite[];
}
export interface RuleHit {
  rule: string;
  /** Hits of the winning rule are emitted one finding per symbol. */
  symbol?: string;
  severity: Severity;
  confidence: Confidence;
  title: string;
  global?: boolean;
  /** Wins regardless of severity (e.g. dev-only tooling is never escalated by usage rules). */
  exclusive?: boolean;
  /** Usage sites this hit is about; drives affected routes/components. */
  usages?: UsageSite[];
  evidence: Evidence[];
}
export interface Rule {
  id: string;
  evaluate(input: RuleInput): RuleHit[];
}

const BUILD_TOOLING = new Set([
  "vite", "webpack", "rollup", "esbuild", "rspack", "@rspack/core", "@rsbuild/core", "parcel", "typescript",
  "@babel/core", "@swc/core", "babel-loader", "ts-loader", "swc-loader", "@vitejs/plugin-react", "turbo",
]);

const ver = (c: PackageChange) => `${c.from ?? "∅"} → ${c.to ?? "∅"}`;
const lockEvidence = (c: PackageChange): Evidence => ({
  type: "lockfile",
  ref: `lockfile:${c.name}`,
  text: `${c.name} ${ver(c)} (${c.bump}${c.direct ? ", direct" : ", transitive"}${c.dependencyType ? `, ${c.dependencyType}` : ""})`,
});
const usageEvidence = (usages: UsageSite[], n = 5): Evidence[] => [
  ...usages.slice(0, n).map((u): Evidence => ({ type: "usage", ref: `${u.file}:${u.line}`, text: `${u.kind} ${u.symbol !== "*" ? u.symbol + " " : ""}at ${u.file}:${u.line}` })),
  ...(usages.length > n ? [{ type: "usage" as const, ref: "usage:summary", text: `…and ${usages.length - n} more site(s) in ${new Set(usages.map((u) => u.file)).size} file(s)` }] : []),
];
const nfiles = (usages: UsageSite[]) => new Set(usages.map((u) => u.file)).size;
const apiEvidence = (a: ApiChange): Evidence => ({ type: a.props ? "props-diff" : "api-diff", ref: `api:${a.entry}:${a.symbol}`, text: a.detail });

const short = (v: unknown) => { const s = v === undefined ? "∅" : JSON.stringify(v); return s.length > 120 ? s.slice(0, 117) + "…" : s; };
/** Manifest changes that can break consumers (module format, entry points, engines). Peer ranges have their own rule. */
const manifestEvidence = (intel?: PackageIntel): Evidence[] =>
  (intel?.manifest ?? []).filter((m) => m.field !== "peerDependencies").map((m): Evidence => ({
    type: "manifest", ref: `manifest:${intel!.change.name}:${m.field}`, text: `${m.field}: ${short(m.before)} → ${short(m.after)}`,
  }));
const changelogEvidence = (intel?: PackageIntel): Evidence[] =>
  (intel?.changelog?.breakingLines ?? []).slice(0, 3).map((l): Evidence => ({ type: "changelog", ref: `changelog:${intel!.change.name}`, text: l.slice(0, 200) }));

/** Does a usage refer to this API change (same entry when known, same symbol)? */
function matches(a: ApiChange, u: UsageSite): boolean {
  if (u.entry && a.entry !== u.entry && !(a.symbol === "*" && u.entry.startsWith(a.entry))) return false;
  if (a.symbol === "*") return true;
  return u.symbol === a.symbol;
}
const sitesFor = (a: ApiChange, usages: UsageSite[]) => usages.filter((u) => matches(a, u));

/** One hit per (rule, symbol) with the sites that triggered it. */
function apiRule(id: string, severity: Severity, confidence: Confidence, pick: (a: ApiChange, sites: UsageSite[]) => { sites: UsageSite[]; note?: string } | undefined, title: (a: ApiChange, c: PackageChange) => string): Rule {
  return {
    id,
    evaluate({ change: c, usages, intel }) {
      const hits: RuleHit[] = [];
      for (const a of intel?.api ?? []) {
        const res = pick(a, sitesFor(a, usages));
        if (!res || !res.sites.length) continue;
        hits.push({
          rule: id, symbol: a.symbol, severity, confidence, title: title(a, c), usages: res.sites,
          evidence: [apiEvidence(a), ...(res.note ? [{ type: "api-diff" as const, ref: `api:${a.entry}:${a.symbol}`, text: res.note }] : []), lockEvidence(c), ...usageEvidence(res.sites)],
        });
      }
      return hits;
    },
  };
}

/** Sites that render the symbol as an element with props: JSX (React) or a template element/directive/pipe (Angular). */
const jsx = (sites: UsageSite[]) => sites.filter((s) => s.kind === "jsx" || s.kind === "template-element");
/** Sites carrying props for this change: elements for component props, call / `new` sites for options objects. */
const propSites = (a: ApiChange, sites: UsageSite[]) =>
  a.options ? sites.filter((s) => (s.kind === "call" || s.kind === "hook-call" || s.kind === "new") && s.propsUsed) : jsx(sites);
/** How a prop is called in titles: `<Button> prop` vs `useQuery() option`. */
const subject = (a: ApiChange) => (a.options ? `${a.symbol}() option` : `<${a.symbol}> prop`);
const passes = (s: UsageSite, prop: string) => !!s.propsUsed?.includes(prop);
const spreads = (s: UsageSite) => !!s.propsUsed?.includes("*");

export const RULES: Rule[] = [
  {
    id: "package-removed-still-imported",
    evaluate({ change: c, usages }) {
      if (c.bump !== "removed" || !c.direct || !usages.length) return [];
      return [{ rule: "package-removed-still-imported", severity: "critical", confidence: "high", title: `${c.name} was removed but is still imported in ${nfiles(usages)} file(s)`, usages, evidence: [lockEvidence(c), ...usageEvidence(usages)] }];
    },
  },
  apiRule("api-removed-used", "critical", "high", (a, sites) => (a.kind === "removed" ? { sites } : undefined),
    (a, c) => (a.symbol === "*" ? `${a.entry} entry point removed in ${c.name} ${c.to}, still imported` : `${a.symbol} removed from ${a.entry} (${ver(c)}) but still used`)),
  // Props: removed and used explicitly (high confidence); removed with spread-only usage (possible).
  {
    id: "prop-removed-used",
    evaluate({ change: c, usages, intel }) {
      const hits: RuleHit[] = [];
      for (const a of intel?.api ?? []) {
        const removed = a.props?.removed ?? [];
        if (!removed.length) continue;
        const sites = propSites(a, sitesFor(a, usages));
        const explicit = sites.filter((s) => removed.some((p) => passes(s, p)));
        const possible = sites.filter((s) => !explicit.includes(s) && spreads(s));
        const pick = explicit.length ? explicit : possible;
        if (!pick.length) continue;
        const used = removed.filter((p) => pick.some((s) => passes(s, p)));
        hits.push({
          rule: "prop-removed-used", symbol: a.symbol, severity: explicit.length ? "critical" : "high", confidence: explicit.length ? "high" : "low",
          title: explicit.length ? `${subject(a)}(s) removed and passed: ${used.join(", ")}` : `${subject(a)}(s) removed (${removed.join(", ")}); usage spreads or forwards the object, may be passed`,
          usages: pick, evidence: [apiEvidence(a), lockEvidence(c), ...usageEvidence(pick)],
        });
      }
      return hits;
    },
  },
  {
    id: "prop-made-required-not-passed",
    evaluate({ change: c, usages, intel }) {
      const hits: RuleHit[] = [];
      for (const a of intel?.api ?? []) {
        const req = a.props?.madeRequired ?? [];
        if (!req.length) continue;
        const bad = propSites(a, sitesFor(a, usages)).filter((s) => !spreads(s) && req.some((p) => !passes(s, p)));
        if (!bad.length) continue;
        const missing = req.filter((p) => bad.some((s) => !passes(s, p)));
        hits.push({
          rule: "prop-made-required-not-passed", symbol: a.symbol, severity: "critical", confidence: "high",
          title: `${a.options ? `${a.symbol}() now requires option(s)` : `<${a.symbol}> now requires`} ${missing.join(", ")}; not passed in ${nfiles(bad)} file(s)`,
          usages: bad, evidence: [apiEvidence(a), lockEvidence(c), ...usageEvidence(bad)],
        });
      }
      return hits;
    },
  },
  apiRule("signature-changed-used", "high", "medium",
    (a, sites) => (a.kind === "signature-changed" || a.kind === "default-export-changed") && !a.props ? { sites } : undefined,
    (a) => `${a.symbol} signature changed in ${a.entry}`),
  apiRule("overload-removed-used", "medium", "low",
    (a, sites) => (a.kind === "overload-removed" ? { sites } : undefined),
    (a) => `${a.symbol} lost an overload in ${a.entry}; check which form the calls use`),
  {
    id: "prop-type-changed-used",
    evaluate({ change: c, usages, intel }) {
      const hits: RuleHit[] = [];
      for (const a of intel?.api ?? []) {
        const changed = a.props?.typeChanged ?? [];
        if (!changed.length) continue;
        const sites = propSites(a, sitesFor(a, usages)).filter((s) => changed.some((p) => passes(s, p)));
        if (!sites.length) continue;
        hits.push({
          rule: "prop-type-changed-used", symbol: a.symbol, severity: "high", confidence: "medium",
          title: `${subject(a)} type changed and passed: ${changed.filter((p) => sites.some((s) => passes(s, p))).join(", ")}`,
          usages: sites, evidence: [apiEvidence(a), lockEvidence(c), ...usageEvidence(sites)],
        });
      }
      return hits;
    },
  },
  {
    // Referenced design tokens: removed → the `var()` silently resolves to nothing (high); value changed → visual drift (medium).
    id: "token-changed-used",
    evaluate({ change: c, usages, intel }) {
      const hits: RuleHit[] = [];
      for (const t of intel?.tokens ?? []) {
        if (t.kind === "added") continue;
        const sites = usages.filter((u) => u.kind === "token-ref" && u.symbol === t.token);
        if (!sites.length) continue;
        const removed = t.kind === "removed";
        hits.push({
          rule: "token-changed-used", symbol: t.token, severity: removed ? "high" : "medium", confidence: removed ? "high" : "medium",
          title: removed ? `Design token ${t.token} removed from ${c.name} but still referenced` : `Design token ${t.token} changed in ${c.name}: ${t.before} → ${t.after}`,
          usages: sites,
          evidence: [{ type: "token", ref: `token:${c.name}:${t.token}`, text: removed ? `${t.token} (was ${t.before}) no longer defined` : `${t.token}: ${t.before} → ${t.after}` }, lockEvidence(c), ...usageEvidence(sites)],
        });
      }
      return hits;
    },
  },
  {
    id: "peer-dep-unsatisfied",
    evaluate({ change: c, intel, installed }) {
      const m = intel?.manifest.find((x) => x.field === "peerDependencies");
      if (!m || !installed) return [];
      const before = (m.before ?? {}) as Record<string, string>;
      const after = (m.after ?? {}) as Record<string, string>;
      const hits: RuleHit[] = [];
      for (const [peer, range] of Object.entries(after)) {
        if (before[peer] === range || !semver.validRange(range)) continue;
        const have = [...(installed.get(peer) ?? [])];
        if (!have.length || have.some((v) => semver.satisfies(v, range, { includePrerelease: true }))) continue;
        hits.push({
          rule: "peer-dep-unsatisfied", symbol: peer, severity: "high", confidence: "high",
          title: `${c.name}@${c.to} requires ${peer} ${range}; installed ${have.join(", ")}`,
          evidence: [{ type: "manifest", ref: `manifest:${c.name}:peerDependencies`, text: `${peer}: ${before[peer] ?? "∅"} → ${range}` }, lockEvidence(c)],
        });
      }
      return hits;
    },
  },
  {
    id: "critical-package-major",
    evaluate({ change: c, usages, intel }) {
      if (!c.isCritical || c.bump !== "major") return [];
      return [{ rule: "critical-package-major", severity: "high", confidence: "medium", global: true, title: `Major upgrade of critical package ${c.name} (${ver(c)})`, usages, evidence: [lockEvidence(c), ...manifestEvidence(intel), ...changelogEvidence(intel), ...usageEvidence(usages)] }];
    },
  },
  {
    id: "changelog-breaking-mentions-used-symbol",
    evaluate({ change: c, usages, intel }) {
      const lines = intel?.changelog?.breakingLines ?? [];
      if (!lines.length) return [];
      const hits: RuleHit[] = [];
      for (const sym of new Set(usages.map((u) => u.symbol).filter((s) => s !== "*" && s !== "default" && s.length > 2))) {
        const re = new RegExp(`\\b${sym.replace(/[$]/g, "\\$&")}\\b`);
        const line = lines.find((l) => re.test(l));
        if (!line) continue;
        const sites = usages.filter((u) => u.symbol === sym);
        hits.push({ rule: "changelog-breaking-mentions-used-symbol", symbol: sym, severity: "high", confidence: "medium", title: `Changelog of ${c.name} flags a breaking change mentioning ${sym}`, usages: sites, evidence: [{ type: "changelog", ref: `changelog:${c.name}`, text: line.slice(0, 300) }, lockEvidence(c), ...usageEvidence(sites)] });
      }
      return hits;
    },
  },
  {
    id: "dev-only",
    evaluate({ change: c }) {
      if (c.dependencyType !== "dev" || !c.direct) return [];
      if (BUILD_TOOLING.has(c.name) && c.bump === "major") {
        return [{ rule: "dev-only", severity: "medium", confidence: "medium", exclusive: true, title: `Build pipeline major upgrade: ${c.name} (${ver(c)})`, evidence: [lockEvidence(c)] }];
      }
      return [{ rule: "dev-only", severity: "info", confidence: "high", exclusive: true, title: `Dev dependency ${c.name} (${ver(c)})`, evidence: [lockEvidence(c)] }];
    },
  },
  {
    id: "no-types",
    evaluate({ change: c, usages, intel }) {
      if (!c.direct || !usages.length || !intel || intel.typesAvailable || c.bump === "patch") return [];
      return [{ rule: "no-types", severity: "unknown", confidence: "low", title: `${c.name} ${ver(c)} is used but ships no type declarations; cannot diff its API`, usages, evidence: [lockEvidence(c), { type: "api-diff", ref: `api:${c.name}`, text: "no .d.ts entry points found in the package" }, ...usageEvidence(usages)] }];
    },
  },
  {
    id: "major-used-no-api-diff",
    evaluate({ change: c, usages, intel }) {
      if (c.bump !== "major" || !usages.length) return [];
      return [{ rule: "major-used-no-api-diff", severity: "medium", confidence: "low", title: `Major upgrade of ${c.name} (${ver(c)}) used in ${nfiles(usages)} file(s); no API difference found`, usages, evidence: [lockEvidence(c), ...manifestEvidence(intel), ...changelogEvidence(intel), ...usageEvidence(usages)] }];
    },
  },
  {
    id: "component-lib-minor-used",
    evaluate({ change: c, usages, intel }) {
      if (!c.isComponentLibrary || c.bump !== "minor" || !usages.length) return [];
      return [{ rule: "component-lib-minor-used", severity: "medium", confidence: "low", title: `Component library ${c.name} minor upgrade (${ver(c)}) used in ${nfiles(usages)} file(s)`, usages, evidence: [lockEvidence(c), ...manifestEvidence(intel), ...changelogEvidence(intel), ...usageEvidence(usages)] }];
    },
  },
  {
    id: "replaced",
    evaluate({ change: c, usages }) {
      if (c.bump !== "replaced") return [];
      return [{ rule: "replaced", severity: "medium", confidence: "low", title: `${c.name} was replaced by a different source (${ver(c)})`, usages, evidence: [lockEvidence(c), ...usageEvidence(usages)] }];
    },
  },
  apiRule("deprecated-used", "low", "high", (a, sites) => (a.kind === "deprecated" ? { sites } : undefined), (a) => `${a.symbol} is newly deprecated in ${a.entry}`),
  {
    id: "minor-patch-used",
    evaluate({ change: c, usages }) {
      if (!["minor", "patch", "prerelease", "added"].includes(c.bump) || !usages.length) return [];
      return [{ rule: "minor-patch-used", severity: "low", confidence: "low", title: `${c.bump === "added" ? "New dependency" : "Upgrade of"} ${c.name} (${ver(c)}) used in ${nfiles(usages)} file(s)`, usages, evidence: [lockEvidence(c), ...usageEvidence(usages)] }];
    },
  },
  {
    id: "transitive-only",
    // The app does not import the package itself; it is affected where it uses the direct packages that bring it in.
    // Those sites are attributed with low confidence. Patch and prerelease bumps only cite them, so that routes are
    // not flooded with every patch in the dependency tree.
    evaluate({ change: c, via: sites = [] }) {
      if (c.direct) return [];
      const via = c.introducedBy[0]?.join(" → ");
      const evidence: Evidence[] = [lockEvidence(c), ...c.introducedBy.map((p, i): Evidence => ({ type: "lockfile", ref: i ? `path:${c.name}:${i}` : `path:${c.name}`, text: `introduced by ${p.join(" → ")}` }))];
      const severity: Severity = c.bump === "major" ? "low" : "info";
      const base = `Transitive ${c.bump}: ${c.name} (${ver(c)})${via ? ` via ${via}` : ""}`;
      if (!sites.length) return [{ rule: "transitive-only", severity, confidence: "low", title: base, evidence }];
      const roots = [...new Set(sites.map((s) => s.package))].sort();
      const routed = c.bump !== "patch" && c.bump !== "prerelease";
      return [{
        rule: "transitive-only", severity, confidence: "low",
        title: `${base}; ${roots.join(", ")} used in ${nfiles(sites)} file(s)`,
        ...(routed ? { usages: sites } : {}),
        evidence: [...evidence, ...usageEvidence(sites)],
      }];
    },
  },
  {
    id: "no-usage-found",
    evaluate({ change: c, usages }) {
      if (!c.direct || usages.length) return [];
      return [{ rule: "no-usage-found", severity: "info", confidence: "low", title: `${c.name} ${ver(c)}: no import sites found within supported surface`, evidence: [lockEvidence(c), { type: "usage", ref: `usage:${c.name}`, text: "no static import/require found; it may still be used via config files, CSS or tooling" }] }];
    },
  },
];
