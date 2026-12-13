import path from "node:path";
import type { GitService } from "../git";
import { LOCKFILE_NAMES, emptyLockfile, type NormalizedLockfile } from "../lockfiles";
import { ConfigError } from "../util";

/**
 * Where the lockfile sits relative to the analysis root (the directory bumpscope runs in):
 * - `here`: in the root itself (the common case);
 * - `above`: in an ancestor inside the repository, e.g. a pnpm/npm/yarn workspace lockfile at the repo root while the
 *   app lives in `apps/web`. It is shared with other workspace projects, so it is scoped to this project's dependencies;
 * - `below`: in a subdirectory, e.g. a repo whose only app (and lockfile) is `frontend/`.
 */
export type LockfilePlacement = "here" | "above" | "below";

export interface LockfileLocation {
  /** Path relative to the analysis root, with forward slashes (may start with `../`). */
  path: string;
  /** Lockfile file name (selects the parser). */
  name: string;
  /** Directory of the lockfile relative to the analysis root (`""` for here). */
  dir: string;
  placement: LockfilePlacement;
  /** Content at the ref. */
  text: string;
}

const isLockName = (n: string): boolean => (LOCKFILE_NAMES as readonly string[]).includes(n);

/**
 * Find the lockfile for one ref: the configured `lockfile`, else one in the root, else the nearest in an ancestor
 * directory up to the repository root, else a single one in a subdirectory. Several candidates in subdirectories
 * are ambiguous and give a note instead.
 */
export async function locateLockfile(git: GitService, ref: string, files: string[], configured?: string): Promise<{ location?: LockfileLocation; notes: string[] }> {
  const notes: string[] = [];
  const at = async (rel: string, placement: LockfilePlacement): Promise<LockfileLocation | undefined> => {
    const text = await git.show(ref, rel);
    if (text === undefined) return undefined;
    const dir = path.posix.dirname(rel);
    return { path: rel, name: path.posix.basename(rel), dir: dir === "." ? "" : dir, placement, text };
  };

  if (configured) {
    const rel = path.posix.normalize(configured.replace(/\\/g, "/")).replace(/^\.\//, "");
    if (!isLockName(path.posix.basename(rel))) throw new ConfigError(`lockfile must name one of ${LOCKFILE_NAMES.join(", ")} (got "${configured}").`);
    const placement: LockfilePlacement = rel.startsWith("../") ? "above" : rel.includes("/") ? "below" : "here";
    const location = await at(rel, placement);
    if (!location) notes.push(`Configured lockfile ${rel} not found.`);
    return { location, notes };
  }

  for (const name of LOCKFILE_NAMES) if (files.includes(name)) { const l = await at(name, "here"); if (l) return { location: l, notes }; }

  const depth = (await git.prefix?.())?.split("/").filter(Boolean).length ?? 0;
  for (let up = 1; up <= depth; up++) {
    for (const name of LOCKFILE_NAMES) {
      const l = await at(`${"../".repeat(up)}${name}`, "above");
      if (l) return { location: l, notes };
    }
  }

  const below = files.filter((f) => isLockName(path.posix.basename(f)) && !f.split("/").includes("node_modules")).sort();
  if (below.length === 1) {
    const l = await at(below[0]!, "below");
    if (l) return { location: l, notes };
  } else if (below.length > 1) {
    notes.push(`Found ${below.length} lockfiles in subdirectories (${below.slice(0, 4).join(", ")}${below.length > 4 ? ", …" : ""}); run bumpscope in the app's directory or set \`lockfile\` in the config.`);
  }
  return { notes };
}

/**
 * Restrict a lockfile to the packages reachable from `roots` (the project's direct dependency names), following the
 * lockfile's dependency edges. Used for a workspace lockfile shared with other projects. Names are matched, not
 * versions, so a version used only by a sibling project can still appear when this project uses another version.
 * `linked` names workspace libraries (no installed version): they are walked through, so the dependencies of an
 * internal library the project imports stay in scope.
 */
export function scopeLockfile(lock: NormalizedLockfile, roots: Iterable<string>, linked: ReadonlySet<string> = new Set()): NormalizedLockfile {
  const known = (n: string) => lock.versions.has(n) || linked.has(n);
  const keep = new Set<string>();
  const queue = [...roots].filter(known);
  while (queue.length) {
    const name = queue.pop()!;
    if (keep.has(name)) continue;
    keep.add(name);
    for (const dep of lock.edges.get(name) ?? []) if (!keep.has(dep) && known(dep)) queue.push(dep);
  }
  const out = emptyLockfile(lock.packageManager);
  out.workspaces = [...lock.workspaces];
  for (const name of keep) {
    const versions = lock.versions.get(name);
    if (versions) out.versions.set(name, versions);
    const edges = lock.edges.get(name);
    if (edges) out.edges.set(name, edges);
  }
  for (const [key, origin] of lock.origins) {
    const name = key.slice(0, key.lastIndexOf("@"));
    if (keep.has(name)) out.origins.set(key, origin);
  }
  return out;
}
