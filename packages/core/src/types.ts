export type Severity = "critical" | "high" | "medium" | "low" | "info" | "unknown";
export type Confidence = "high" | "medium" | "low";
export type BumpKind = "major" | "minor" | "patch" | "prerelease" | "added" | "removed" | "replaced";
export type PackageManager = "npm" | "pnpm" | "yarn" | "yarn-berry";

export interface PackageChange {
  name: string;
  from?: string;
  to?: string;
  bump: BumpKind;
  direct: boolean;
  dependencyType?: "prod" | "dev" | "peer" | "optional";
  introducedBy: string[][];
  advisoriesFixed: string[];
  isComponentLibrary: boolean;
  isCritical: boolean;
}

export interface ChangeSet {
  base: string;
  head: string;
  packageManager: PackageManager;
  changes: PackageChange[];
}

export interface ApiChange {
  package: string;
  entry: string;
  symbol: string;
  kind:
    | "removed"
    | "added"
    | "signature-changed"
    | "overload-removed"
    | "type-narrowed"
    | "made-required"
    | "default-export-changed"
    | "deprecated";
  detail: string;
  props?: { removed: string[]; madeRequired: string[]; typeChanged: string[] };
  /** Template selector of the component/directive (Angular): `ui-button`, `[uiTooltip]`, `|uiDate` for pipes. */
  selector?: string;
  /** `props` describe the keys of an options object passed to a function / hook / constructor (dotted paths), not JSX props. */
  options?: boolean;
}

export interface ManifestChange {
  field: "peerDependencies" | "engines" | "exports" | "sideEffects" | "type" | "main" | "module";
  before: unknown;
  after: unknown;
}
export interface TokenChange {
  token: string;
  kind: "removed" | "value-changed" | "added";
  before?: string;
  after?: string;
}

export interface PackageIntel {
  change: PackageChange;
  api: ApiChange[];
  manifest: ManifestChange[];
  tokens: TokenChange[];
  changelog?: { source: "tarball" | "github-release"; excerpt: string; breakingLines: string[] };
  typesAvailable: boolean;
  /** Set when the API was diffed from DefinitelyTyped because the package ships no types. */
  typesFrom?: { name: string; from?: string; to: string };
  /** Bytes of loadable JavaScript (one module format; no maps, typings or docs) and whether the package is tree-shakable; used for static performance hints. */
  code?: { from?: number; to: number; format: "esm" | "cjs" | "umd"; treeShakable: boolean };
}

export interface UsageSite {
  package: string;
  symbol: string;
  /** Module specifier used at the site, e.g. "@acme/ui/button". */
  entry?: string;
  file: string;
  line: number;
  column: number;
  kind: "import" | "jsx" | "hook-call" | "call" | "css-import" | "token-ref" | "template-element" | "dynamic-import" | "new";
  propsUsed?: string[];
}

export interface RouteRef {
  path: string;
  file: string;
  source: "config" | "annotation" | "filesystem" | "mf-exposed";
}

/** A route reached from a usage, with the shortest file chain usage → route file. */
export interface ImpactChain {
  usage: UsageSite;
  chain: string[];
  route?: RouteRef;
  global: boolean;
}

/** `lockfile` and `usage` were added beyond the original spec: bump-level and import-level evidence. */
export interface Evidence {
  type: "lockfile" | "usage" | "api-diff" | "props-diff" | "manifest" | "token" | "changelog" | "mf-compat" | "perf" | "agent" | "advisory";
  ref: string;
  text: string;
}

export interface AgentAnnotation {
  agent: string;
  model?: string;
  risk: Severity;
  rationale: string;
  behaviouralConcerns: string[];
  manualChecks: { route?: string; steps: string[] }[];
  citations: string[];
}

export interface Finding {
  id: string;
  /** The package; for a grouped finding, its lead package (most affected files). */
  package: string;
  /** Set on a grouped finding: every package it covers (sorted), the lead included. */
  packages?: string[];
  rule: string;
  severity: Severity;
  confidence: Confidence;
  title: string;
  affectedRoutes: RouteRef[];
  affectedComponents: string[];
  global: boolean;
  evidence: Evidence[];
  storybookLinks?: string[];
  agent?: AgentAnnotation;
}

export interface RoutePerfDelta {
  gzipBeforeKb: number;
  gzipAfterKb: number;
  deltaKb: number;
  deltaPct: number;
  overBudget: boolean;
}
export interface RouteImpactSummary {
  route: RouteRef;
  maxSeverity: Severity;
  findings: string[];
  perf?: RoutePerfDelta;
}

export interface LighthouseRow {
  route: string;
  /** URL path that was opened. */
  url: string;
  /** Runs that produced metrics on both sides (the medians use these). */
  runs: number;
  lcpMs: { before: number; after: number };
  tbtMs: { before: number; after: number };
  cls: { before: number; after: number };
  /** Metrics (lcp, tbt, cls) whose median grew past the budget. */
  overBudget: string[];
}

export interface Report {
  schemaVersion: 1;
  tool: { name: string; version: string };
  changeSet: ChangeSet;
  findings: Finding[];
  routes: RouteImpactSummary[];
  perf?: {
    totalDeltaKb: number;
    totalDeltaPct: number;
    duplicates: { name: string; versions: string[] }[];
    budgetsExceeded: string[];
    totalBeforeKb: number;
    totalAfterKb: number;
    /** What the sizes are: gzip, or raw bytes when the built files were not available to compress. */
    basis: "gzip" | "raw";
    /** Duplicated packages that were not duplicated at base. */
    newDuplicates: string[];
    /** Packages whose bundled size changed most (when the stats list modules). */
    movers: { package: string; deltaKb: number }[];
  };
  /** Lab metrics for the top affected routes (opt-in: perf.lighthouse). */
  lighthouse?: LighthouseRow[];
  mf?: { peer: string; package: string; problem: string; severity: Severity }[];
  coverage: {
    packagesAnalyzed: number;
    packagesWithoutTypes: string[];
    unresolvedImports: number;
    routesDiscovered: number;
    notes: string[];
  };
  complete: boolean;
}
