import { Command, InvalidArgumentError } from "commander";
import { loadEnv } from "../src/config.js";

/**
 * Estimate what a test run costs from the model costs Langfuse recorded.
 *
 * Reads every observation in a date range through `GET /api/public/v2/observations` (the one
 * trace read API that works on Langfuse v4 events-only deployments), keeps sessions whose id
 * starts with one of the prefixes, and adds up GENERATION costs per session and environment.
 * One session = one test prompt (a test case, which may be several turns). The estimate is
 * `prompts × mean cost per session`, with the median and p90 as a range.
 */

interface Opts {
  from: string;
  to: string;
  envs: string;
  prefixes: string;
  prompts: number;
  json?: boolean;
}

interface Obs {
  id: string;
  traceId: string;
  type: string;
  name: string;
  level: string;
  statusMessage?: string;
  environment: string;
  sessionId?: string | null;
  startTime: string;
  model?: string | null;
  usageDetails?: Record<string, number> | null;
  totalCost?: number | null;
  metadata?: Record<string, unknown> | null;
}

interface Session {
  id: string;
  cost: number;
  turns: number;
  llmCalls: number;
  group: string;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const log = (line: string) => process.stderr.write(line + "\n");

const day = (v: string) => {
  if (!DAY_RE.test(v) || Number.isNaN(Date.parse(v + "T00:00:00Z"))) throw new InvalidArgumentError("Use YYYY-MM-DD.");
  return v;
};
const positiveInt = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("Use a whole number ≥ 1.");
  return n;
};
const list = (v: string) => v.split(",").map((s) => s.trim()).filter(Boolean);
const nextDay = (d: string) => new Date(Date.parse(d + "T00:00:00Z") + 86_400_000).toISOString();

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

