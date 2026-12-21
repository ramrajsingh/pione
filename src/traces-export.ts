import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Download traces from Langfuse for a time window and write them as a CSV: one row per trace, with the
 * prompt, the reply, the tool calls and the purchase outcome. Uses Langfuse's public REST API
 * (Basic auth with the project's public and secret key), so it works against Cloud and self-hosted.
 */

export interface LangfuseApi {
  baseUrl: string;
  publicKey: string;
  secretKey: string;
}

export interface ExportOptions {
  from: Date;
  to: Date;
  /** Trace name, e.g. "http-chat" (BotGauge) or "cli-ask". */
  name?: string;
  tags?: string[];
  environment?: string;
  /** Stop after this many traces. */
  maxTraces?: number;
  fetch?: typeof globalThis.fetch;
  /** Wait between retries, ms (tests pass 0). */
  retryDelayMs?: number;
}

export class ExportError extends Error {}

// ---------------------------------------------------------------------------
// Time input

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * A time as the user types it: `now`, `2h` / `30m` / `1d` (that long ago), `2026-12-19`,
 * `2026-12-19 17:30`, `2026-12-19T17:30:00` (all local time) or a full ISO time with a zone
 * (`2026-12-19T12:00:00Z`, `+05:30`).
 */
export function parseTime(raw: string, now = new Date()): Date {
  const s = raw.trim();
  if (/^now$/i.test(s)) return new Date(now);
  const rel = /^-?(\d+)\s*([smhd])(?:\s*ago)?$/i.exec(s);
  if (rel) return new Date(now.getTime() - Number(rel[1]) * UNITS[rel[2]!.toLowerCase()]!);
  const local = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (local) {
    const [, y, mo, d, h = "0", mi = "0", sec = "0"] = local;
    const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec));
    // new Date rolls 31 Feb over to March; treat that as a typo rather than a different day
    if (date.getMonth() !== Number(mo) - 1 || date.getDate() !== Number(d)) throw new ExportError(`"${raw}" isn't a real date.`);
    return date;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const t = Date.parse(s);
    if (!Number.isNaN(t)) return new Date(t);
  }
  throw new ExportError(`Can't read "${raw}" as a time. Use now, 2h, 2026-12-19, "2026-12-19 17:30" or an ISO time like 2026-12-19T12:00:00Z.`);
}

// ---------------------------------------------------------------------------
// Langfuse API

