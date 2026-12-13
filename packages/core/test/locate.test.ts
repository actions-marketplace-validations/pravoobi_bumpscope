import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyze, createGitService, createLogger, detectChanges, emptyLockfile, addEdge, addVersion, parseConfig, parseLockfile, scopeLockfile, WORKTREE } from "../src";

let repo: string;
const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo, stdio: "pipe" });
const write = (rel: string, json: object) => {
  mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  writeFileSync(path.join(repo, rel), JSON.stringify(json, null, 2));
};

/** An npm workspace: apps/web uses `a` (which depends on `c`), apps/admin uses `b`. One lockfile at the repo root. */
const workspace = (a: string, b: string, c: string) => {
  write("package.json", { name: "root", private: true, workspaces: ["apps/*"] });
  write("apps/web/package.json", { name: "web", dependencies: { a: `^${a}` } });
  write("apps/admin/package.json", { name: "admin", dependencies: { b: `^${b}` } });
  write("package-lock.json", {
    lockfileVersion: 3,
    packages: {
      "": { name: "root", workspaces: ["apps/*"] },
      "apps/web": { name: "web", dependencies: { a: `^${a}` } },
      "apps/admin": { name: "admin", dependencies: { b: `^${b}` } },
      "node_modules/web": { resolved: "apps/web", link: true },
      "node_modules/admin": { resolved: "apps/admin", link: true },
      "node_modules/a": { version: a, dependencies: { c: "^1" } },
      "node_modules/b": { version: b },
      "node_modules/c": { version: c },
    },
  });
};

