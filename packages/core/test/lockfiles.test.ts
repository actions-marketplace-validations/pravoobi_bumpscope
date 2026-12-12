import { describe, expect, it } from "vitest";
import { parseLockfile, parsePnpmKey } from "../src/lockfiles";

const v = (l: ReturnType<typeof parseLockfile>, n: string) => [...(l.versions.get(n) ?? [])].sort();

describe("npm", () => {
  it("parses v3, skips root/workspace/link entries, handles nested copies", () => {
    const l = parseLockfile("package-lock.json", JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "app", dependencies: { a: "^1" } },
        "packages/lib": { name: "lib", version: "1.0.0" },
        "node_modules/lib": { resolved: "packages/lib", link: true },
        "node_modules/a": { version: "1.2.0", dependencies: { b: "^2" } },
        "node_modules/b": { version: "2.0.0" },
        "node_modules/a/node_modules/b": { version: "1.0.0" },
        "node_modules/@s/c": { version: "3.0.0" },
      },
    }));
    expect(v(l, "b")).toEqual(["1.0.0", "2.0.0"]);
    expect(v(l, "@s/c")).toEqual(["3.0.0"]);
    expect(l.versions.has("lib")).toBe(false);
    expect([...l.edges.get("a")!]).toEqual(["b"]);
  });
  it("parses v1 nested dependencies", () => {
    const l = parseLockfile("package-lock.json", JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: "1.0.0", requires: { b: "^1" }, dependencies: { b: { version: "1.1.0" } } } } }));
    expect(v(l, "b")).toEqual(["1.1.0"]);
    expect(l.edges.get("a")?.has("b")).toBe(true);
  });
});

describe("pnpm", () => {
  it("parses keys across lockfile versions", () => {
    expect(parsePnpmKey("react@18.3.1")).toEqual({ name: "react", version: "18.3.1" });
    expect(parsePnpmKey("/@scope/x@1.0.0(react@18.3.1)")).toEqual({ name: "@scope/x", version: "1.0.0" });
    expect(parsePnpmKey("/@scope/x/1.0.0_react@18.3.1")).toEqual({ name: "@scope/x", version: "1.0.0" });
    expect(parsePnpmKey("/lodash/4.17.21")).toEqual({ name: "lodash", version: "4.17.21" });
  });
  it("parses v9 snapshots with edges", () => {
    const l = parseLockfile("pnpm-lock.yaml", `lockfileVersion: '9.0'
packages:
  a@1.0.0: {resolution: {integrity: x}}
  b@2.0.0: {resolution: {integrity: y}}
snapshots:
  a@1.0.0(b@2.0.0):
    dependencies:
      b: 2.0.0
  b@2.0.0: {}
`);
    expect(v(l, "a")).toEqual(["1.0.0"]);
    expect([...l.edges.get("a")!]).toEqual(["b"]);
  });
  it("parses v6 packages", () => {
    const l = parseLockfile("pnpm-lock.yaml", `lockfileVersion: '6.0'
packages:
  /a@1.0.0:
    dependencies:
      b: 2.0.0
  /b@2.0.0: {}
`);
    expect(v(l, "b")).toEqual(["2.0.0"]);
  });
  it("skips the pnpm 12 environment document that precedes the project lockfile", () => {
    const l = parseLockfile("pnpm-lock.yaml", `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}
    packageManagerDependencies:
      pnpm:
        specifier: 12.29.0
        version: 12.29.0

packages:

  pnpm@12.29.0:
    resolution: {integrity: sha512-p=}

snapshots:

  pnpm@12.29.0: {}

---
lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      a:
        specifier: ^1.0.0
        version: 1.0.0

packages:

  a@1.0.0:
    resolution: {integrity: sha512-a=}

snapshots:

  a@1.0.0: {}
`);
    expect(v(l, "a")).toEqual(["1.0.0"]);
    expect(l.versions.has("pnpm")).toBe(false);
    expect(l.origins.get("a@1.0.0")).toEqual({ integrity: "sha512-a=" });
  });
  it("still fails loudly on invalid YAML", () => {
    expect(() => parseLockfile("pnpm-lock.yaml", "packages: [unclosed")).toThrow();
  });
});

describe("yarn", () => {
  it("parses classic", () => {
    const l = parseLockfile("yarn.lock", `# yarn lockfile v1

"@s/a@^1.0.0", "@s/a@^1.1.0":
  version "1.2.0"
  resolved "https://x"
  dependencies:
    b "^2.0.0"
    "@s/c" "^1"

b@^2.0.0:
  version "2.0.1"
`);
    expect(v(l, "@s/a")).toEqual(["1.2.0"]);
    expect(v(l, "b")).toEqual(["2.0.1"]);
    expect([...l.edges.get("@s/a")!].sort()).toEqual(["@s/c", "b"]);
  });
  it("parses berry and skips workspaces", () => {
    const l = parseLockfile("yarn.lock", `__metadata:
  version: 8
"a@npm:^1.0.0":
  version: 1.0.0
  resolution: "a@npm:1.0.0"
  dependencies:
    b: ^2.0.0
"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
`);
    expect(l.packageManager).toBe("yarn-berry");
    expect(v(l, "a")).toEqual(["1.0.0"]);
    expect(l.versions.has("app")).toBe(false);
  });
});