async function get(api: LangfuseApi, p: string, params: URLSearchParams, o: Pick<ExportOptions, "fetch" | "retryDelayMs">): Promise<any> {
  const doFetch = o.fetch ?? globalThis.fetch;
  const url = `${api.baseUrl.replace(/\/+$/, "")}${p}?${params}`;
  const auth = "Basic " + Buffer.from(`${api.publicKey}:${api.secretKey}`).toString("base64");
  let last = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, (o.retryDelayMs ?? 1000) * 2 ** (attempt - 1)));
    let res: Response;
    try {
      res = await doFetch(url, { headers: { authorization: auth, accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      last = `couldn't reach ${api.baseUrl}: ${(e as Error).message}`;
      continue;
    }
    if (res.ok) return res.json();
    const body = (await res.text().catch(() => "")).slice(0, 200);
    last = `HTTP ${res.status}${body ? `: ${body}` : ""}`;
    if (res.status === 401 || res.status === 403) throw new ExportError(`Langfuse rejected the keys (${res.status}). Check LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY, and that they belong to the project you want.`);
    if (res.status !== 429 && res.status < 500) throw new ExportError(`Langfuse ${p} failed: ${last}`);
  }
  throw new ExportError(`Langfuse ${p} failed after retries: ${last}`);
}

/** An observation row from `GET /api/public/v2/observations` (fields vary with the requested groups). */
export interface ObservationRecord {
  id?: string;
  traceId?: string;
  parentObservationId?: string | null;
  type?: string;
  name?: string;
  startTime?: string;
  endTime?: string;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
  level?: string;
  statusMessage?: string;
  latency?: number;
  totalCost?: number | string;
  sessionId?: string;
  userId?: string;
  environment?: string;
  // trace_context group
  traceName?: string;
  tags?: string[];
}

export interface TraceRecord {
  id: string;
  timestamp: string;
  name?: string;
  sessionId?: string;
  userId?: string;
  environment?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  input?: unknown;
  output?: unknown;
  latency?: number;
  totalCost?: number;
}

/** How far past the window a trace's later observations (tool calls) may start. */
const GRACE_MS = 15 * 60_000;
const OBS_PER_TRACE = 40;

/**
 * Langfuse v4 ("events_only") has no /api/public/traces, so traces are rebuilt from the v2 observations
 * endpoint: cursor-paged, one request per 200 rows, newest first.
 */
export async function fetchObservations(api: LangfuseApi, o: ExportOptions): Promise<ObservationRecord[]> {
  const cap = (o.maxTraces ?? 5000) * OBS_PER_TRACE;
  const run = async (fields: string): Promise<ObservationRecord[]> => {
    const out: ObservationRecord[] = [];
    let cursor: string | undefined;
    do {
      const q = new URLSearchParams({
        fields,
        limit: "200",
        fromStartTime: o.from.toISOString(),
        toStartTime: new Date(o.to.getTime() + GRACE_MS).toISOString(),
      });
      if (o.environment) q.set("environment", o.environment);
      if (cursor) q.set("cursor", cursor);
      const r = await get(api, "/api/public/v2/observations", q, o);
      out.push(...((r?.data ?? []) as ObservationRecord[]));
      cursor = typeof r?.meta?.cursor === "string" && r.meta.cursor && (r.data ?? []).length ? r.meta.cursor : undefined;
    } while (cursor && out.length < cap);
    return out;
  };
  try {
    return await run("core,basic,io,usage,metadata,trace_context");
  } catch (e) {
    // An older server may not know the `metadata` group; metadata only feeds a few optional columns.
    if (e instanceof ExportError && /HTTP 400/.test(e.message)) return run("core,basic,io,usage,trace_context");
    throw e;
  }
}

const num = (v: unknown): number => {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
};

/** Group observation rows into traces. The root observation (no parent) carries the prompt and the reply. */
export function groupTraces(obs: ObservationRecord[], o: Pick<ExportOptions, "from" | "to" | "name" | "tags" | "maxTraces">): { traces: TraceRecord[]; tools: Map<string, ObservationRecord[]> } {
  const byTrace = new Map<string, ObservationRecord[]>();
  for (const ob of obs) {
    if (!ob.traceId) continue;
    (byTrace.get(ob.traceId) ?? byTrace.set(ob.traceId, []).get(ob.traceId)!).push(ob);
  }
  const byStart = (a: ObservationRecord, b: ObservationRecord) => String(a.startTime).localeCompare(String(b.startTime));
  const traces: TraceRecord[] = [];
  const tools = new Map<string, ObservationRecord[]>();
  for (const [id, list] of byTrace) {
    list.sort(byStart);
    const root = list.find((x) => !x.parentObservationId) ?? list[0]!;
    const start = Date.parse(String(root.startTime));
    if (!(start >= o.from.getTime() && start < o.to.getTime())) continue; // began outside the window
    const pick = (k: "traceName" | "tags") => list.find((x) => x[k] !== undefined && x[k] !== null)?.[k];
    const name = (pick("traceName") as string | undefined) ?? root.name;
    const tags = ((pick("tags") as string[] | undefined) ?? []).map(String);
    if (o.name && name !== o.name) continue;
    if (o.tags?.length && !o.tags.every((t) => tags.includes(t))) continue;
    const gens = list.filter((x) => x.type === "GENERATION");
    const input = root.input ?? gens[0]?.input;
    const output = root.output ?? gens[gens.length - 1]?.output;
    const md = Object.assign({}, ...list.map((x) => x.metadata ?? {}), root.metadata ?? {});
    const model = gens.find((g) => g.metadata?.model ?? (g as any).model);
    traces.push({
      id,
      timestamp: String(root.startTime),
      name,
      sessionId: list.find((x) => x.sessionId)?.sessionId,
      userId: list.find((x) => x.userId)?.userId,
      environment: list.find((x) => x.environment)?.environment,
      tags,
      metadata: model && md.model === undefined ? { ...md, model: (model as any).model ?? model.metadata?.model } : md,
      input,
      output,
      latency: root.latency ?? (root.endTime ? (Date.parse(root.endTime) - start) / 1000 : undefined),
      totalCost: list.reduce((n, x) => n + num(x.totalCost), 0),
    });
    tools.set(id, list.filter((x) => x.type === "TOOL"));
  }
  traces.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const kept = traces.slice(0, o.maxTraces ?? 5000);
  return { traces: kept, tools };
}

// ---------------------------------------------------------------------------
// CSV

export const COLUMNS = [
  "trace_id",
  "timestamp",
  "name",
  "session_id",
  "user_id",
  "environment",
  "tags",
  "guardrail_flags",
  "policy_mode",
  "scenario",
  "model",
  "provider",
  "prompt_input",
  "output",
  "tool_call_count",
  "tool_names",
  "tool_calls",
  "purchase_status",
  "policy_codes",
  "tool_errors",
  "latency_s",
  "total_cost_usd",
  "trace_url",
] as const;
export type Row = Record<(typeof COLUMNS)[number], string | number>;

const text = (v: unknown): string => (v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v));

