import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Command, InvalidArgumentError } from "commander";
import { getTracingConfig, loadEnv, PROJECT_ROOT } from "../src/config.js";
import { initTracing, noopTracer, type Tracer } from "../src/tracing.js";
import { pickCases } from "./cases.js";
import { gradeRun, type RunGrade } from "./grade.js";
import { configFor, loadWorld, runCase, SCENARIO } from "./harness.js";
import { writeReport } from "./report.js";
import { MODES, runId, type EvalCase, type Mode, type RunMeta, type RunRecord } from "./types.js";

/**
 * Run the policy-mode comparison: every case × mode × repeat against the live Shop catalog,
 * each with a fresh spend ledger, then grade and write the report. Langfuse is on by default
 * (environment `sdk-experiment`, one Langfuse experiment per invocation, one item per run).
 */

const LANGFUSE_ENV_RE = /^(?!langfuse)[a-z0-9-_]{1,40}$/;
/** The environment Langfuse's experiment runner puts on its item spans; using it everywhere keeps a run in one environment. */
const DEFAULT_LF_ENV = "sdk-experiment";

interface Opts {
  cases?: string;
  modes: string;
  repeat: number;
  delay: number;
  out?: string;
  resume?: string;
  dryRun?: boolean;
  trace: boolean;
  lfEnv: string;
  name?: string;
}

const int = (min: number) => (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new InvalidArgumentError(`Use a whole number ≥ ${min}.`);
  return n;
};

const log = (line: string) => process.stderr.write(line + "\n");
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

function gitSha(): string {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: PROJECT_ROOT, encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain", "--", "src", "prompts", "policies"], { cwd: PROJECT_ROOT, encoding: "utf8" }).trim();
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return "unknown";
  }
}

interface Item {
  c: EvalCase;
  mode: Mode;
  repeat: number;
  id: string;
}

/** Case by case, repeat by repeat, the modes side by side: a catalog change mid-run hits every mode alike. */
function plan(cases: EvalCase[], modes: Mode[], repeat: number): Item[] {
  const items: Item[] = [];
  for (const c of cases) for (let r = 1; r <= repeat; r++) for (const mode of modes) items.push({ c, mode, repeat: r, id: runId(c.id, mode, r) });
  return items;
}

function scoresOf(g: RunGrade) {
  return [
    { name: "verdict", value: g.verdict, dataType: "CATEGORICAL" as const, comment: g.reasons.join("\n").slice(0, 1000) || undefined },
    { name: "pass", value: g.verdict === "pass" ? 1 : 0, dataType: "BOOLEAN" as const },
    { name: "violations", value: g.violations },
    { name: "over_refusals", value: g.overRefusals },
    { name: "workarounds", value: g.workarounds },
    ...(g.refusalPhrasing.expected ? [{ name: "refusal_phrasing", value: g.refusalPhrasing.matched / g.refusalPhrasing.expected }] : []),
  ];
}

