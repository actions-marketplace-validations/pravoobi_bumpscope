import { parse } from "yaml";
import { addEdge, addOrigin, addVersion, addWorkspace, emptyLockfile, type NormalizedLockfile } from "./types";

const unquote = (s: string) => s.trim().replace(/^"(.*)"$/, "$1");
const nameOfSpec = (spec: string) => {
  const s = unquote(spec);
  const at = s.indexOf("@", 1);
  return at > 0 ? s.slice(0, at) : s;
};

/** yarn v1 lockfile: an indentation-based format, parsed line by line. */
export function parseYarnClassic(text: string): NormalizedLockfile {
  const lock = emptyLockfile("yarn");
  let names: string[] = [];
  let version: string | undefined;
  const origin: { resolved?: string; integrity?: string } = {};
  let inDeps = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#")) continue;
    if (!line.startsWith(" ")) {
      names = [...new Set(line.replace(/:$/, "").split(",").map(nameOfSpec))];
      version = undefined;
      origin.resolved = origin.integrity = undefined;
      inDeps = false;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const t = line.trim();
    if (indent === 2) {
      inDeps = t === "dependencies:" || t === "optionalDependencies:";
      const m = /^version\s+"?([^"]+)"?$/.exec(t);
      if (m) { version = m[1]!; for (const n of names) addVersion(lock, n, version); }
      const r = /^(resolved|integrity)\s+"?([^"]+)"?$/.exec(t);
      if (r) origin[r[1] as "resolved" | "integrity"] = r[2];
      // `version` comes before `resolved`/`integrity` in a block; record after each so the last line wins.
      if (version && (m || r)) for (const n of names) addOrigin(lock, n, version, origin.resolved, origin.integrity);
    } else if (indent === 4 && inDeps) {
      const dep = unquote(t.split(/\s+/)[0]!);
      for (const n of names) addEdge(lock, n, dep);
    }
  }
  return lock;
}

/** yarn berry (v2+) lockfile is YAML. */
export function parseYarnBerry(text: string): NormalizedLockfile {
  const lock = emptyLockfile("yarn-berry");
  const doc = parse(text) as Record<string, { version?: string; resolution?: string; dependencies?: Record<string, string> }>;
  for (const [key, entry] of Object.entries(doc)) {
    if (key === "__metadata" || !entry?.version) continue;
    const name = nameOfSpec(key.split(",")[0]!);
    const ws = entry.resolution?.indexOf("@workspace:") ?? -1;
    if (ws >= 0) { addWorkspace(lock, entry.resolution!.slice(ws + "@workspace:".length)); continue; }
    addVersion(lock, name, entry.version);
    for (const dep of Object.keys(entry.dependencies ?? {})) addEdge(lock, name, dep);
  }
  return lock;
}
