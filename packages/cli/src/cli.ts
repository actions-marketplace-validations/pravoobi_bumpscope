#!/usr/bin/env node
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import {
  ALL_FORMATS, DEFAULT_FORMATS, ConfigError, analyze, createGitService, createLogger, createPacoteSource, loadConfig, locateLockfile, readRegistryConfig, renderMarkdown, renderTerminal, writeReports,
  type AnalyzeResult, type Format, type GitService, type Severity,
} from "@bumpscope/core";
import { createAnnotator } from "@bumpscope/agent-acp";
import { createProvider, touchesManifests, type ProviderChoice } from "@bumpscope/ci";
import pkg from "../package.json";
import { adapters } from "./adapters";
import { detectProject, renderConfig } from "./init";

interface Opts {
  base?: string; head?: string; config?: string; llm?: boolean; llmDryRun?: boolean; agent?: string; perf?: boolean; baseStats?: string; headStats?: string; provider?: string;
  format?: string; out: string; failOn?: string; offline?: boolean; maxPackages: string; verbose?: boolean; jsonLogs?: boolean;
}

const SEVS = ["critical", "high", "medium", "low", "none"];
const PROVIDERS = ["auto", "local", "github", "gitlab"];

function addAnalyzeOptions(cmd: Command): Command {
  return cmd
    .option("--base <ref>", "base ref (default: merge-base with main/master)")
    .option("--head <ref>", "head ref (default: working tree incl. uncommitted)")
    .option("--config <path>", "config file")
    .option("--llm", "enable agent annotation over ACP (read-only; sends the evidence bundle and any files the agent reads to the agent)")
    .option("--no-llm", "disable agent annotation")
    .option("--llm-dry-run", "write the evidence bundles and prompts to <out>/llm/ and call no agent")
    .option("--agent <id>", "agent id from llm.agents (default: llm.agent, claude)")
    .option("--perf", "diff bundle sizes: builds base (in a worktree) and head with perf.buildCommand")
    .option("--base-stats <file>", "with --perf: use this stats file for base instead of building it")
    .option("--head-stats <file>", "with --perf: use this stats file for head instead of building it")
    .option("--format <list>", `outputs: ${ALL_FORMATS.join(",")} (default: ${DEFAULT_FORMATS.join(",")}; ci adds playwright, and codequality on GitLab)`)
    .option("--out <dir>", "report directory", ".bumpscope")
    .option("--fail-on <sev>", `exit 1 at or above severity (${SEVS.join("|")})`)
    .option("--offline", "use cache only; no network")
    .option("--max-packages <n>", "safety cap on analyzed packages", "200")
    .option("--verbose", "debug logging")
    .option("--json-logs", "structured logs for CI");
}

function parseFormats(opts: Opts, fallback: Format[]): Format[] {
  if (opts.format === undefined) return fallback;
  const formats = opts.format.split(",").map((s) => s.trim()).filter(Boolean) as Format[];
  const bad = formats.filter((f) => !ALL_FORMATS.includes(f));
  if (bad.length) throw new ConfigError(`Unknown --format value(s): ${bad.join(", ")}`);
  return formats;
}

/**
 * `changedFiles` only lists files under the analysis root, so a workspace lockfile above it (e.g. the repo-root
 * pnpm-lock.yaml when running in apps/web) is compared directly: a lockfile-only update must not be skipped.
 */
async function lockfileAboveChanged(git: GitService, base: string, head: string, configured?: string): Promise<boolean> {
  const { location } = await locateLockfile(git, head, await git.listFiles(head), configured);
  if (!location || location.placement !== "above") return false;
  return location.text !== (await git.show(base, location.path));
}

