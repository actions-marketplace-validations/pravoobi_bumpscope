import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyze, createGitService, createLogger, parseConfig, exitCodeFor } from "../src";

let dir: string;
const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: dir, stdio: "pipe" });
const w = (f: string, c: string | object) => {
  mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  writeFileSync(path.join(dir, f), typeof c === "string" ? c : JSON.stringify(c, null, 2));
};
const DEPS: Record<string, Record<string, string>> = { "react-router-dom": { "inner-lib": "*" }, "@acme/ui": { "ui-icons": "^1" } };
const lock = (v: Record<string, string>) => ({
  lockfileVersion: 3,
  packages: { "": {}, ...Object.fromEntries(Object.entries(v).map(([n, ver]) => [`node_modules/${n}`, { version: ver, ...(DEPS[n] ? { dependencies: DEPS[n] } : {}) }])) },
});
const pkg = (deps: Record<string, string>, dev: Record<string, string> = {}) => ({ name: "app", dependencies: deps, devDependencies: dev });

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "bumpscope-it-"));
  git("init", "-q", "-b", "main");
  w("package.json", pkg({ react: "^17.0.0", "@acme/ui": "^1.0.0", "date-fns": "^2.0.0", lodash: "^4.0.0", "react-router-dom": "^5.0.0" }, { vite: "^4.0.0", eslint: "^8.0.0" }));
  w("package-lock.json", lock({ react: "17.0.2", "@acme/ui": "1.0.0", "date-fns": "2.0.0", lodash: "4.17.20", "react-router-dom": "5.0.0", "inner-lib": "5.0.0", "ui-icons": "1.0.0", vite: "4.0.0", eslint: "8.0.0" }));
  w("src/App.tsx", `import React from "react";\nimport { Button } from "@acme/ui";\nimport fmt from "date-fns/format";\nimport { Link } from "react-router-dom";\nconst x = () => import("lodash");\n`);
  w("src/node_modules_ignored/readme.md", "x");
  git("add", "-A"); git("commit", "-qm", "init");
  // uncommitted upgrade
  w("package.json", pkg({ react: "^18.0.0", "@acme/ui": "^1.1.0", "date-fns": "^3.0.0", lodash: "^4.17.21", "react-router-dom": "^6.0.0" }, { vite: "^5.0.0", eslint: "^9.0.0" }));
  w("package-lock.json", lock({ react: "18.2.0", "@acme/ui": "1.1.0", "date-fns": "3.0.0", lodash: "4.17.21", "react-router-dom": "6.0.0", "inner-lib": "6.0.0", "ui-icons": "1.0.1", vite: "5.0.0", eslint: "9.0.0" }));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("analyze (working tree vs HEAD)", () => {
  it("produces a ranked, evidence-backed focus list", async () => {
    const config = parseConfig({ componentLibraries: [{ package: "@acme/ui" }] });
    const ctx = { cwd: dir, config, git: createGitService(dir), log: createLogger({ quiet: true }), tool: { name: "bumpscope", version: "test" } };
    const { report, exitCode } = await analyze(ctx, { failOn: "high" });

    const by = Object.fromEntries(report.findings.map((f) => [f.package, f]));
    expect(by["react"]).toMatchObject({ rule: "critical-package-major", severity: "high", global: true });
    expect(by["date-fns"]).toMatchObject({ rule: "major-used-no-api-diff", severity: "medium" });
    expect(by["date-fns"]!.evidence.some((e) => e.ref === "src/App.tsx:3")).toBe(true);
    expect(by["@acme/ui"]).toMatchObject({ rule: "component-lib-minor-used", severity: "medium" });
    expect(by["lodash"]).toMatchObject({ rule: "minor-patch-used", severity: "low" }); // dynamic import detected
    expect(by["vite"]).toMatchObject({ severity: "medium" });
    expect(by["eslint"]).toMatchObject({ severity: "info" });
    expect(by["inner-lib"]).toMatchObject({ rule: "transitive-only" });
    expect(by["inner-lib"]!.title).toContain("react-router-dom");
    // A transitive change is attributed to where the app uses the direct package that brings it in.
    expect(by["inner-lib"]).toMatchObject({ severity: "low", confidence: "low", affectedComponents: ["src/App.tsx"] });
    expect(by["inner-lib"]!.title).toMatch(/react-router-dom used in 1 file\(s\)/);
    // Patches only cite those sites; they do not mark files or routes as affected.
    expect(by["ui-icons"]).toMatchObject({ rule: "transitive-only", severity: "info", affectedComponents: [] });
    expect(by["ui-icons"]!.evidence.some((e) => e.ref === "src/App.tsx:2")).toBe(true);

    // sorted most severe first, complete, and fails the gate at "high"
    expect(report.findings[0]!.package).toBe("react");
    expect(report.complete).toBe(true);
    expect(exitCode).toBe(1);
    expect(exitCodeFor(report, "critical")).toBe(0);
  });

  it("falls back to package.json and reports incomplete when the lockfile is missing", async () => {
    git("stash", "-q"); // clean tree
    git("rm", "-q", "package-lock.json"); git("commit", "-qm", "no lock");
    w("package.json", pkg({ react: "^19.0.0" }));
    const ctx = { cwd: dir, config: parseConfig({}), git: createGitService(dir), log: createLogger({ quiet: true }), tool: { name: "bumpscope", version: "test" } };
    const { report, exitCode } = await analyze(ctx, { base: "HEAD" });
    expect(report.complete).toBe(false);
    expect(report.coverage.notes.join(" ")).toMatch(/No lockfile/);
    expect(report.findings.find((f) => f.package === "react")?.rule).toBe("critical-package-major");
    expect(exitCode).toBe(2);
  });
});

describe("git helpers", () => {
  it("changedFiles covers refs and the working tree (incl. untracked); mergeBase finds the fork point", async () => {
    const g = createGitService(dir);
    git("checkout", "-q", "-b", "feature");
    w("src/new.ts", "export {}");
    git("add", "-A"); git("commit", "-qm", "feature work");
    w("untracked.txt", "u");
    expect(await g.changedFiles("main", "HEAD")).toContain("src/new.ts");
    expect(await g.changedFiles("main", "WORKTREE")).toEqual(expect.arrayContaining(["src/new.ts", "untracked.txt"]));
    expect(await g.changedFiles("HEAD", "HEAD")).toEqual([]);
    git("checkout", "-q", "main");
    w("other.txt", "o"); git("add", "-A"); git("commit", "-qm", "main moved");
    const fork = await g.mergeBase("main", "feature");
    expect(fork).toBe((await g.resolve("feature~1")));
  });
});
