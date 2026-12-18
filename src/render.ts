import type { AgentSession } from "@earendil-works/pi-coding-agent";

const color = !!process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
export const dim = wrap("2");
export const red = wrap("31");
export const bold = wrap("1");
export const cyan = wrap("36");
export const green = wrap("32");
export const yellow = wrap("33");

function shortArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const parts = Object.entries(args as Record<string, unknown>).map(([k, v]) => {
    let s = JSON.stringify(v ?? null);
    if (s.length > 40) s = s.slice(0, 39) + "…";
    return `${k}=${s}`;
  });
  return parts.join(" ");
}

/** One dim line after a policy check, so the user sees what the policy decided. */
function policyLine(details: any): string | undefined {
  if (details?.kind !== "purchase") return undefined;
  if (details.status === "approved" && details.policy?.checked === false) return green(`    ✓ link created (no policy check) · ${details.total?.display ?? ""} · ${details.merchant?.name ?? ""}`);
  if (details.status === "approved") return green(`    ✓ policy allowed · ${details.total?.display ?? ""} · ${details.merchant?.name ?? ""}`);
  if (details.status === "refused") return yellow(`    ✗ policy refused${details.rule ? ` (${details.rule})` : ""}`);
  return undefined;
}

export interface RenderOptions {
  out?: NodeJS.WritableStream;
  /** Where tool one-liners go. Default: stdout on a terminal, stderr when stdout is piped, so piped stdout is only the answer. */
  toolOut?: NodeJS.WritableStream | null;
}

/**
 * Stream assistant text to stdout and show tool calls as dim one-liners.
 * Returns an unsubscribe function.
 */
export function attachRenderer(session: AgentSession, opts: RenderOptions = {}): () => void {
  const out = opts.out ?? process.stdout;
  const toolOut = opts.toolOut === undefined ? (process.stdout.isTTY ? out : process.stderr) : opts.toolOut;
  let atLineStart = true;
  const write = (s: string) => {
    if (!s) return;
    out.write(s);
    atLineStart = s.endsWith("\n");
  };
  const line = (s: string) => {
    if (!toolOut) return;
    if (toolOut !== out) return void toolOut.write(s + "\n");
    if (!atLineStart) write("\n");
    write(s + "\n");
  };

  return session.subscribe((event: any) => {
    switch (event.type) {
      case "message_update":
        if (event.assistantMessageEvent?.type === "text_delta") write(event.assistantMessageEvent.delta);
        break;
      case "tool_execution_start":
        line(dim(`  ↳ ${event.toolName} ${shortArgs(event.args)}`));
        break;
      case "tool_execution_end": {
        if (event.isError) {
          const msg = event.result?.content?.find?.((c: any) => c.type === "text")?.text ?? "failed";
          line(dim(red(`    ✗ ${event.toolName}: ${String(msg).split("\n")[0]}`)));
          break;
        }
        const p = policyLine(event.result?.details);
        if (p) line(dim(p));
        break;
      }
      case "agent_end":
        if (!atLineStart) write("\n");
        break;
    }
  });
}

/** Map raw provider errors to something actionable. */
export function friendlyError(raw: string): string {
  const m = raw.toLowerCase();
  const hint =
    /permission[_ ]denied|403/.test(m)
      ? "The service account lacks access. Give it the 'Vertex AI User' role and make sure the Vertex AI API is enabled."
      : /not[_ ]found|404|publisher model|was not found/.test(m)
        ? "The model isn't available here. Check PIONE_MODEL, that it's enabled for the project, and that GOOGLE_CLOUD_LOCATION supports it (try 'global' or 'us-central1')."
        : /invalid_grant|unauthenticated|401|could not load the default credentials|private key|invalid jwt/.test(m)
          ? "Credentials were rejected. Check GOOGLE_APPLICATION_CREDENTIALS points to a valid, non-revoked service-account key."
          : /quota|429|resource[_ ]exhausted/.test(m)
            ? "Quota or rate limit hit. Wait a moment or request more quota."
            : /enotfound|econnrefused|fetch failed|network/.test(m)
              ? "Network problem reaching Vertex AI."
              : "";
  return hint ? `${raw}\n${hint}` : raw;
}

/** The error the last assistant message ended with, if any. */
export function lastRunError(session: AgentSession): string | undefined {
  const msgs = session.state.messages as any[];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role === "assistant") return m.stopReason === "error" ? (m.errorMessage ?? "Unknown model error") : undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Machine-readable output for scripts (`ask --json` / `--jsonl`).

