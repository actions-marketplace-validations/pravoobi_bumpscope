import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGitService, detectChanges, emptyLockfile, addEdge, addVersion, parseConfig, scopeLockfile, WORKTREE } from "../src";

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
