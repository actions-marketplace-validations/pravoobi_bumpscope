import type { PackageManager } from "../types";

/** Where an installed version came from, as the lockfile records it. */
export interface PackageOrigin {
  /** Tarball URL (absent when the lockfile does not record one, e.g. pnpm for the default registry). */
  resolved?: string;
  /** Subresource-integrity string (`sha512-…`). */
  integrity?: string;
}

export interface NormalizedLockfile {
  packageManager: PackageManager;
  /** `name@version` → origin, for versions whose lockfile entry records a tarball URL or integrity. */
  origins: Map<string, PackageOrigin>;
  /** package name → installed versions */
  versions: Map<string, Set<string>>;
  /** package name → names of packages it depends on (merged across versions) */
  edges: Map<string, Set<string>>;
  /**
   * Directories of workspace members (relative to the lockfile, never `.`), as the lockfile lists them. Their
   * packages are linked, not installed, so they have no versions; the detector reads their package.json to follow
   * the dependencies of internal libraries the app imports.
   */
  workspaces: string[];
}

export function emptyLockfile(pm: PackageManager): NormalizedLockfile {
  return { packageManager: pm, versions: new Map(), edges: new Map(), origins: new Map(), workspaces: [] };
}
export function addWorkspace(l: NormalizedLockfile, dir: string): void {
  const d = dir.replace(/\\/g, "/").replace(/^\.\/|\/$/g, "");
  if (d && d !== "." && !d.split("/").includes("node_modules") && !l.workspaces.includes(d)) l.workspaces.push(d);
}
export function addVersion(l: NormalizedLockfile, name: string, version: string): void {
  let s = l.versions.get(name);
  if (!s) l.versions.set(name, (s = new Set()));
  s.add(version);
}
const SRI = /^(?:sha512|sha384|sha256|sha1)-[A-Za-z0-9+/=]+$/;

/** Record an origin; only http(s) tarball URLs and SRI integrity strings are kept (git, file and link specs cannot be fetched from a registry). */
export function addOrigin(l: NormalizedLockfile, name: string, version: string, resolved: unknown, integrity: unknown): void {
  const origin: PackageOrigin = {};
  if (typeof resolved === "string" && /^https?:\/\//.test(resolved)) origin.resolved = resolved.replace(/#.*$/, "");
  if (typeof integrity === "string") {
    const first = integrity.split(/\s+/).find((s) => SRI.test(s));
    if (first) origin.integrity = first;
  }
  if (origin.resolved || origin.integrity) l.origins.set(`${name}@${version}`, origin);
}
export function addEdge(l: NormalizedLockfile, from: string, to: string): void {
  let s = l.edges.get(from);
  if (!s) l.edges.set(from, (s = new Set()));
  s.add(to);
}