beforeAll(() => {
  repo = mkdtempSync(path.join(os.tmpdir(), "bumpscope-locate-"));
  git("init", "-q", "-b", "main");
  workspace("1.0.0", "1.0.0", "1.0.0");
  git("add", "-A"); git("commit", "-qm", "base");
  workspace("2.0.0", "2.0.0", "1.1.0");
  git("add", "-A"); git("commit", "-qm", "head");
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

const detect = (dir: string, config: object = {}, head = "HEAD") =>
  detectChanges(createGitService(path.join(repo, dir)), parseConfig(config), "HEAD~1", head);
const names = (r: Awaited<ReturnType<typeof detect>>) => r.changeSet.changes.map((c) => `${c.name}:${c.direct ? "direct" : "transitive"}`).sort();

describe("lockfile location", () => {
  it("uses the workspace lockfile above the app and keeps only what the app reaches", async () => {
    const r = await detect("apps/web");
    expect(r.complete).toBe(true);
    expect(names(r)).toEqual(["a:direct", "c:transitive"]);
    expect(r.lockfile).toEqual({ path: "../../package-lock.json", placement: "above" });
    expect(r.notes.join("\n")).toMatch(/Using the workspace lockfile \.\.\/\.\.\/package-lock\.json/);
  });

  it("reads the working tree the same way, scoped to the other app", async () => {
    const r = await detect("apps/admin", {}, WORKTREE);
    expect(names(r)).toEqual(["b:direct"]); // not web's a or c
  });

  it("at the repo root, the lockfile is here and covers every workspace project", async () => {
    const r = await detect(".");
    expect(r.lockfile?.placement).toBe("here");
    expect(names(r)).toEqual(["a:direct", "b:direct", "c:transitive"]);
  });

  it("accepts a configured path", async () => {
    const r = await detect("apps/web", { lockfile: "../../package-lock.json" });
    expect(names(r)).toEqual(["a:direct", "c:transitive"]);
    await expect(detect("apps/web", { lockfile: "../../poetry.lock" })).rejects.toThrow(/lockfile must name one of/);
    const missing = await detect("apps/web", { lockfile: "../../yarn.lock" });
    expect(missing.complete).toBe(false);
    expect(missing.notes).toContain("Configured lockfile ../../yarn.lock not found.");
  });
});

describe("lockfile below the analysis root", () => {
  let below: string;
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: below, stdio: "pipe" });
  const w = (rel: string, json: object) => {
    mkdirSync(path.dirname(path.join(below, rel)), { recursive: true });
    writeFileSync(path.join(below, rel), JSON.stringify(json));
  };
  const state = (v: string) => {
    w("tools/package.json", { name: "tools", devDependencies: { eslint: "^9" } }); // no lockfile: not the app
    w("frontend/package.json", { name: "app", dependencies: { a: `^${v}` } });
    w("frontend/package-lock.json", { lockfileVersion: 3, packages: { "": {}, "node_modules/a": { version: v } } });
  };
  beforeAll(() => {
    below = mkdtempSync(path.join(os.tmpdir(), "bumpscope-below-"));
    g("init", "-q", "-b", "main");
    state("1.0.0"); g("add", "-A"); g("commit", "-qm", "base");
    state("2.0.0"); g("add", "-A"); g("commit", "-qm", "head");
  });
  afterAll(() => rmSync(below, { recursive: true, force: true }));

  it("uses a single lockfile in a subdirectory with the manifests under it", async () => {
    const r = await detectChanges(createGitService(below), parseConfig({}), "HEAD~1", "HEAD");
    expect(r.lockfile).toEqual({ path: "frontend/package-lock.json", placement: "below" });
    expect(r.changeSet.changes.map((c) => c.name)).toEqual(["a"]);
    expect(r.complete).toBe(true);
  });

  it("asks for a choice when several subdirectories have lockfiles", async () => {
    w("admin/package.json", { name: "admin", dependencies: { b: "^1" } });
    w("admin/package-lock.json", { lockfileVersion: 3, packages: { "": {}, "node_modules/b": { version: "1.0.0" } } });
    g("add", "-A"); g("commit", "-qm", "second app");
    const r = await detectChanges(createGitService(below), parseConfig({}), "HEAD~1", "HEAD");
    expect(r.complete).toBe(false);
    expect(r.notes.join("\n")).toMatch(/Found 2 lockfiles in subdirectories \(admin\/package-lock.json, frontend\/package-lock.json\); run bumpscope in the app's directory or set `lockfile`/);
  });
});

describe("internal workspace libraries", () => {
  let ws: string;
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: ws, stdio: "pipe" });
  const put = (rel: string, text: string) => {
    mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
    writeFileSync(path.join(ws, rel), text);
  };
  /** apps/web links @acme/ui (workspace:*), which depends on lodash and has vitest as a dev dependency. */
  const state = (lodash: string, vitest: string) => {
    put("apps/web/src/App.tsx", 'import { Button } from "@acme/ui";\nexport const App = () => Button;\n');
    put("pnpm-workspace.yaml", "packages:\n  - apps/*\n  - packages/*\n");
    put("package.json", JSON.stringify({ name: "root", private: true }));
    put("apps/web/package.json", JSON.stringify({ name: "web", dependencies: { "@acme/ui": "workspace:*", react: "^18" } }));
    put("packages/ui/package.json", JSON.stringify({ name: "@acme/ui", dependencies: { lodash: "^4" }, devDependencies: { vitest: "^1" } }));
    put("pnpm-lock.yaml", [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .: {}",
      "  apps/web:",
      "    dependencies:",
      "      '@acme/ui': {specifier: 'workspace:*', version: link:../../packages/ui}",
      "      react: {specifier: ^18, version: 18.2.0}",
      "  packages/ui:",
      "    dependencies:",
      `      lodash: {specifier: ^4, version: ${lodash}}`,
      "    devDependencies:",
      `      vitest: {specifier: ^1, version: ${vitest}}`,
      "packages:",
      `  lodash@${lodash}: {resolution: {integrity: sha512-x}}`,
      "  react@18.2.0: {resolution: {integrity: sha512-r}}",
      `  vitest@${vitest}: {resolution: {integrity: sha512-v}}`,
      "snapshots:",
      `  lodash@${lodash}: {}`,
      "  react@18.2.0: {}",
      `  vitest@${vitest}: {}`,
      "",
    ].join("\n"));
  };
  beforeAll(() => {
    ws = mkdtempSync(path.join(os.tmpdir(), "bumpscope-wslib-"));
    g("init", "-q", "-b", "main");
    state("4.17.20", "1.0.0"); g("add", "-A"); g("commit", "-qm", "base");
    state("4.18.0", "1.1.0"); g("add", "-A"); g("commit", "-qm", "head");
  });
  afterAll(() => rmSync(ws, { recursive: true, force: true }));

  it("follows the dependencies of a linked library the app imports", async () => {
    const r = await detectChanges(createGitService(path.join(ws, "apps/web")), parseConfig({}), "HEAD~1", "HEAD");
    expect(r.lockfile?.placement).toBe("above");
    expect([...r.linked]).toEqual(["@acme/ui"]);
    // lodash comes in through @acme/ui; the library's dev tooling (vitest) does not reach the app.
    expect(r.changeSet.changes.map((c) => [c.name, c.direct, c.introducedBy])).toEqual([["lodash", false, [["@acme/ui", "lodash"]]]]);
    expect(r.notes.join("\n")).not.toMatch(/not followed/);
  });

  it("attributes the change to the files that import the library", async () => {
    const cwd = path.join(ws, "apps/web");
    const ctx = { cwd, config: parseConfig({}), git: createGitService(cwd), log: createLogger({ quiet: true }), tool: { name: "bumpscope", version: "test" } };
    const { report } = await analyze(ctx, { base: "HEAD~1", head: "HEAD" });
    const f = report.findings.find((x) => x.package === "lodash");
    expect(f).toMatchObject({ rule: "transitive-only", severity: "info", affectedComponents: ["src/App.tsx"] });
    expect(f!.title).toBe("Transitive minor: lodash (4.17.20 → 4.18.0) via @acme/ui → lodash; @acme/ui used in 1 file(s)");
  });

  it("records workspace members in every lockfile format", () => {
    expect(parseLockfile("pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  apps/web: {}\n  packages/ui: {}\n").workspaces).toEqual(["apps/web", "packages/ui"]);
    expect(parseLockfile("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "packages/ui": { name: "@acme/ui" }, "node_modules/@acme/ui": { resolved: "packages/ui", link: true } } })).workspaces).toEqual(["packages/ui"]);
    const berry = '__metadata:\n  version: 8\n"@acme/ui@workspace:packages/ui":\n  version: 0.0.0-use.local\n  resolution: "@acme/ui@workspace:packages/ui"\n"root@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "root@workspace:."\n';
    expect(parseLockfile("yarn.lock", berry).workspaces).toEqual(["packages/ui"]);
  });
});

describe("scopeLockfile", () => {
  it("keeps the closure of the roots, with origins", () => {
    const l = emptyLockfile("pnpm");
    for (const [n, v] of [["a", "1.0.0"], ["b", "1.0.0"], ["c", "1.0.0"], ["d", "1.0.0"]]) addVersion(l, n!, v!);
    addEdge(l, "a", "c");
    addEdge(l, "c", "a"); // cycle
    addEdge(l, "b", "d");
    l.origins.set("c@1.0.0", { integrity: "sha512-c=" });
    l.origins.set("d@1.0.0", { integrity: "sha512-d=" });
    const s = scopeLockfile(l, ["a", "missing"]);
    expect([...s.versions.keys()].sort()).toEqual(["a", "c"]);
    expect([...s.origins.keys()]).toEqual(["c@1.0.0"]);
  });
});