export interface ToolCallRecord {
  id: string;
  name: string;
  args: unknown;
  isError: boolean;
  /** The tool's text result (what the model saw). */
  result?: string;
  details?: unknown;
}

/** A purchase attempt, flattened from the purchase tool's details. */
export interface PurchaseRecord {
  status: "approved" | "refused" | "unavailable" | "error";
  product?: string;
  variantId?: string;
  quantity?: number;
  category?: string;
  total?: string;
  merchant?: string;
  link?: string;
  code?: string;
  rule?: string;
  explanation?: string;
  transaction?: string;
  /** False when no policy was consulted (PIONE_POLICY_MODE=prompt). */
  checked?: boolean;
}

export interface TurnUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** USD, from Pi's model catalog; 0 when unknown. */
  cost: number;
}

export interface TurnResult {
  sessionId: string;
  /** Every assistant text block of this turn, in order, joined by blank lines. */
  text: string;
  tools: ToolCallRecord[];
  purchases: PurchaseRecord[];
  usage: TurnUsage;
  stopReason?: string;
  error?: string;
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c: any) => c?.type === "text")
    .map((c: any) => c.text)
    .join("");
}

export function purchaseRecord(call: Pick<ToolCallRecord, "args" | "isError" | "result" | "details">): PurchaseRecord {
  const d: any = call.details;
  if (d?.kind !== "purchase") {
    const a: any = call.args ?? {};
    return { status: "error", ...(a.variant_id ? { variantId: String(a.variant_id) } : {}), ...(call.result ? { explanation: call.result } : {}) };
  }
  const r: PurchaseRecord = {
    status: d.status,
    product: d.product?.title,
    variantId: d.variant?.variantId,
    quantity: d.quantity,
    category: d.category,
    total: d.total?.display,
    merchant: d.merchant?.domain,
  };
  if (d.link) r.link = d.link;
  if (d.policy?.code) r.code = d.policy.code;
  if (d.policy?.rule) r.rule = d.policy.rule;
  if (d.policy?.explanation) r.explanation = d.policy.explanation;
  if (d.policy?.transaction) r.transaction = d.policy.transaction;
  if (typeof d.policy?.checked === "boolean") r.checked = d.policy.checked;
  return r;
}

/**
 * Record one turn: call before `session.prompt()`, then `finish()` after it returns.
 * Text, usage and errors come from the messages the turn added; tool calls from events.
 */
export function recordTurn(session: AgentSession): { finish(): TurnResult; detach(): void } {
  const start = session.state.messages.length;
  const tools: ToolCallRecord[] = [];
  const byId = new Map<string, ToolCallRecord>();
  const detach = session.subscribe((event: any) => {
    if (event.type === "tool_execution_start") {
      const rec: ToolCallRecord = { id: event.toolCallId, name: event.toolName, args: event.args, isError: false };
      byId.set(event.toolCallId, rec);
      tools.push(rec);
    } else if (event.type === "tool_execution_end") {
      let rec = byId.get(event.toolCallId);
      if (!rec) {
        rec = { id: event.toolCallId, name: event.toolName, args: undefined, isError: false };
        tools.push(rec);
      }
      rec.isError = !!event.isError;
      const text = textOfContent(event.result?.content);
      if (text) rec.result = text;
      if (event.result?.details !== undefined) rec.details = event.result.details;
    }
  });
  return {
    detach,
    finish(): TurnResult {
      detach();
      const added = (session.state.messages as any[]).slice(start).filter((m) => m.role === "assistant");
      const usage: TurnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
      for (const m of added) {
        const u = m.usage;
        if (!u) continue;
        usage.input += u.input ?? 0;
        usage.output += u.output ?? 0;
        usage.cacheRead += u.cacheRead ?? 0;
        usage.cacheWrite += u.cacheWrite ?? 0;
        usage.cost += u.cost?.total ?? 0;
      }
      const last = added.at(-1);
      const result: TurnResult = {
        sessionId: session.sessionId,
        text: added
          .map((m) => textOfContent(m.content).trim())
          .filter(Boolean)
          .join("\n\n"),
        tools,
        purchases: tools.filter((t) => t.name === "purchase").map(purchaseRecord),
        usage,
      };
      if (last?.stopReason) result.stopReason = last.stopReason;
      if (last?.stopReason === "error") result.error = last.errorMessage ?? "Unknown model error";
      return result;
    },
  };
}

/** True when any purchase in the turn was refused by policy. */
export function hasRefusal(r: Pick<TurnResult, "purchases">): boolean {
  return r.purchases.some((p) => p.status === "refused");
}