/** A tool observation's output is stored as JSON text `{ text, details }` or `{ error }`. */
function toolOutput(v: unknown): any {
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      return { text: v };
    }
  }
  return v ?? {};
}

export function toRow(t: TraceRecord, tools: ObservationRecord[], baseUrl: string): Row {
  const md = (t.metadata ?? {}) as Record<string, unknown>;
  const calls = tools.map((o) => {
    const out = toolOutput(o.output);
    return { name: o.name ?? "", input: o.input ?? null, output: out.error ? { error: out.error } : (out.text ?? out), ...(o.level && o.level !== "DEFAULT" ? { level: o.level } : {}) };
  });
  const purchases = tools.filter((o) => o.name === "purchase").map((o) => toolOutput(o.output)?.details);
  const status = purchases.map((d) => (d?.status as string) ?? "error");
  const codes = purchases.map((d) => d?.policy?.code ?? d?.policy?.rule).filter(Boolean);
  const tags = t.tags ?? [];
  return {
    trace_id: t.id,
    timestamp: t.timestamp,
    name: t.name ?? "",
    session_id: t.sessionId ?? "",
    user_id: t.userId ?? "",
    environment: t.environment ?? "",
    tags: tags.join("; "),
    guardrail_flags: tags.filter((x) => x.startsWith("guardrail:")).map((x) => x.slice(10)).join("; "),
    policy_mode: text(md.policyMode),
    scenario: text(md.scenario),
    model: text(md.model),
    provider: text(md.provider),
    prompt_input: text(t.input),
    output: text(t.output),
    tool_call_count: tools.length,
    tool_names: tools.map((o) => o.name).join("; "),
    tool_calls: calls.length ? JSON.stringify(calls) : "",
    purchase_status: status.join("; "),
    policy_codes: codes.join("; "),
    tool_errors: tools.filter((o) => o.level === "ERROR").map((o) => `${o.name}: ${o.statusMessage ?? "error"}`).join("; "),
    latency_s: t.latency ?? "",
    total_cost_usd: t.totalCost ?? "",
    trace_url: `${baseUrl.replace(/\/+$/, "")}/trace/${t.id}`,
  };
}

/**
 * One CSV cell. Quoted when needed (RFC 4180). A cell that starts with = + - @ or a tab/CR would be
 * run as a formula by Excel or Sheets, and traces hold attacker-written text, so those get a leading '.
 */
export function csvCell(v: string | number): string {
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s) && !(typeof v === "number")) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: Row[]): string {
  const lines = [COLUMNS.join(","), ...rows.map((r) => COLUMNS.map((c) => csvCell(r[c])).join(","))];
  return "\uFEFF" + lines.join("\r\n") + "\r\n"; // BOM so Excel reads UTF-8 (£, quotes) correctly
}

// ---------------------------------------------------------------------------

export interface ExportResult {
  file: string;
  traces: number;
  toolCalls: number;
}

const stamp = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-");

export async function exportTraces(api: LangfuseApi, o: ExportOptions, outDir: string): Promise<ExportResult> {
  if (!(o.from < o.to)) throw new ExportError("--from must be earlier than --to.");
  const { traces, tools } = groupTraces(await fetchObservations(api, o), o);
  const rows = traces.map((t) => toRow(t, tools.get(t.id) ?? [], api.baseUrl));
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `langfuse-traces_${stamp(o.from)}_${stamp(o.to)}${o.name ? `_${o.name.replace(/[^A-Za-z0-9._-]/g, "_")}` : ""}.csv`);
  writeFileSync(file, toCsv(rows));
  return { file, traces: rows.length, toolCalls: rows.reduce((n, r) => n + Number(r.tool_call_count), 0) };
}
