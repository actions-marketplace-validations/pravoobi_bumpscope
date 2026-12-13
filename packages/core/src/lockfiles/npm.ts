import { addEdge, addOrigin, addVersion, addWorkspace, emptyLockfile, type NormalizedLockfile } from "./types";

interface NpmPkg {
  name?: string;
  version?: string;
  resolved?: string;
  integrity?: string;
  link?: boolean;
  dependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, string>;
  requires?: Record<string, string>;
}

/** package-lock.json v1 (nested `dependencies`), v2 and v3 (`packages`). */
export function parseNpmLock(text: string): NormalizedLockfile {
  const lock = emptyLockfile("npm");
  const json = JSON.parse(text) as { packages?: Record<string, NpmPkg>; dependencies?: Record<string, NpmPkg> };

  if (json.packages) {
    for (const [p, pkg] of Object.entries(json.packages)) {
      if (p === "" || pkg.link) continue; // root + symlinks to workspace members
      if (!p.includes("node_modules/")) { addWorkspace(lock, p); continue; } // workspace member
      const name = pkg.name ?? p.slice(p.lastIndexOf("node_modules/") + "node_modules/".length);
      if (!pkg.version) continue;
      addVersion(lock, name, pkg.version);
      addOrigin(lock, name, pkg.version, pkg.resolved, pkg.integrity);
      for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) addEdge(lock, name, dep);
    }
    return lock;
  }

  const walk = (deps: Record<string, NpmPkg> | undefined) => {
    for (const [name, pkg] of Object.entries(deps ?? {})) {
      if (pkg.version) { addVersion(lock, name, pkg.version); addOrigin(lock, name, pkg.version, pkg.resolved, pkg.integrity); }
      for (const dep of Object.keys(pkg.requires ?? {})) addEdge(lock, name, dep);
      walk(pkg.dependencies as Record<string, NpmPkg> | undefined);
    }
  };
  walk(json.dependencies);
  return lock;
}