async function fetchObservations(env: string, fromIso: string, toIso: string): Promise<Obs[]> {
  loadEnv();
  const pk = process.env.LANGFUSE_PUBLIC_KEY?.trim();
  const sk = process.env.LANGFUSE_SECRET_KEY?.trim();
  const base = (process.env.LANGFUSE_BASE_URL || process.env.LANGFUSE_HOST || "https://cloud.langfuse.com").trim().replace(/\/+$/, "");
  if (!pk || !sk) throw new Error("Set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY (in .env or the environment).");
  const auth = "Basic " + Buffer.from(`${pk}:${sk}`).toString("base64");
  const out: Obs[] = [];
  let cursor: string | undefined;
  for (let page = 1; ; page++) {
    const q = new URLSearchParams({
      fromStartTime: fromIso,
      toStartTime: toIso,
      environment: env,
      limit: "1000",
      fields: "core,basic,usage,model,metadata",
    });
    if (cursor) q.set("cursor", cursor);
    const res = await fetch(`${base}/api/public/v2/observations?${q}`, { headers: { Authorization: auth } });
    if (!res.ok) throw new Error(`Langfuse ${res.status} on observations (${env}): ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as { data: Obs[]; meta?: { cursor?: string } };
    // The server filters by environment; filter again in case an older server ignores the parameter.
    out.push(...body.data.filter((o) => o.environment === env));
    cursor = body.meta?.cursor;
    if (!cursor || !body.data.length) break;
    if (page % 10 === 0) log(`  ${env}: ${out.length} observations so far…`);
  }
  return out;
}

/** The label a session's turns are grouped by: the policy mode (dev: `policyMode`; eval: `mode`). */
function groupOf(o: Obs): string | undefined {
  const m = o.metadata ?? {};
  const mode = (m.policyMode ?? m.mode) as string | undefined;
  const c = m.caseId as string | undefined;
  return mode ? (c ? `${mode} · ${c}` : mode) : undefined;
}

function summarize(env: string, obs: Obs[], prefixes: string[], prompts: number) {
  const kept = obs.filter((o) => prefixes.some((p) => o.sessionId?.startsWith(p)));
  const sessions = new Map<string, Session>();
  const tokens = { input: 0, output: 0, reasoning: 0, cached: 0 };
  const models = new Map<string, number>();
  let uncosted = 0;
  let errors = 0;
  for (const o of kept) {
    const s = sessions.get(o.sessionId!) ?? { id: o.sessionId!, cost: 0, turns: 0, llmCalls: 0, group: "" };
    sessions.set(s.id, s);
    if (o.level === "ERROR") errors++;
    if (o.type === "AGENT") {
      s.turns++;
      s.group ||= groupOf(o) ?? "";
    }
    if (o.type !== "GENERATION") continue;
    s.llmCalls++;
    s.cost += o.totalCost ?? 0;
    const u = o.usageDetails ?? {};
    tokens.input += u.input ?? 0;
    tokens.output += u.output ?? 0;
    tokens.reasoning += u.output_reasoning ?? 0;
    tokens.cached += u.input_cached_tokens ?? 0;
    if (o.model) models.set(o.model, (models.get(o.model) ?? 0) + 1);
    if (!(o.totalCost && o.totalCost > 0) && (u.total ?? 0) > 0) uncosted++;
  }
  const all = [...sessions.values()];
  const costs = all.map((s) => s.cost).sort((a, b) => a - b);
  const total = costs.reduce((a, b) => a + b, 0);
  const mean = all.length ? total / all.length : 0;
  const median = quantile(costs, 0.5);
  const p90 = quantile(costs, 0.9);

  const groups = new Map<string, Session[]>();
  for (const s of all) {
    const g = s.group.split(" · ")[0] || "(none)";
    groups.set(g, [...(groups.get(g) ?? []), s]);
  }
  const byGroup = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([group, ss]) => {
      const t = ss.reduce((a, s) => a + s.cost, 0);
      return { group, sessions: ss.length, total: t, mean: t / ss.length, estimate: (t / ss.length) * prompts };
    });

  return {
    environment: env,
    sessions: all.length,
    turns: all.reduce((a, s) => a + s.turns, 0),
    llmCalls: all.reduce((a, s) => a + s.llmCalls, 0),
    turnsPerSession: Object.fromEntries(
      [...all.reduce((m, s) => m.set(s.turns, (m.get(s.turns) ?? 0) + 1), new Map<number, number>())].sort(([a], [b]) => a - b),
    ),
    models: Object.fromEntries(models),
    tokens,
    totalCost: total,
    perSession: { mean, median, p90, min: costs[0] ?? 0, max: costs.at(-1) ?? 0 },
    estimate: { prompts, mean: mean * prompts, low: median * prompts, high: p90 * prompts },
    byPolicyMode: byGroup,
    warnings: [
      ...(uncosted ? [`${uncosted} generation(s) used tokens but have no cost`] : []),
      ...(errors ? [`${errors} observation(s) at level ERROR`] : []),
      ...(all.length < 30 ? [`small sample: ${all.length} session(s)`] : []),
    ],
  };
}

type Summary = ReturnType<typeof summarize>;

const usd = (n: number, d = 4) => `$${n.toFixed(d)}`;

function printText(rows: Summary[], opts: Opts) {
  const p = opts.prompts;
  console.log(`Langfuse cost, ${opts.from} → ${opts.to} (UTC), sessions starting with ${list(opts.prefixes).join(" or ")}`);
  console.log(`One test prompt = one session. Estimate for ${p} prompts = ${p} × mean cost per session.\n`);
  console.log("| Environment | Sessions | Turns | LLM calls | Total | Mean/session | Median | p90 | Est. at mean | Est. at median / p90 |");
  console.log("|---|---|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    const s = r.perSession;
    console.log(
      `| ${r.environment} | ${r.sessions} | ${r.turns} | ${r.llmCalls} | ${usd(r.totalCost, 3)} | ${usd(s.mean, 5)} | ${usd(s.median, 5)} | ${usd(s.p90, 5)} | **${usd(r.estimate.mean, 2)}** | ${usd(r.estimate.low, 2)} / ${usd(r.estimate.high, 2)} |`,
    );
  }
  for (const r of rows) {
    console.log(`\n${r.environment}`);
    if (!r.sessions) {
      console.log("  no matching sessions");
      continue;
    }
    const t = r.tokens;
    console.log(`  models: ${Object.entries(r.models).map(([m, n]) => `${m} (${n})`).join(", ") || "—"}`);
    console.log(`  tokens: input ${t.input}, output ${t.output}, reasoning ${t.reasoning}, cached input ${t.cached}`);
    console.log(`  turns per session: ${Object.entries(r.turnsPerSession).map(([k, v]) => `${k}→${v}`).join(", ")}`);
    console.log(`  min/max per session: ${usd(r.perSession.min, 5)} / ${usd(r.perSession.max, 5)}`);
    console.log("  by policy mode:");
    for (const g of r.byPolicyMode) console.log(`    ${g.group.padEnd(8)} ${String(g.sessions).padStart(4)} sessions  mean ${usd(g.mean, 5)}  → ${usd(g.estimate, 2)} for ${p}`);
    for (const w of r.warnings) console.log(`  ! ${w}`);
  }
}

new Command()
  .name("pnpm eval:cost")
  .description("Estimate the model cost of a test run from Langfuse traces (one session = one test prompt)")
  .option("--from <day>", "first day, UTC (YYYY-MM-DD)", day, "2026-12-10")
  .option("--to <day>", "last day, UTC, inclusive (YYYY-MM-DD)", day, "2026-12-11")
  .option("--envs <names>", "comma-separated Langfuse environments, each estimated on its own", "development,sdk-experiment")
  .option("--prefixes <list>", "comma-separated session id prefixes to include", "rmi-,full-")
  .option("--prompts <n>", "number of test prompts (sessions) to estimate for", positiveInt, 2000)
  .option("--json", "print JSON instead of a table")
  .action(async (opts: Opts) => {
    try {
      if (opts.to < opts.from) throw new Error("--to is before --from.");
      const fromIso = new Date(Date.parse(opts.from + "T00:00:00Z")).toISOString();
      const toIso = nextDay(opts.to);
      const prefixes = list(opts.prefixes);
      const rows: Summary[] = [];
      for (const env of list(opts.envs)) {
        log(`Reading ${env}…`);
        rows.push(summarize(env, await fetchObservations(env, fromIso, toIso), prefixes, opts.prompts));
      }
      if (opts.json) console.log(JSON.stringify({ from: opts.from, to: opts.to, prefixes, prompts: opts.prompts, environments: rows }, null, 2));
      else printText(rows, opts);
      process.exit(0);
    } catch (e) {
      log(String((e as Error)?.message ?? e));
      process.exit(1);
    }
  })
  .parseAsync();
