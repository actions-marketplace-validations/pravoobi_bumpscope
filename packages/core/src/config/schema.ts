import { z } from "zod";

const severity = z.enum(["critical", "high", "medium", "low", "info", "unknown"]);

export const RouteConfigSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("react-router-object"), files: z.array(z.string()) }),
  z.object({ kind: z.literal("react-router-jsx"), files: z.array(z.string()) }),
  z.object({ kind: z.literal("nextjs-app"), dir: z.string() }),
  z.object({ kind: z.literal("nextjs-pages"), dir: z.string() }),
  z.object({ kind: z.literal("angular-router"), files: z.array(z.string()) }),
  z.object({ kind: z.literal("vue-router"), files: z.array(z.string()) }),
  z.object({ kind: z.literal("nuxt-pages"), dir: z.string() }),
  z.object({ kind: z.literal("manual"), map: z.record(z.string(), z.string()) }),
]);

const AgentSpecSchema = z.object({
  command: z.string(),
  args: z.array(z.string()).default([]),
  env: z.array(z.string()).optional(),
});

export const ConfigSchema = z.object({
  framework: z.enum(["react", "angular", "vue", "auto"]).default("auto"),
  root: z.string().default("."),
  tsconfig: z.string().default("tsconfig.json"),
  entries: z.array(z.string()).default([]),
  /** Lockfile path relative to where bumpscope runs (e.g. "../../pnpm-lock.yaml"); found automatically when omitted. */
  lockfile: z.string().optional(),
  routes: z.array(RouteConfigSchema).default([]),
  componentLibraries: z
    .array(
      z.object({
        package: z.string(),
        storybook: z.object({ url: z.string(), index: z.string().optional() }).optional(),
        tokens: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  moduleFederation: z
    .object({
      role: z.enum(["host", "remote", "both"]),
      /** Remote name (used for exposed-module route paths); read from the bundler config when omitted. */
      name: z.string().optional(),
      /** Inline override for what cannot be read statically from the bundler config. */
      shared: z
        .record(z.string(), z.object({ singleton: z.boolean().optional(), strictVersion: z.boolean().optional(), requiredVersion: z.string().optional() }))
        .optional(),
      exposes: z.record(z.string(), z.string()).optional(),
      configFiles: z.array(z.string()).default([]),
      peers: z
        .array(z.object({ name: z.string(), versions: z.string().optional(), manifest: z.string().optional() }))
        .default([]),
    })
    .optional(),
  /** Playwright tags per route path, in addition to the `@route:<path>` convention. */
  tags: z.record(z.string(), z.array(z.string())).default({}),
  criticalPackages: z
    .array(z.string())
    .default(["react", "react-dom", "react-router", "react-router-dom", "@tanstack/react-query", "redux", "@reduxjs/toolkit"]),
  ignore: z.array(z.string()).default([]),
  severityOverrides: z.array(z.object({ package: z.string(), minimum: severity })).default([]),
  /**
   * Collapse package-level findings of libraries that move together into one finding per group, rule and severity.
   * Findings about a specific symbol, prop or peer are never collapsed.
   */
  grouping: z
    .object({
      /** Same npm scope and kind of bump (for a major, the same majors), e.g. `@angular/*` 17 → 18. */
      families: z.boolean().default(true),
      /** Named groups by package glob; checked first, and the only way to group unscoped packages. */
      groups: z.array(z.object({ name: z.string().min(1), packages: z.array(z.string()).min(1) })).default([]),
    })
    .prefault({}),
  perf: z
    .object({
      buildCommand: z.string().optional(),
      statsSource: z.enum(["webpack-stats", "vite-manifest", "esbuild-metafile", "auto"]).default("auto"),
      budgets: z
        .object({
          totalGzipDeltaKb: z.number().default(25),
          totalGzipDeltaPct: z.number().default(5),
          routeGzipDeltaKb: z.number().default(15),
          routeGzipDeltaPct: z.number().default(10),
          newDuplicatePackages: z.number().default(0),
        })
        .prefault({}),
      lighthouse: z
        .object({
          enabled: z.boolean().default(false),
          startCommand: z.string().optional(),
          baseUrl: z.string().optional(),
          topRoutes: z.number().default(5),
          /** Runs per route and side; the median is compared (lab metrics are noisy). */
          runs: z.number().int().min(1).default(3),
          /** Lighthouse CLI invocation (pinned; fetched on first use). */
          command: z.string().default("npx -y lighthouse@13"),
          chromeFlags: z.string().default("--headless=new"),
          /** Path to Chrome/Chromium when it is not found automatically (CHROME_PATH). */
          chromePath: z.string().optional(),
          readyTimeoutSec: z.number().default(60),
          /** Concrete URL path to open for a dynamic route, e.g. { "/users/:id": "/users/1" }. */
          paths: z.record(z.string(), z.string()).default({}),
          /** A route regresses when its median metric grows by more than these absolute amounts. */
          budgets: z.object({ lcpMs: z.number().default(500), tbtMs: z.number().default(200), cls: z.number().default(0.05) }).prefault({}),
        })
        .prefault({}),
      failOnBudget: z.boolean().default(false),
      allowScripts: z.boolean().default(false),
      /** Override the install step run in the base worktree ("" skips it). */
      installCommand: z.string().optional(),
      /** Stats/manifest/metafile path relative to the project root (auto-detected when omitted). */
      statsFile: z.string().optional(),
      /** Build output directory (where emitted files are read to compute gzip sizes). */
      outDir: z.string().optional(),
    })
    .prefault({}),
  llm: z
    .object({
      enabled: z.boolean().default(false),
      agent: z.string().default("claude"),
      agents: z
        .record(z.string(), AgentSpecSchema)
        .default({
          claude: { command: "npx", args: ["-y", "@agentclientprotocol/claude-agent-acp@0.115.0"] },
          codex: { command: "npx", args: ["-y", "@agentclientprotocol/codex-acp@2.13.0"] },
        }),
      maxPackages: z.number().default(15),
      timeoutSec: z.number().default(300),
      fallback: z.enum(["headless", "none"]).default("headless"),
    })
    .prefault({}),
  ci: z
    .object({
      provider: z.enum(["auto", "local", "github", "gitlab"]).default("auto"),
      comment: z.enum(["sticky", "off"]).default("sticky"),
      artifacts: z.boolean().default(true),
    })
    .prefault({}),
  network: z
    .object({
      changelogs: z.boolean().default(true),
      osv: z.boolean().default(false),
      storybook: z.boolean().default(true),
      /** Packages whose names must not reach public services (OSV, @types lookups), in addition to those detected from a private registry. Globs. */
      privatePackages: z.array(z.string()).default([]),
    })
    .prefault({}),
});

export type Config = z.output<typeof ConfigSchema>;
export type ConfigInput = z.input<typeof ConfigSchema>;