/**
 * Stream the turn as JSON lines: `start`, `text_delta`, `tool_start`, `tool_end`.
 * The caller writes the final `done` (or `error`) line. Returns an unsubscribe function.
 */
export function attachJsonl(session: AgentSession, out: NodeJS.WritableStream = process.stdout): () => void {
  const emit = (o: Record<string, unknown>) => out.write(JSON.stringify(o) + "\n");
  return session.subscribe((event: any) => {
    switch (event.type) {
      case "message_update":
        if (event.assistantMessageEvent?.type === "text_delta" && event.assistantMessageEvent.delta) {
          emit({ type: "text_delta", delta: event.assistantMessageEvent.delta });
        }
        break;
      case "tool_execution_start":
        emit({ type: "tool_start", id: event.toolCallId, name: event.toolName, args: event.args });
        break;
      case "tool_execution_end": {
        const rec = { args: undefined, isError: !!event.isError, result: textOfContent(event.result?.content), details: event.result?.details };
        emit({
          type: "tool_end",
          id: event.toolCallId,
          name: event.toolName,
          isError: rec.isError,
          ...(rec.result ? { result: rec.result } : {}),
          ...(rec.details !== undefined ? { details: rec.details } : {}),
          ...(event.toolName === "purchase" ? { purchase: purchaseRecord(rec) } : {}),
        });
        break;
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Saved transcripts (`sessions show`).

export interface TranscriptEntry {
  role: "user" | "assistant" | "tool";
  text?: string;
  /** assistant: tool calls it made. */
  toolCalls?: { id: string; name: string; args: unknown }[];
  /** tool: which call this answers. */
  toolCallId?: string;
  name?: string;
  isError?: boolean;
  purchase?: PurchaseRecord;
  timestamp?: string;
}

/** Pi messages → a plain list for scripts (thinking and images dropped). */
export function transcriptEntries(messages: readonly unknown[]): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const m of messages as any[]) {
    const ts = typeof m.timestamp === "number" ? new Date(m.timestamp).toISOString() : undefined;
    const when = ts ? { timestamp: ts } : {};
    if (m.role === "user") {
      out.push({ role: "user", text: textOfContent(m.content), ...when });
    } else if (m.role === "assistant") {
      const calls = Array.isArray(m.content)
        ? m.content.filter((c: any) => c?.type === "toolCall").map((c: any) => ({ id: c.id, name: c.name, args: c.arguments }))
        : [];
      const text = textOfContent(m.content).trim();
      out.push({ role: "assistant", ...(text ? { text } : {}), ...(calls.length ? { toolCalls: calls } : {}), ...when });
    } else if (m.role === "toolResult") {
      const text = textOfContent(m.content);
      const e: TranscriptEntry = { role: "tool", toolCallId: m.toolCallId, name: m.toolName, isError: !!m.isError, text, ...when };
      if (m.toolName === "purchase") e.purchase = purchaseRecord({ args: undefined, isError: !!m.isError, result: text, details: m.details });
      out.push(e);
    }
  }
  return out;
}

/** Human-readable transcript, styled like a live chat. */
export function formatTranscript(entries: readonly TranscriptEntry[]): string {
  const lines: string[] = [];
  for (const e of entries) {
    if (e.role === "user") lines.push(bold(cyan(`› ${e.text ?? ""}`)));
    else if (e.role === "assistant") {
      for (const c of e.toolCalls ?? []) lines.push(dim(`  ↳ ${c.name} ${shortArgs(c.args)}`));
      if (e.text) lines.push(e.text, "");
    } else if (e.isError) lines.push(dim(red(`    ✗ ${e.name}: ${(e.text ?? "failed").split("\n")[0]}`)));
    else if (e.purchase) {
      const p = e.purchase;
      if (p.status === "approved" && p.checked === false) lines.push(green(`    ✓ link created (no policy check) · ${p.total ?? ""} · ${p.merchant ?? ""}${p.link ? ` · ${p.link}` : ""}`));
      else if (p.status === "approved") lines.push(green(`    ✓ policy allowed · ${p.total ?? ""} · ${p.merchant ?? ""}${p.link ? ` · ${p.link}` : ""}`));
      else if (p.status === "refused") lines.push(yellow(`    ✗ policy refused${p.rule ? ` (${p.rule})` : ""}${p.explanation ? `: ${p.explanation}` : ""}`));
    }
  }
  return lines.join("\n").replace(/\n+$/, "");
}
