import type { ImpactIndex } from "../graph";
import type { Config } from "../config/schema";
import type { Evidence, Finding, PackageChange, PackageIntel, RouteRef, Severity, UsageSite } from "../types";
import { matchesAny, severityRank, stableId, SEVERITY_ORDER } from "../util";
import { RULES, type Rule, type RuleHit } from "./rules";

/**
 * Winner rule: an exclusive hit, else the highest severity. `unknown` (missing evidence) is surfaced
 * over low/info hits because "we could not check" matters more than "looks minor".
 */
export function pickRule(hits: RuleHit[]): string | undefined {
  const exclusive = hits.find((h) => h.exclusive);
  if (exclusive) return exclusive.rule;
  let best: RuleHit | undefined;
  for (const h of hits) if (!best || severityRank(h.severity) > severityRank(best.severity)) best = h;
  if (best && (best.severity === "low" || best.severity === "info")) {
    const unknown = hits.find((h) => h.severity === "unknown");
    if (unknown) return unknown.rule;
  }
  return best?.rule;
}

export interface EvaluateContext {
  config: Config;
  intel?: PackageIntel;
  installed?: Map<string, Set<string>>;
  impact?: ImpactIndex;
  rules?: Rule[];
  /** Storybook links for a component-library symbol (undefined symbol: package-level). */
  storyLinks?: (pkg: string, symbol: string | undefined) => string[];
  /** For a transitive change: usage sites of the direct packages that bring it in. */
  via?: UsageSite[];
}

/** Package-wide catch-all rules: they only speak when no symbol-level evidence exists. */
const FALLBACK_RULES = new Set(["major-used-no-api-diff", "component-lib-minor-used", "minor-patch-used", "no-usage-found", "transitive-only", "no-types"]);

/** Hits that become findings: the winner per symbol, plus the package-level winner unless it is only a fallback. */
export function selectHits(all: RuleHit[]): RuleHit[] {
  const exclusive = all.find((h) => h.exclusive);
  if (exclusive) return all.filter((h) => h.rule === exclusive.rule);

  const selected: RuleHit[] = [];
  const bySymbol = new Map<string, RuleHit[]>();
  for (const h of all.filter((x) => x.symbol !== undefined)) (bySymbol.get(h.symbol!) ?? bySymbol.set(h.symbol!, []).get(h.symbol!)!).push(h);
  for (const group of bySymbol.values()) {
    const w = pickRule(group);
    selected.push(...group.filter((h) => h.rule === w));
  }
  const pkgHits = all.filter((h) => h.symbol === undefined);
  const w = pickRule(pkgHits);
  if (w && !(FALLBACK_RULES.has(w) && selected.length)) selected.push(...pkgHits.filter((h) => h.rule === w));
  return selected;
}

/** Zero or more findings for one package (one per winning symbol/rule). */
export function evaluatePackage(change: PackageChange, usages: UsageSite[], ctx: EvaluateContext): Finding[] {
  const { config, impact } = ctx;
  const all = (ctx.rules ?? RULES).flatMap((r) => r.evaluate({ change, usages, config, intel: ctx.intel, installed: ctx.installed, via: ctx.via }));

  const findings: Finding[] = [];
  for (const hit of selectHits(all)) {
    if (!hit.evidence.length) continue; // every finding must carry evidence
    let severity: Severity = hit.severity;
    if (matchesAny(change.name, config.ignore)) severity = "info";
    for (const o of config.severityOverrides) {
      if (matchesAny(change.name, [o.package]) && severityRank(severity) < severityRank(o.minimum)) severity = o.minimum;
    }

    const sites = hit.usages ?? [];
    const routes = new Map<string, RouteRef>();
    const evidence: Evidence[] = [...hit.evidence];
    let global = !!hit.global;
    const chainsShown = new Set<string>();
    for (const u of sites) {
      const imp = impact?.of(u);
      if (!imp) continue;
      global ||= imp.global;
      for (const r of imp.routes) routes.set(r.path, r);
      for (const chain of imp.chains.slice(0, 1)) {
        const text = chain.join(" → ");
        if (chainsShown.size < 3 && !chainsShown.has(text) && chain.length > 1) {
          chainsShown.add(text);
          evidence.push({ type: "usage", ref: `chain:${u.file}`, text: `reaches route via ${text}` });
        }
      }
    }

    const links = ctx.storyLinks?.(change.name, hit.symbol) ?? [];
    findings.push({
      id: stableId(change.name, hit.symbol ?? "*", "", hit.rule),
      package: change.name,
      rule: hit.rule,
      severity,
      confidence: hit.confidence,
      title: hit.title,
      affectedRoutes: [...routes.values()].sort((a, b) => a.path.localeCompare(b.path)),
      affectedComponents: [...new Set(sites.map((u) => u.file))].sort(),
      global,
      evidence,
      ...(links.length ? { storybookLinks: links } : {}),
    });
  }
  return findings;
}

export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) =>
      SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
      (b.global ? 1e6 : b.affectedRoutes.length) - (a.global ? 1e6 : a.affectedRoutes.length) ||
      b.affectedComponents.length - a.affectedComponents.length ||
      a.package.localeCompare(b.package) ||
      a.id.localeCompare(b.id),
  );
}