/** Returns undefined when CI mode decided nothing needs analysis. */
async function run(opts: Opts, mode: "analyze" | "ci"): Promise<AnalyzeResult | undefined> {
  const cwd = process.cwd();
  const log = createLogger({ verbose: opts.verbose, json: opts.jsonLogs });
  const { config, file } = await loadConfig(cwd, opts.config);
  if (file) log.debug(`config: ${file}`);

  const failOn = (opts.failOn ?? (mode === "ci" ? "critical" : "none")) as Severity | "none";
  if (!SEVS.includes(failOn)) throw new ConfigError(`--fail-on must be one of ${SEVS.join(", ")}`);
  const maxPackages = Number.parseInt(opts.maxPackages, 10);
  if (!Number.isInteger(maxPackages) || maxPackages < 1) throw new ConfigError("--max-packages must be a positive integer");
  const providerChoice = (opts.provider ?? config.ci.provider) as ProviderChoice;
  if (!PROVIDERS.includes(providerChoice)) throw new ConfigError(`--provider must be one of ${PROVIDERS.join(", ")}`);

  const llmOn = !!(opts.llmDryRun || (opts.llm ?? config.llm.enabled));
  const agentId = opts.agent ?? config.llm.agent;
  if (llmOn && !config.llm.agents[agentId]) throw new ConfigError(`Unknown agent "${agentId}"; configure it under llm.agents (known: ${Object.keys(config.llm.agents).join(", ")}).`);
  if (opts.perf && config.perf.lighthouse.enabled && !config.perf.lighthouse.startCommand) {
    throw new ConfigError('perf.lighthouse.startCommand is required (the command that serves the built app, e.g. "pnpm preview").');
  }
  if ((opts.baseStats || opts.headStats) && !opts.perf) log.warn("--base-stats/--head-stats have no effect without --perf.");

  const git = createGitService(cwd);
  const provider = mode === "ci" ? createProvider(providerChoice) : undefined;
  const formats = parseFormats(opts, mode === "ci" ? [...DEFAULT_FORMATS, "playwright", ...(provider?.id === "gitlab" ? (["codequality"] as Format[]) : [])] : DEFAULT_FORMATS);

  let refs = { base: opts.base, head: opts.head };
  if (provider && !opts.base && !opts.head) refs = { ...refs, ...(await provider.resolveRefs(git)) };
  if (provider) log.info(`ci provider: ${provider.id}`);

  // CI fast path: nothing to analyze unless a manifest or lockfile changed.
  if (mode === "ci") {
    const base = await git.resolve(refs.base ?? (await git.defaultBase()));
    const head = refs.head ? await git.resolve(refs.head) : "WORKTREE";
    if (!touchesManifests(await git.changedFiles(base, head)) && !(await lockfileAboveChanged(git, base, head, config.lockfile))) {
      process.stdout.write("bumpscope: no package.json or lockfile changes; nothing to analyze.\n");
      return undefined;
    }
  }

  const registry = readRegistryConfig(cwd);
  if (registry.files.length) log.debug(`registry config: ${registry.files.join(", ")}`);
  const source = createPacoteSource({ cwd, offline: opts.offline, registry, privatePackages: config.network.privatePackages });
  const annotator = llmOn
    ? createAnnotator({ agent: agentId, spec: config.llm.agents[agentId]!, cwd, timeoutSec: config.llm.timeoutSec, fallback: config.llm.fallback, log, dryRun: !!opts.llmDryRun, outDir: path.resolve(cwd, opts.out) })
    : undefined;
  const result = await analyze({ cwd, config, git, log, tool: { name: pkg.name, version: pkg.version }, adapters, source, offline: opts.offline, annotator }, { ...refs, maxPackages, failOn, llm: llmOn, perf: opts.perf, baseStats: opts.baseStats, headStats: opts.headStats });

  if (formats.includes("terminal")) process.stdout.write(renderTerminal(result.report, { color: process.stdout.isTTY && !process.env.NO_COLOR }) + "\n");
  const written = await writeReports(result.report, formats, path.resolve(cwd, opts.out), config);
  if (written.length) log.info(`\nReports: ${written.map((p) => path.relative(cwd, p)).join(", ")}`);

  if (provider && config.ci.comment === "sticky") {
    try {
      const res = await provider.publish(renderMarkdown(result.report), result.report);
      log.info(`comment: ${res.status} (${res.detail})${res.url ? " " + res.url : ""}`);
    } catch (e) {
      // A failed comment must not hide the analysis result or change its exit code.
      log.warn(`could not publish comment: ${(e as Error).message}`);
    }
  }
  return result;
}

async function main(): Promise<number> {
  let exit = 0;
  const program = new Command().name("bumpscope").version(pkg.version).description(pkg.description);
  program.exitOverride();

  addAnalyzeOptions(program.command("analyze", { isDefault: true }).description("analyze upgrade impact (default)")).action(async (o: Opts) => {
    exit = (await run(o, "analyze"))?.exitCode ?? 0;
  });

  addAnalyzeOptions(program.command("ci").description("CI mode: auto-detect GitHub/GitLab refs, post a sticky comment, fail on critical").option("--provider <id>", "auto|local|github|gitlab")).action(async (o: Opts) => {
    exit = (await run(o, "ci"))?.exitCode ?? 0;
  });

  program.command("init").description("scaffold bumpscope.config.ts").action(async () => {
    const target = path.join(process.cwd(), "bumpscope.config.ts");
    if (existsSync(target)) throw new ConfigError("bumpscope.config.ts already exists; not overwriting.");
    const detected = detectProject(process.cwd());
    await writeFile(target, renderConfig(detected), "utf8");
    process.stdout.write(`Wrote bumpscope.config.ts (${JSON.stringify(detected)})\n`);
  });

  addAnalyzeOptions(program.command("explain <package>").description("print the full evidence chain for one package")).action(async (name: string, o: Opts) => {
    const result = await run({ ...o, format: "" }, "analyze");
    if (!result) return;
    const change = result.report.changeSet.changes.filter((c) => c.name === name);
    if (!change.length) { process.stdout.write(`No change detected for ${name}.\n`); return; }
    process.stdout.write(JSON.stringify({ changes: change, findings: result.report.findings.filter((f) => f.package === name) }, null, 2) + "\n");
  });

  program.command("cache").description("cache management").command("clean").description("clear tarball and analysis caches").action(async () => {
    for (const dir of [path.join(process.cwd(), ".bumpscope", "cache"), path.join(os.homedir(), ".cache", "bumpscope")]) {
      await rm(dir, { recursive: true, force: true });
      process.stdout.write(`removed ${dir}\n`);
    }
  });

  try {
    await program.parseAsync(process.argv);
  } catch (e) {
    const err = e as { code?: string; exitCode?: number; message: string };
    if (err.code === "commander.helpDisplayed" || err.code === "commander.version") return 0;
    if (err.code?.startsWith("commander.")) return 3;
    process.stderr.write(`error: ${err.message}\n`);
    return 3;
  }
  return exit;
}

main().then((code) => { process.exitCode = code; });
