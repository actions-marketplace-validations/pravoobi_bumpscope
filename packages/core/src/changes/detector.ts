import path from "node:path";
import semver from "semver";
import type { GitService } from "../git";
import { addEdge, parseLockfile, type NormalizedLockfile, type PackageOrigin } from "../lockfiles";
import { locateLockfile, scopeLockfile, type LockfileLocation } from "./locate";
import type { Config } from "../config/schema";
import type { ChangeSet, PackageChange, PackageManager } from "../types";
import { matchesAny } from "../util";
import { classifyBump, diffVersions, introducedByPaths, type VersionDelta } from "./diff";

type DepType = "prod" | "dev" | "peer" | "optional";
interface DirectDep { type: DepType; spec: string }

interface Snapshot {
  direct: Map<string, DirectDep>;
  lock?: NormalizedLockfile;
  lockFile?: LockfileLocation;
  lockError?: string;
  /** Workspace libraries whose dependencies were added to the lockfile graph. */
  linked: Set<string>;
  manifests: number;
  notes: string[];
}

const DEP_FIELDS: [string, DepType][] = [
  ["dependencies", "prod"],
  ["devDependencies", "dev"],
  ["optionalDependencies", "optional"],
  ["peerDependencies", "peer"],
];
const TYPE_PRIORITY: DepType[] = ["prod", "optional", "peer", "dev"];

async function snapshot(git: GitService, ref: string, configuredLockfile?: string): Promise<Snapshot> {
  const files = await git.listFiles(ref);
  const { location, notes } = await locateLockfile(git, ref, files, configuredLockfile);
  let manifests = files.filter((f) => path.posix.basename(f) === "package.json" && !f.includes("node_modules/"));
  // A lockfile in a subdirectory belongs to the project there: only its manifests declare the dependencies.
  if (location?.placement === "below") manifests = manifests.filter((m) => m.startsWith(`${location.dir}/`));
  const direct = new Map<string, DirectDep>();
  for (const m of manifests) {
    const text = await git.show(ref, m);
    if (!text) continue;
    let json: Record<string, unknown>;
    try { json = JSON.parse(text); } catch { continue; }
    for (const [field, type] of DEP_FIELDS) {
      for (const [name, spec] of Object.entries((json[field] ?? {}) as Record<string, string>)) {
        const prev = direct.get(name);
        if (!prev || TYPE_PRIORITY.indexOf(type) < TYPE_PRIORITY.indexOf(prev.type)) direct.set(name, { type, spec: String(spec) });
      }
    }
  }
  const snap: Snapshot = { direct, manifests: manifests.length, notes, lockFile: location, linked: new Set() };
  if (location) {
    let lock: NormalizedLockfile | undefined;
    try {
      lock = parseLockfile(location.name, location.text);
    } catch (e) {
      snap.lockError = `${location.path}: ${(e as Error).message}`;
    }
    if (lock) {
      snap.linked = await linkWorkspaces(git, ref, location, lock);
      // A workspace lockfile above the analysis root also locks sibling projects: keep what this project reaches.
      snap.lock = location.placement === "above" ? scopeLockfile(lock, direct.keys(), snap.linked) : lock;
    }
  }
  return snap;
}

/** Fields of a workspace library's manifest whose packages reach the app that links it. */
const LINKED_FIELDS = ["dependencies", "optionalDependencies"];

/**
 * Workspace libraries are linked, not installed, so the lockfile has no edges from their names. Read each member's
 * package.json and add `name → dependency` edges, so a change below an internal library the app imports is traced
 * to it (and kept when a workspace lockfile is scoped). Returns the names of the linked libraries.
 */
async function linkWorkspaces(git: GitService, ref: string, location: LockfileLocation, lock: NormalizedLockfile): Promise<Set<string>> {
  const linked = new Set<string>();
  const texts = await Promise.all(lock.workspaces.map((d) => git.show(ref, path.posix.join(location.dir || ".", d, "package.json"))));
  for (const text of texts) {
    if (!text) continue;
    let json: Record<string, unknown>;
    try { json = JSON.parse(text); } catch { continue; }
    const name = json.name;
    if (typeof name !== "string" || !name || lock.versions.has(name)) continue;
    linked.add(name);
    for (const field of LINKED_FIELDS) for (const dep of Object.keys((json[field] ?? {}) as Record<string, string>)) addEdge(lock, name, dep);
  }
  return linked;
}

/** The linked libraries this project reaches from its own dependencies (directly or through other linked libraries). */
function reachableLinked(s: Snapshot): Set<string> {
  const out = new Set<string>();
  const queue = [...s.direct.keys()].filter((n) => s.linked.has(n));
  while (queue.length) {
    const n = queue.pop()!;
    if (out.has(n)) continue;
    out.add(n);
    for (const d of s.lock?.edges.get(n) ?? []) if (s.linked.has(d)) queue.push(d);
  }
  return out;
}

const LINK_SPEC =/^(?:workspace|link|file|portal):/;

