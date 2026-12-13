import { parseAllDocuments } from "yaml";
import { addEdge, addOrigin, addVersion, addWorkspace, emptyLockfile, type NormalizedLockfile } from "./types";

interface PnpmEntry {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  resolution?: { integrity?: string; tarball?: string };
}

/** Split a pnpm package key (v5 `/a/1.0.0`, v6 `/a@1.0.0(peer)`, v9 `a@1.0.0(peer)`) into name + version. */
export function parsePnpmKey(rawKey: string): { name: string; version: string } | undefined {
  let key = rawKey.replace(/^\//, "");
  const paren = key.indexOf("(");
  if (paren > 0) key = key.slice(0, paren);
  // v5: name/version[_peerhash]. The version segment has no "@" (v6/v9 `scope/3d@1.0.0` must not match).
  const v5 = /^(.+?)\/(\d[^/_@]*)(?:_[^/]*)?$/.exec(key);
  if (v5) return { name: v5[1]!, version: v5[2]! };
  const at = key.lastIndexOf("@");
  if (at > 0) return { name: key.slice(0, at), version: key.slice(at + 1) };
  return undefined;
}

type PnpmDoc = { importers?: Record<string, Record<string, unknown>>; packages?: Record<string, PnpmEntry>; snapshots?: Record<string, PnpmEntry> };

const ENV_KEYS = new Set(["configDependencies", "packageManagerDependencies"]);
/** pnpm 11+ may put a document recording pnpm itself (`packageManagerDependencies`) before the project lockfile. */
const isEnvDoc = (d: PnpmDoc) => {
  const keys = Object.values(d.importers ?? {}).flatMap((imp) => Object.keys(imp ?? {}));
  return keys.length > 0 && keys.every((k) => ENV_KEYS.has(k));
};

/** The project's lockfile document; pnpm's own environment document is skipped. */
function projectDoc(text: string): PnpmDoc {
  const docs = parseAllDocuments(text);
  if (!Array.isArray(docs)) throw new Error("not a YAML stream");
  const parsed = docs.map((d) => {
    if (d.errors.length) throw d.errors[0];
    return (d.toJS() ?? {}) as PnpmDoc;
  });
  const project = parsed.filter((d) => !isEnvDoc(d));
  return project.at(-1) ?? {};
}

export function parsePnpmLock(text: string): NormalizedLockfile {
  const lock = emptyLockfile("pnpm");
  const doc = projectDoc(text);
  for (const dir of Object.keys(doc.importers ?? {})) addWorkspace(lock, dir);
  // v9 keeps edges in `snapshots`; v5/v6 keep them in `packages`.
  const entries = doc.snapshots ?? doc.packages ?? {};
  for (const [key, entry] of Object.entries(entries)) {
    const id = parsePnpmKey(key);
    if (!id) continue;
    addVersion(lock, id.name, id.version);
    for (const dep of Object.keys({ ...entry?.dependencies, ...entry?.optionalDependencies })) addEdge(lock, id.name, dep);
  }
  // `packages` holds the resolutions in every version. In v9 it may also list versions that have no snapshot (rare).
  for (const [key, entry] of Object.entries(doc.packages ?? {})) {
    const id = parsePnpmKey(key);
    if (!id) continue;
    if (doc.snapshots) addVersion(lock, id.name, id.version);
    addOrigin(lock, id.name, id.version, entry?.resolution?.tarball, entry?.resolution?.integrity);
  }
  return lock;
}
