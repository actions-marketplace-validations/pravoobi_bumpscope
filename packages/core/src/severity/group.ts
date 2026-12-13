import semver from "semver";
import type { Config } from "../config/schema";
import type { Confidence, Evidence, Finding, PackageChange, RouteRef } from "../types";
import { matchesAny, stableId } from "../util";

/**
 * Package-level rules: one finding per package, about the package as a whole. Only these are collapsed; a finding
 * about a symbol, prop or peer (a specific breakage) always stays on its own.
 */
const GROUPABLE: Record<string, string> = {
  "critical-package-major": "Major upgrade of critical packages",
  "major-used-no-api-diff": "Major upgrade, used, no API difference found",
  "component-lib-minor-used": "Component library minor upgrade, used",
  "minor-patch-used": "Upgrade, used",
  "no-usage-found": "No import sites found",
  "transitive-only": "Transitive changes",
  "dev-only": "Dev dependencies",
  "no-types": "Used but ships no type declarations",
  replaced: "Replaced by a different source",
  "advisory-fixed": "Advisories fixed",
};
const CONFIDENCE: Confidence[] = ["low", "medium", "high"];
const MAX_NAMES = 6;
const MAX_USAGE_EVIDENCE = 8;

const scopeOf = (name: string) => (name.startsWith("@") && name.includes("/") ? name.slice(0, name.indexOf("/")) : undefined);
const majorOf = (v?: string) => (v && semver.coerce(v) ? String(semver.major(semver.coerce(v)!)) : "");

export interface Group {
  key: string;
  /** How the members are named in the title: `3 @angular/* packages`, `20 packages via @gitbeaker/rest`. */
  describe: (n: number) => string;
}

/**
 * Which group a change belongs to: the first configured group whose patterns match; else, with `families`, its npm
 * scope with the same kind of bump, and for a major the same major versions (`@angular/*` 17 → 18); else, for a
 * transitive change, the direct package that brings it in (a new dependency tree arrives as one finding).
 */
export function groupOf(c: PackageChange, grouping: Config["grouping"]): Group | undefined {
  const g = grouping.groups.find((x) => matchesAny(c.name, x.packages));
  if (g) return { key: `group:${g.name}`, describe: (n) => `${n} ${g.name} packages` };
  if (!grouping.families) return undefined;
  const scope = scopeOf(c.name);
  if (scope) {
    const majors = c.bump === "major" ? `:${majorOf(c.from)}>${majorOf(c.to)}` : "";
    return { key: `family:${scope}:${c.bump}${majors}`, describe: (n) => `${n} ${scope}/* packages` };
  }
  const root = c.direct ? undefined : c.introducedBy[0]?.[0];
  return root ? { key: `via:${root}`, describe: (n) => `${n} packages via ${root}` } : undefined;
}

function versionsText(members: PackageChange[]): string {
  const pairs = new Set(members.map((c) => `${c.from ?? "∅"} → ${c.to ?? "∅"}`));
  if (pairs.size === 1) return [...pairs][0]!;
  const bumps = new Map<string, number>();
  for (const c of members) bumps.set(c.bump, (bumps.get(c.bump) ?? 0) + 1);
  if (bumps.size > 1) return [...bumps].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${n} ${k}`).join(", ");
  const majors = new Set(members.map((c) => `${majorOf(c.from) || "∅"} → ${majorOf(c.to) || "∅"}`));
  if (majors.size === 1 && members[0]!.bump === "major") return `${[...majors][0]} (major)`;
  return `${members[0]!.bump}, several versions`;
}

/**
 * Collapse package-level findings of libraries released together into one finding per (group, rule, severity):
 * ten `@angular/*` majors become one finding listing the packages, with the union of their routes, files and evidence.
 * A group needs at least two findings; everything else passes through unchanged.
 */
export function groupFindings(findings: Finding[], changes: PackageChange[], config: Config): Finding[] {
  const grouping = config.grouping;
  if (!grouping.families && !grouping.groups.length) return findings;
  const changeOf = new Map(changes.map((c) => [c.name, c]));
  const buckets = new Map<string, { group: Group; items: Finding[] }>();
  const order: (Finding | string)[] = [];
  for (const f of findings) {
    const c = changeOf.get(f.package);
    const g = c && GROUPABLE[f.rule] ? groupOf(c, grouping) : undefined;
    if (!g) { order.push(f); continue; }
    const key = `${g.key}|${f.rule}|${f.severity}`;
    const b = buckets.get(key);
    if (b) b.items.push(f);
    else { buckets.set(key, { group: g, items: [f] }); order.push(key); }
  }
  const out: Finding[] = [];
  for (const entry of order) {
    if (typeof entry !== "string") { out.push(entry); continue; }
    const { group, items } = buckets.get(entry)!;
    if (items.length < 2) { out.push(...items); continue; }
    out.push(merge(entry, group, items, items.map((f) => changeOf.get(f.package)!)));
  }
  return out;
}

/** Dependency-path lines kept in a grouped finding (each member's lockfile line is always kept). */
const MAX_PATH_EVIDENCE = 5;

function merge(key: string, group: Group, items: Finding[], members: PackageChange[]): Finding {
  const sorted = [...items].sort((a, b) => b.affectedComponents.length - a.affectedComponents.length || a.package.localeCompare(b.package));
  const lead = sorted[0]!;
  const names = items.map((f) => f.package).sort();
  const rule = lead.rule;
  const prefix = rule === "dev-only" && lead.severity !== "info" ? "Build pipeline major upgrades" : GROUPABLE[rule]!;
  const shown = names.slice(0, MAX_NAMES).join(", ") + (names.length > MAX_NAMES ? `, … (+${names.length - MAX_NAMES})` : "");

  const routes = new Map<string, RouteRef>();
  for (const f of items) for (const r of f.affectedRoutes) routes.set(r.path, r);
  const seen = new Set<string>();
  const evidence: Evidence[] = [];
  let usage = 0, paths = 0;
  for (const e of items.flatMap((f) => f.evidence)) {
    const k = `${e.type}|${e.ref}|${e.text}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (e.type === "usage" && ++usage > MAX_USAGE_EVIDENCE) continue;
    if (e.ref.startsWith("path:") && ++paths > MAX_PATH_EVIDENCE) continue;
    evidence.push(e);
  }
  const links = [...new Set(items.flatMap((f) => f.storybookLinks ?? []))];
  return {
    id: stableId("group", key),
    package: lead.package,
    packages: names,
    rule,
    severity: lead.severity,
    confidence: CONFIDENCE[Math.min(...items.map((f) => CONFIDENCE.indexOf(f.confidence)))]!,
    title: `${prefix}: ${group.describe(names.length)} (${versionsText(members)}): ${shown}`,
    affectedRoutes: [...routes.values()].sort((a, b) => a.path.localeCompare(b.path)),
    affectedComponents: [...new Set(items.flatMap((f) => f.affectedComponents))].sort(),
    global: items.some((f) => f.global),
    evidence,
    ...(links.length ? { storybookLinks: links } : {}),
  };
}
