import { describe, expect, it } from "vitest";
import { evaluatePackage, groupFindings, groupOf, parseConfig, type Finding, type PackageChange, type UsageSite } from "../src";

const change = (name: string, from: string, to: string, o: Partial<PackageChange> = {}): PackageChange => ({
  name, from, to, bump: "major", direct: true, dependencyType: "prod", introducedBy: [], advisoriesFixed: [], isComponentLibrary: false, isCritical: false, ...o,
});
const use = (pkg: string, file: string, symbol = "x"): UsageSite => ({ package: pkg, symbol, file, line: 1, column: 1, kind: "import" });

function run(changes: PackageChange[], usages: Record<string, UsageSite[]>, config = parseConfig({})): Finding[] {
  const all = changes.flatMap((c) => evaluatePackage(c, usages[c.name] ?? [], { config }));
  return groupFindings(all, changes, config);
}

describe("groupFindings", () => {
  it("collapses a scope released together into one finding per rule and severity", () => {
    const changes = ["core", "common", "forms", "router"].map((n) => change(`@angular/${n}`, "17.3.0", "18.0.0"));
    const out = run(changes, { "@angular/core": [use("@angular/core", "src/a.ts"), use("@angular/core", "src/b.ts")], "@angular/forms": [use("@angular/forms", "src/c.ts")], "@angular/router": [use("@angular/router", "src/a.ts")] });
    // three used → major-used-no-api-diff (medium), one unused → no-usage-found (info, stays alone)
    expect(out.map((f) => f.rule).sort()).toEqual(["major-used-no-api-diff", "no-usage-found"]);
    const g = out.find((f) => f.rule === "major-used-no-api-diff")!;
    expect(g).toMatchObject({
      package: "@angular/core", // most affected files
      packages: ["@angular/core", "@angular/forms", "@angular/router"],
      severity: "medium",
      affectedComponents: ["src/a.ts", "src/b.ts", "src/c.ts"],
      title: "Major upgrade, used, no API difference found: 3 @angular/* packages (17.3.0 → 18.0.0): @angular/core, @angular/forms, @angular/router",
    });
    expect(g.evidence.filter((e) => e.type === "lockfile").map((e) => e.ref)).toEqual(["lockfile:@angular/core", "lockfile:@angular/forms", "lockfile:@angular/router"]);
    expect(out.find((f) => f.rule === "no-usage-found")).toMatchObject({ package: "@angular/common" });
    expect(out.find((f) => f.rule === "no-usage-found")!.packages).toBeUndefined();
  });

  it("keeps symbol-level findings, different majors and unscoped packages apart", () => {
    const changes = [
      change("@mui/material", "5.0.0", "6.0.0"), change("@mui/icons-material", "5.0.0", "6.0.0"), change("@mui/x-date-pickers", "6.0.0", "7.0.0"),
      change("lodash", "4.17.20", "4.17.21", { bump: "patch" }), change("lodash-es", "4.17.20", "4.17.21", { bump: "patch" }),
    ];
    const out = run(changes, {});
    expect(out).toHaveLength(4); // the two @mui 5 → 6 merge; 6 → 7 and both unscoped stay
    expect(out.find((f) => f.packages)!.packages).toEqual(["@mui/icons-material", "@mui/material"]);
  });

  it("uses configured groups first (unscoped too) and can be turned off", () => {
    const changes = [change("react", "17.0.2", "18.2.0", { isCritical: true }), change("react-dom", "17.0.2", "18.2.0", { isCritical: true })];
    const config = parseConfig({ grouping: { groups: [{ name: "React", packages: ["react", "react-dom"] }] } });
    const out = run(changes, {}, config);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ rule: "critical-package-major", global: true, packages: ["react", "react-dom"] });
    expect(out[0]!.title).toMatch(/^Major upgrade of critical packages: 2 React packages \(17\.0\.2 → 18\.2\.0\)/);
    expect(run(changes, {}, parseConfig({ grouping: { families: false } }))).toHaveLength(2);
  });

  it("groups transitive bumps of one scope with several versions", () => {
    const t = (n: string, from: string, to: string) => change(n, from, to, { bump: "patch", direct: false, dependencyType: undefined, introducedBy: [["vite", n]] });
    const out = run([t("@babel/core", "7.24.0", "7.24.1"), t("@babel/parser", "7.24.2", "7.24.5"), t("@babel/types", "7.24.0", "7.24.5")], {});
    expect(out).toHaveLength(1);
    expect(out[0]!.title).toBe("Transitive changes: 3 @babel/* packages (patch, several versions): @babel/core, @babel/parser, @babel/types");
  });

  it("groups unscoped transitive changes by the direct package that brings them in", () => {
    const t = (n: string, from: string | undefined, to: string | undefined, bump: PackageChange["bump"]) =>
      change(n, from!, to!, { from, to, bump, direct: false, dependencyType: undefined, introducedBy: [["@gitbeaker/rest", "@gitbeaker/core", "qs", n]] });
    const via = { "@gitbeaker/rest": [use("@gitbeaker/rest", "src/gitlab.ts")] };
    const config = parseConfig({});
    const changes = [t("side-channel", undefined, "1.1.1", "added"), t("get-intrinsic", undefined, "1.3.0", "added"), t("picoquery", "2.5.0", undefined, "removed")];
    const all = changes.flatMap((c) => evaluatePackage(c, [], { config, via: via["@gitbeaker/rest"] }));
    const out = groupFindings(all, changes, config);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ rule: "transitive-only", severity: "info", affectedComponents: ["src/gitlab.ts"] });
    expect(out[0]!.title).toBe("Transitive changes: 3 packages via @gitbeaker/rest (2 added, 1 removed): get-intrinsic, picoquery, side-channel");
  });

  it("keys a change by group, scope and majors, or the introducing package", () => {
    const g = parseConfig({}).grouping;
    const key = (c: PackageChange) => groupOf(c, g)?.key;
    expect(key(change("@a/x", "1.0.0", "2.0.0"))).toBe("family:@a:major:1>2");
    expect(groupOf(change("@a/x", "1.0.0", "2.0.0"), g)!.describe(3)).toBe("3 @a/* packages");
    expect(key(change("@a/x", "1.0.0", "1.1.0", { bump: "minor" }))).toBe("family:@a:minor");
    expect(key(change("a", "1.0.0", "2.0.0"))).toBeUndefined();
    expect(key(change("a", "1.0.0", "2.0.0", { direct: false, introducedBy: [["b", "a"]] }))).toBe("via:b");
  });
});