export interface DetectResult {
  changeSet: ChangeSet;
  /** Direct dependency names at head (all manifests); used for framework detection. */
  headDirect: Set<string>;
  /** Head direct dependencies declared only as devDependencies (build and test tooling). */
  headDevOnly: Set<string>;
  /** Installed versions at head (name → versions), when a lockfile was parsed. */
  headVersions?: Map<string, Set<string>>;
  /** `name@version` → tarball URL / integrity from the base and head lockfiles. */
  origins: Map<string, PackageOrigin>;
  /** The lockfile used (head, else base), relative to the analysis root. */
  lockfile?: { path: string; placement: LockfileLocation["placement"] };
  /** Workspace libraries (linked, not installed) whose dependencies were followed, at head. */
  linked: Set<string>;
  complete: boolean;
  notes: string[];
}

export async function detectChanges(git: GitService, config: Config, baseRef: string, headRef: string): Promise<DetectResult> {
  const [base, head] = await Promise.all([snapshot(git, baseRef, config.lockfile), snapshot(git, headRef, config.lockfile)]);
  const notes: string[] = [...new Set([...base.notes, ...head.notes])];
  let complete = true;
  const loc = head.lockFile ?? base.lockFile;
  if (loc?.placement === "above") notes.push(`Using the workspace lockfile ${loc.path}, limited to packages reachable from this project's dependencies (a version that only another workspace project uses can still appear if this project uses the same package).`);
  else if (loc?.placement === "below") notes.push(`Using the lockfile ${loc.path} and the package.json files under ${loc.dir}/.`);
  // Linked libraries outside this project whose manifest could not be found (Yarn 1 lockfiles list no workspace members).
  const unfollowed = [...head.direct]
    .filter(([n, d]) => LINK_SPEC.test(d.spec) && (loc?.placement === "above" || d.spec.includes("../")) && !head.linked.has(n) && !head.lock?.versions.has(n))
    .map(([n]) => n).sort();
  if (head.lock && unfollowed.length) notes.push(`Dependencies of linked package(s) ${unfollowed.join(", ")} are not followed (the lockfile does not list them as workspace members); changes below them are reported without a path.`);

  const pm: PackageManager = head.lock?.packageManager ?? base.lock?.packageManager ?? "npm";
  let deltas: VersionDelta[];
  let source: "lockfile" | "package.json";

  if (base.lock && head.lock) {
    source = "lockfile";
    deltas = diffVersions(base.lock.versions, head.lock.versions);
  } else {
    source = "package.json";
    complete = false;
    for (const [label, s] of [["base", base], ["head", head]] as const) {
      if (s.lockError) notes.push(`Lockfile parse failed at ${label} (${s.lockError}).`);
      else if (!s.lock) notes.push(`No lockfile found at ${label}.`);
    }
    notes.push("Falling back to package.json ranges: transitive changes are not visible.");
    deltas = [];
    for (const name of new Set([...base.direct.keys(), ...head.direct.keys()])) {
      const from = base.direct.get(name)?.spec, to = head.direct.get(name)?.spec;
      if (from !== to) deltas.push({ name, from, to });
    }
    deltas.sort((a, b) => a.name.localeCompare(b.name));
  }

  const lockFor = (d: VersionDelta) => (d.to ? head.lock : base.lock);
  const snapFor = (d: VersionDelta) => (d.to ? head : base);
  const changes: PackageChange[] = [];
  for (const d of deltas) {
    let bump = classifyBump(d.from, d.to);
    const headSpec = head.direct.get(d.name)?.spec ?? "";
    const baseSpec = base.direct.get(d.name)?.spec ?? "";
    if (headSpec.startsWith("npm:") && headSpec !== baseSpec && d.from && d.to) bump = "replaced";
    if (!bump) continue;
    const s = snapFor(d);
    const dd = s.direct.get(d.name) ?? (d.to ? base : head).direct.get(d.name);
    const direct = !!s.direct.get(d.name);
    const lock = lockFor(d);
    changes.push({
      name: d.name,
      from: d.from,
      to: d.to,
      bump,
      direct,
      dependencyType: dd?.type,
      introducedBy: !direct && lock ? introducedByPaths(lock, new Set(s.direct.keys()), d.name) : [],
      advisoriesFixed: [],
      isComponentLibrary: config.componentLibraries.some((l) => l.package === d.name),
      isCritical: matchesAny(d.name, config.criticalPackages),
    });
  }

  if (source === "lockfile" && base.manifests === 0 && head.manifests === 0) {
    notes.push("No package.json found at either ref.");
    complete = false;
  }

  return {
    changeSet: { base: baseRef, head: headRef, packageManager: pm, changes },
    headDirect: new Set(head.direct.keys()),
    headDevOnly: new Set([...head.direct].filter(([, d]) => d.type === "dev").map(([n]) => n)),
    headVersions: head.lock?.versions,
    origins: new Map([...(base.lock?.origins ?? []), ...(head.lock?.origins ?? [])]),
    lockfile: loc && { path: loc.path, placement: loc.placement },
    linked: reachableLinked(head),
    complete,
    notes,
  };
}

/** True when `semver` considers `v` a plain version (helper for reporters). */
export const isSemver = (v?: string) => !!v && !!semver.valid(v);
