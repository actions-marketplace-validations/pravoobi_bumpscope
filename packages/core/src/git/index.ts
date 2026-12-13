import { execFile, spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ConfigError } from "../util";

const run = promisify(execFile);
export const WORKTREE = "WORKTREE";

export interface GitService {
  /** Resolve a ref to a full SHA (WORKTREE is returned as-is). */
  resolve(ref: string): Promise<string>;
  /** Default base: merge-base with main/master, else HEAD~1, else HEAD. */
  defaultBase(): Promise<string>;
  /** Common ancestor of two refs, if any. */
  mergeBase(a: string, b: string): Promise<string | undefined>;
  /** Files that differ between base and head (head may be WORKTREE, which includes untracked files). */
  changedFiles(base: string, head: string): Promise<string[]>;
  /** File content at ref (paths relative to the analysis root). undefined if missing. */
  show(ref: string, relPath: string): Promise<string | undefined>;
  /** All files at ref, relative to the analysis root. */
  listFiles(ref: string): Promise<string[]>;
  /** Path of the analysis root inside the repository (`apps/web/`, `""` at the repo root). */
  prefix?(): Promise<string>;
  /** Read many files at once (one git process for refs). Missing files are absent from the map. */
  readMany(ref: string, relPaths: string[]): Promise<Map<string, string>>;
  /** Check out `ref` into a detached worktree at `dest`; returns the analysis root inside it (same sub-path as cwd in the repo). */
  worktreeAdd(dest: string, ref: string): Promise<string>;
  worktreeRemove(dest: string): Promise<void>;
}

export function createGitService(cwd: string): GitService {
  const git = async (args: string[]): Promise<string> => {
    const { stdout } = await run("git", args, { cwd, maxBuffer: 512 * 1024 * 1024, windowsHide: true });
    return stdout;
  };
  const tryGit = async (args: string[]): Promise<string | undefined> => {
    try {
      return (await git(args)).trim();
    } catch {
      return undefined;
    }
  };

  return {
    async resolve(ref) {
      if (ref === WORKTREE) return WORKTREE;
      const sha = await tryGit(["rev-parse", "--verify", `${ref}^{commit}`]);
      if (!sha) throw new ConfigError(`Cannot resolve git ref "${ref}" (shallow clone? try fetch-depth: 0)`);
      return sha;
    },

    async defaultBase() {
      if (!(await tryGit(["rev-parse", "--verify", "HEAD"]))) {
        throw new ConfigError("Repository has no commits yet; nothing to compare against.");
      }
      for (const cand of ["origin/main", "origin/master", "main", "master"]) {
        if (!(await tryGit(["rev-parse", "--verify", cand]))) continue;
        const mb = await tryGit(["merge-base", "HEAD", cand]);
        if (mb) return mb;
      }
      return (await tryGit(["rev-parse", "--verify", "HEAD~1"])) ?? (await git(["rev-parse", "HEAD"])).trim();
    },

    async mergeBase(a, b) {
      return tryGit(["merge-base", a, b]);
    },

    async changedFiles(base, head) {
      const split = (s: string) => s.split("\0").filter(Boolean);
      if (head === WORKTREE) {
        const tracked = split(await git(["diff", "--name-only", "--relative", "-z", base]));
        const untracked = split(await git(["ls-files", "--others", "--exclude-standard", "-z"]));
        return [...new Set([...tracked, ...untracked])].sort();
      }
      return split(await git(["diff", "--name-only", "--relative", "-z", base, head])).sort();
    },

    async show(ref, relPath) {
      if (ref === WORKTREE) {
        const p = path.join(cwd, relPath);
        return existsSync(p) ? readFile(p, "utf8") : undefined;
      }
      try {
        return await git(["show", `${ref}:./${relPath.replace(/\\/g, "/")}`]);
      } catch {
        return undefined;
      }
    },

    async readMany(ref, relPaths) {
      const out = new Map<string, string>();
      if (ref === WORKTREE) {
        const CHUNK = 64;
        for (let i = 0; i < relPaths.length; i += CHUNK) {
          await Promise.all(
            relPaths.slice(i, i + CHUNK).map(async (p) => {
              try { out.set(p, await readFile(path.join(cwd, p), "utf8")); } catch { /* missing */ }
            }),
          );
        }
        return out;
      }
      if (!relPaths.length) return out;
      const prefix = (await git(["rev-parse", "--show-prefix"])).trim();
      const buf = await new Promise<Buffer>((resolve, reject) => {
        const p = spawn("git", ["cat-file", "--batch"], { cwd, windowsHide: true });
        const chunks: Buffer[] = [];
        p.stdout.on("data", (c: Buffer) => chunks.push(c));
        p.on("error", reject);
        p.on("close", () => resolve(Buffer.concat(chunks)));
        p.stdin.end(relPaths.map((r) => `${ref}:${prefix}${r.replace(/\\/g, "/")}\n`).join(""));
      });
      // Output per object: "<sha> <type> <size>\n<bytes>\n" or "<name> missing\n"; order matches input.
      let pos = 0;
      for (const rel of relPaths) {
        const nl = buf.indexOf(10, pos);
        if (nl < 0) break;
        const header = buf.toString("utf8", pos, nl);
        pos = nl + 1;
        const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
        if (!m) continue; // missing / ambiguous
        const size = Number(m[2]);
        if (m[1] === "blob") out.set(rel, buf.toString("utf8", pos, pos + size));
        pos += size + 1;
      }
      return out;
    },

    async worktreeAdd(dest, ref) {
      await this.worktreeRemove(dest);
      await git(["worktree", "add", "--detach", dest, ref]);
      const prefix = (await git(["rev-parse", "--show-prefix"])).trim();
      return path.join(dest, prefix);
    },

    async worktreeRemove(dest) {
      await tryGit(["worktree", "remove", "--force", dest]);
      await rm(dest, { recursive: true, force: true });
      await tryGit(["worktree", "prune"]);
    },

    async prefix() {
      return (await tryGit(["rev-parse", "--show-prefix"])) ?? "";
    },

    async listFiles(ref) {
      const out =
        ref === WORKTREE
          ? await git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
          : await git(["ls-tree", "-r", "--name-only", "-z", ref, "--", "."]);
      const files = out.split("\0").filter(Boolean);
      return ref === WORKTREE ? files.filter((f) => existsSync(path.join(cwd, f))) : files;
    },
  };
}
