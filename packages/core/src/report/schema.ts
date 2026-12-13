import { z } from "zod";
import type { Report } from "../types";

const Severity = z.enum(["critical", "high", "medium", "low", "info", "unknown"]);
const Confidence = z.enum(["high", "medium", "low"]);
const RouteRef = z.object({ path: z.string(), file: z.string(), source: z.enum(["config", "annotation", "filesystem", "mf-exposed"]) });
const Evidence = z.object({
  type: z.enum(["lockfile", "usage", "api-diff", "props-diff", "manifest", "token", "changelog", "mf-compat", "perf", "agent", "advisory"]),
  ref: z.string(),
  text: z.string(),
});
const PackageChange = z.object({
  name: z.string(),
  from: z.string().optional(),
  to: z.string().optional(),
  bump: z.enum(["major", "minor", "patch", "prerelease", "added", "removed", "replaced"]),
  direct: z.boolean(),
  dependencyType: z.enum(["prod", "dev", "peer", "optional"]).optional(),
  introducedBy: z.array(z.array(z.string())),
  advisoriesFixed: z.array(z.string()),
  isComponentLibrary: z.boolean(),
  isCritical: z.boolean(),
});
const AgentAnnotation = z.object({
  agent: z.string(),
  model: z.string().optional(),
  risk: Severity,
  rationale: z.string(),
  behaviouralConcerns: z.array(z.string()),
  manualChecks: z.array(z.object({ route: z.string().optional(), steps: z.array(z.string()) })),
  citations: z.array(z.string()),
});
const Finding = z.object({
  id: z.string(),
  package: z.string(),
  packages: z.array(z.string()).optional(),
  rule: z.string(),
  severity: Severity,
  confidence: Confidence,
  title: z.string(),
  affectedRoutes: z.array(RouteRef),
  affectedComponents: z.array(z.string()),
  global: z.boolean(),
  evidence: z.array(Evidence),
  storybookLinks: z.array(z.string()).optional(),
  agent: AgentAnnotation.optional(),
});
const RoutePerfDelta = z.object({ gzipBeforeKb: z.number(), gzipAfterKb: z.number(), deltaKb: z.number(), deltaPct: z.number(), overBudget: z.boolean() });

/** The JSON report is a public contract; `satisfies` keeps this in lockstep with `types.ts`. */
export const ReportSchema = z.object({
  schemaVersion: z.literal(1),
  tool: z.object({ name: z.string(), version: z.string() }),
  changeSet: z.object({
    base: z.string(),
    head: z.string(),
    packageManager: z.enum(["npm", "pnpm", "yarn", "yarn-berry"]),
    changes: z.array(PackageChange),
  }),
  findings: z.array(Finding),
  routes: z.array(z.object({ route: RouteRef, maxSeverity: Severity, findings: z.array(z.string()), perf: RoutePerfDelta.optional() })),
  lighthouse: z
    .array(z.object({
      route: z.string(), url: z.string(), runs: z.number(),
      lcpMs: z.object({ before: z.number(), after: z.number() }), tbtMs: z.object({ before: z.number(), after: z.number() }), cls: z.object({ before: z.number(), after: z.number() }),
      overBudget: z.array(z.string()),
    }))
    .optional(),
  perf: z
    .object({
      totalDeltaKb: z.number(),
      totalDeltaPct: z.number(),
      duplicates: z.array(z.object({ name: z.string(), versions: z.array(z.string()) })),
      budgetsExceeded: z.array(z.string()),
      totalBeforeKb: z.number(),
      totalAfterKb: z.number(),
      basis: z.enum(["gzip", "raw"]),
      newDuplicates: z.array(z.string()),
      movers: z.array(z.object({ package: z.string(), deltaKb: z.number() })),
    })
    .optional(),
  mf: z.array(z.object({ peer: z.string(), package: z.string(), problem: z.string(), severity: Severity })).optional(),
  coverage: z.object({
    packagesAnalyzed: z.number(),
    packagesWithoutTypes: z.array(z.string()),
    unresolvedImports: z.number(),
    routesDiscovered: z.number(),
    notes: z.array(z.string()),
  }),
  complete: z.boolean(),
}) satisfies z.ZodType<Report>;