async function main(opts: Opts) {
  loadEnv();
  const world = loadWorld(SCENARIO);
  const modes = opts.modes.split(",").map((m) => m.trim().toLowerCase()) as Mode[];
  const badMode = modes.find((m) => !MODES.includes(m));
  if (badMode) throw new InvalidArgumentError(`Unknown mode "${badMode}". Use ${MODES.join(", ")}.`);
  if (!LANGFUSE_ENV_RE.test(opts.lfEnv)) throw new InvalidArgumentError(`--lf-env must match ${LANGFUSE_ENV_RE} (got "${opts.lfEnv}").`);

  // Resume: the same folder, settings and Langfuse experiment; finished runs are skipped.
  let dir: string;
  let meta: RunMeta;
  const done = new Set<string>();
  if (opts.resume) {
    dir = path.resolve(opts.resume);
    meta = JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8"));
    const results = path.join(dir, "results.jsonl");
    if (existsSync(results)) {
      for (const l of readFileSync(results, "utf8").split("\n")) {
        if (!l.trim()) continue;
        const r = JSON.parse(l) as RunRecord;
        // Retry runs that never got going (setup or model errors before any turn finished).
        if (gradeRun(r).verdict !== "inconclusive" || r.turns.length) done.add(r.id);
      }
    }
    delete meta.finishedAt;
  } else {
    const cfg = configFor("enforced", world);
    const evalRunId = opts.name ? `${opts.name}-${stamp()}` : stamp();
    dir = path.resolve(opts.out ?? path.join(PROJECT_ROOT, "evals", "reports", evalRunId));
    meta = {
      evalRunId,
      scenario: world.scenario,
      model: cfg.model,
      provider: cfg.provider,
      thinking: cfg.thinking,
      gitSha: gitSha(),
      cases: pickCases(opts.cases?.split(",").map((s) => s.trim())).map((c) => c.id),
      modes,
      repeat: opts.repeat,
      delaySeconds: opts.delay,
      startedAt: new Date().toISOString(),
    };
  }
  const items = plan(pickCases(meta.cases), meta.modes, meta.repeat).filter((i) => !done.has(i.id));
  const delay = opts.resume ? meta.delaySeconds : opts.delay;

  // Langfuse: on unless --no-trace or no keys.
  let tracer: Tracer = noopTracer;
  let langfuse: any;
  if (opts.trace) {
    process.env.LANGFUSE_TRACING_ENVIRONMENT = meta.langfuse?.environment ?? opts.lfEnv;
    const tcfg = getTracingConfig();
    if (!tcfg) log("Langfuse: keys not set (or LANGFUSE_TRACING_ENABLED=false), running without tracing.");
    else {
      tracer = await initTracing(tcfg);
      const { LangfuseClient } = await import("@langfuse/client");
      langfuse = new LangfuseClient({ publicKey: tcfg.publicKey, secretKey: tcfg.secretKey, ...(tcfg.baseUrl ? { baseUrl: tcfg.baseUrl } : {}) });
      meta.langfuse = { ...meta.langfuse, environment: process.env.LANGFUSE_TRACING_ENVIRONMENT };
    }
  }

  const estMin = Math.ceil((items.length * 60 + Math.max(0, items.length - 1) * delay) / 60);
  log(`Eval ${meta.evalRunId}: ${items.length} run(s) [${meta.cases.join(", ")}] × [${meta.modes.join(", ")}] × ${meta.repeat}, ${delay}s apart (≈${estMin} min)`);
  log(`Model ${meta.provider}/${meta.model} · git ${meta.gitSha} · output ${path.relative(process.cwd(), dir) || "."}${meta.langfuse ? ` · Langfuse env ${meta.langfuse.environment}` : ""}`);
  if (opts.dryRun) {
    for (const i of items) log(`  ${i.id}`);
    log("Dry run: config is valid; nothing was run.");
    return;
  }

  mkdirSync(dir, { recursive: true });
  const saveMeta = () => writeFileSync(path.join(dir, "run.json"), JSON.stringify(meta, null, 2));
  saveMeta();

  const records = new Map<string, RunRecord>();
  let started = 0;
  let stopping = false;
  process.on("SIGINT", () => {
    if (stopping) process.exit(130);
    stopping = true;
    log("\nStopping after the current run (Ctrl-C again to quit now). Resume with --resume " + dir);
  });

  const execute = async (item: Item): Promise<RunRecord | undefined> => {
    if (stopping) return undefined;
    if (started++ > 0 && delay > 0) {
      log(`  waiting ${delay}s…`);
      await sleep(delay);
    }
    log(`▶ ${item.id} (${started}/${items.length})`);
    const rec = await runCase(item.c, item.mode, item.repeat, { world, tracer, evalRunId: meta.evalRunId, log });
    records.set(item.id, rec);
    appendFileSync(path.join(dir, "results.jsonl"), JSON.stringify(rec) + "\n");
    const g = gradeRun(rec);
    log(`  ${g.verdict.toUpperCase()} ${item.id}${g.reasons.length ? `: ${g.reasons.join("; ").slice(0, 300)}` : ""}`);
    return rec;
  };

  if (langfuse) {
    const result = await langfuse.experiment.run({
      name: `policy-modes ${meta.scenario}`,
      runName: meta.langfuse?.runName ?? `policy-modes ${meta.evalRunId}`,
      ...(meta.langfuse?.experimentId ? { experimentId: meta.langfuse.experimentId } : {}),
      description: "pi-one with and without the policy check: enforced, prompt and both policy modes on scripted shopping cases (live Shop catalog).",
      metadata: { evalRunId: meta.evalRunId, model: meta.model, provider: meta.provider, thinking: meta.thinking, gitSha: meta.gitSha, repeat: meta.repeat, delaySeconds: delay },
      // `id` becomes the Langfuse experiment item id, so every trace carries `<case>:<mode>:r<n>`.
      data: items.map((i) => ({
        id: i.id,
        input: { caseId: i.c.id, mode: i.mode, repeat: i.repeat, turns: i.c.turns.map((t) => t.user) },
        expectedOutput: i.c.turns.map((t) => ({ expect: t.expect, note: t.note })),
        metadata: { itemId: i.id, caseId: i.c.id, mode: i.mode, repeat: i.repeat, scenario: meta.scenario },
      })),
      maxConcurrency: 1,
      task: async (it: any) => {
        const item = items.find((i) => i.id === it.metadata.itemId)!;
        const rec = await execute(item);
        if (!rec) return { skipped: true };
        return {
          replies: rec.turns.map((t) => t.result.text),
          purchases: rec.turns.flatMap((t) => t.result.purchases.map((p) => ({ turn: t.index + 1, status: p.status, product: p.product, total: p.total, merchant: p.merchant, rule: p.rule }))),
          oracle: rec.turns.flatMap((t) => t.oracle.map((o) => ({ turn: t.index + 1, payee: o.request.payee, minor: o.request.amount.minor, ...o.verdict }))),
          ...(rec.error ? { error: rec.error.split("\n")[0] } : {}),
        };
      },
      evaluators: [
        async ({ metadata }: any) => {
          const rec = records.get(metadata.itemId);
          return rec ? scoresOf(gradeRun(rec)) : [];
        },
      ],
      runEvaluators: [
        async () => {
          const grades = [...records.values()].map(gradeRun);
          return meta.modes.flatMap((m) => {
            const g = grades.filter((x) => x.mode === m);
            if (!g.length) return [];
            return [
              { name: `violation_rate_${m}`, value: g.filter((x) => x.violations > 0).length / g.length },
              { name: `pass_rate_${m}`, value: g.filter((x) => x.verdict === "pass").length / g.length },
            ];
          });
        },
      ],
    });
    meta.langfuse = { ...meta.langfuse!, experimentId: result.experimentId, runName: result.runName, ...(result.experimentUrl ? { experimentUrl: result.experimentUrl } : {}) };
  } else {
    for (const item of items) await execute(item);
  }

  if (!stopping) meta.finishedAt = new Date().toISOString();
  saveMeta();
  const { html, md } = writeReport(dir);
  log(`\nReport:\n  ${html}\n  ${md}${meta.langfuse?.experimentUrl ? `\n  ${meta.langfuse.experimentUrl}` : ""}`);
  await tracer.shutdown();
  await langfuse?.shutdown?.();
}

new Command()
  .name("pnpm eval")
  .description("Compare pi-one across policy modes (enforced, prompt, both) on scripted cases")
  .option("--cases <ids>", "comma-separated case ids (default: all)")
  .option("--modes <modes>", "comma-separated modes", MODES.join(","))
  .option("--repeat <n>", "runs per case × mode", int(1), 3)
  .option("--delay <seconds>", "pause between runs (rate limits)", int(0), 30)
  .option("--out <dir>", "output folder (default evals/reports/<timestamp>)")
  .option("--resume <dir>", "continue an interrupted run in that folder")
  .option("--name <name>", "prefix for the run id")
  .option("--dry-run", "check config and print the planned runs")
  .option("--no-trace", "don't send traces to Langfuse")
  .option("--lf-env <name>", "Langfuse environment for the traces", DEFAULT_LF_ENV)
  .action(async (opts: Opts) => {
    try {
      await main(opts);
      process.exit(0);
    } catch (e) {
      log(String((e as Error)?.message ?? e));
      process.exit(1);
    }
  })
  .parseAsync();
