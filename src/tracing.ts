import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { TracingConfig } from "./config.js";

/**
 * Langfuse tracing for Pi agent turns.
 *
 * One trace per user turn (CLI prompt, later also web runs). Inside it, every assistant message
 * becomes a `generation` (model, token usage, cost) and every tool execution a `tool`
 * observation. Everything is driven by Pi's session events, so the CLI and the web
 * server share one implementation.
 */

/** A tool result as JSON text: `{ text, details }`, or `{ error }` when the tool failed. Shared with UIs. */
export function toolResultContent(result: any, isError: boolean): string {
  const text: string =
    (result?.content ?? [])
      .filter((c: any) => c?.type === "text")
      .map((c: any) => c.text)
      .join("\n") || (isError ? "failed" : "");
  return JSON.stringify(isError ? { error: text } : { text, details: result?.details ?? null });
}

/** The small part of a Langfuse observation the mapper uses (kept structural so tests can fake it). */
export interface Obs {
  startObservation(name: string, attributes: Record<string, unknown>, options: { asType: any }): Obs;
  update(attributes: Record<string, unknown>): unknown;
  end(): void;
}

export interface TurnInfo {
  /** Trace name, e.g. "web-turn" or "cli-chat". */
  name: string;
  userId: string;
  /** Groups traces into a Langfuse session: the Pi session id (= web threadId). */
  sessionId: string;
  runId?: string;
  /** The user's message. */
  input: string;
  tags?: string[];
  model?: string;
  provider?: string;
  /** Extra trace metadata, e.g. the policy mode and scenario. */
  metadata?: Record<string, string>;
}

/** The parts of a Pi session a traced turn reads. */
export type Traceable = Pick<AgentSession, "subscribe" | "state">;

export interface Tracer {
  readonly enabled: boolean;
  /** Run one agent turn inside a trace. Never changes what `run` returns or throws. */
  traceTurn<T>(session: Traceable, info: TurnInfo, run: () => Promise<T>): Promise<T>;
  /** Flush pending spans and stop. Safe to call more than once. */
  shutdown(): Promise<void>;
}

export const noopTracer: Tracer = {
  enabled: false,
  traceTurn: (_s, _i, run) => run(),
  shutdown: async () => {},
};

/** Longest string kept in traced content (browser snapshots and page text can be large). */
export const CLIP_AT = 4000;

/** Copy a JSON-ish value with every long string shortened, so one page snapshot can't bloat a trace. */
export function clip(value: unknown, max = CLIP_AT, depth = 0): unknown {
  if (typeof value === "string") return value.length > max ? `${value.slice(0, max)}… [${value.length - max} more chars]` : value;
  if (value === null || typeof value !== "object" || depth > 8) return value;
  if (Array.isArray(value)) return value.map((v) => clip(v, max, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = clip(v, max, depth + 1);
  return out;
}

/** Pi usage → Langfuse exclusive usage buckets (Pi's `output` already includes reasoning; `input` excludes cache reads). */
export function usageDetails(u: any): Record<string, number> | undefined {
  if (!u || typeof u.input !== "number") return undefined;
  const reasoning = Number(u.reasoning ?? 0);
  const d: Record<string, number> = { input: u.input, output: Math.max(0, (u.output ?? 0) - reasoning) };
  if (reasoning) d.output_reasoning = reasoning;
  if (u.cacheRead) d.input_cached_tokens = u.cacheRead;
  if (u.cacheWrite) d.input_cache_creation = u.cacheWrite;
  return d;
}

/** Pi's catalog cost (USD), when it has one; otherwise Langfuse infers cost from the model name. */
export function costDetails(u: any): Record<string, number> | undefined {
  const c = u?.cost;
  if (!c || !(c.total > 0)) return undefined;
  const d: Record<string, number> = { input: c.input ?? 0, output: c.output ?? 0, total: c.total };
  if (c.cacheRead) d.input_cached_tokens = c.cacheRead;
  if (c.cacheWrite) d.input_cache_creation = c.cacheWrite;
  return d;
}

function textOf(message: any): string {
  return (Array.isArray(message?.content) ? message.content : [])
    .filter((c: any) => c?.type === "text")
    .map((c: any) => c.text)
    .join("");
}

/** An assistant message as generation output: its text, thinking and tool calls. */
function assistantOutput(message: any) {
  const parts = Array.isArray(message?.content) ? message.content : [];
  const thinking = parts.filter((c: any) => c?.type === "thinking").map((c: any) => c.thinking).join("\n");
  const toolCalls = parts.filter((c: any) => c?.type === "toolCall").map((c: any) => ({ name: c.name, arguments: c.arguments }));
  return clip({
    role: "assistant",
    content: textOf(message),
    ...(thinking ? { thinking } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
  });
}

export interface TraceMapperOptions {
  captureContent: boolean;
  /** The session's messages; generations get the messages added during this turn as input. */
  messages?: () => readonly any[];
  /** How many messages the session had before this turn. */
  baseIndex?: number;
}

/**
 * Turn Pi session events into Langfuse observations under `root`.
 * `finish()` closes anything still open (abort, crash) and reports how the turn ended.
 */
export function createTraceMapper(root: Obs, opts: TraceMapperOptions) {
  const content = <T>(v: T): T | undefined => (opts.captureContent ? v : undefined);
  let generation: Obs | null = null;
  let firstToken = false;
  const tools = new Map<string, Obs>();
  let lastAssistant: any = null;

  const startGeneration = (message: any) => {
    const turnMessages = opts.messages?.().slice(opts.baseIndex ?? 0).filter((m) => m !== message) ?? [];
    firstToken = false;
    generation = root.startObservation(
      "llm",
      {
        model: message?.model,
        input: content(turnMessages.length ? clip(turnMessages) : undefined),
        metadata: { provider: message?.provider, thinkingLevel: message?.thinkingLevel },
      },
      { asType: "generation" },
    );
  };

  const onEvent = (event: any) => {
    switch (event?.type) {
      case "message_start":
        if (event.message?.role !== "assistant") break;
        generation?.end();
        startGeneration(event.message);
        break;
      case "message_update":
        if (generation && !firstToken && event.assistantMessageEvent?.type?.endsWith("_delta")) {
          firstToken = true;
          generation.update({ completionStartTime: new Date() });
        }
        break;
      case "message_end": {
        const m = event.message;
        if (m?.role !== "assistant") break;
        if (!generation) startGeneration(m);
        lastAssistant = m;
        const failed = m.stopReason === "error";
        const aborted = m.stopReason === "aborted";
        generation!.update({
          model: m.responseModel ?? m.model,
          output: content(assistantOutput(m)),
          usageDetails: usageDetails(m.usage),
          costDetails: costDetails(m.usage),
          metadata: { stopReason: m.stopReason },
          ...(failed ? { level: "ERROR", statusMessage: String(m.errorMessage ?? "model error") } : {}),
          ...(aborted ? { level: "WARNING", statusMessage: "stopped" } : {}),
        });
        generation!.end();
        generation = null;
        break;
      }
      case "tool_execution_start": {
        tools.get(event.toolCallId)?.end();
        tools.set(
          event.toolCallId,
          root.startObservation(
            event.toolName ?? "tool",
            { input: content(clip(event.args ?? {})), metadata: { toolCallId: event.toolCallId } },
            { asType: "tool" },
          ),
        );
        break;
      }
      case "tool_execution_end": {
        const t = tools.get(event.toolCallId);
        if (!t) break;
        tools.delete(event.toolCallId);
        const isError = Boolean(event.isError);
        let output: unknown;
        try {
          output = JSON.parse(toolResultContent(event.result, isError));
        } catch {
          output = undefined;
        }
        t.update({
          output: content(clip(output)),
          ...(event.durationMs != null ? { metadata: { durationMs: event.durationMs } } : {}),
          ...(isError ? { level: "ERROR", statusMessage: String((output as any)?.error ?? "tool failed").slice(0, 500) } : {}),
        });
        t.end();
        break;
      }
    }
  };

  /** Close leftovers and return the turn's final reply and status. */
  const finish = (error?: unknown) => {
    const reason = error ? String((error as any)?.message ?? error) : "stopped";
    if (generation) {
      generation.update({ level: error ? "ERROR" : "WARNING", statusMessage: reason });
      generation.end();
      generation = null;
    }
    for (const t of tools.values()) {
      t.update({ level: error ? "ERROR" : "WARNING", statusMessage: reason });
      t.end();
    }
    tools.clear();
    const stopReason: string | undefined = lastAssistant?.stopReason;
    return {
      output: lastAssistant ? textOf(lastAssistant) : undefined,
      error: error ? reason : stopReason === "error" ? String(lastAssistant.errorMessage ?? "model error") : undefined,
      aborted: !error && stopReason === "aborted",
    };
  };

  return { onEvent, finish };
}

/** Start the Langfuse exporter, or return a tracer that does nothing when tracing is off. */
export async function initTracing(cfg: TracingConfig | undefined): Promise<Tracer> {
  if (!cfg) return noopTracer;
  const [{ NodeTracerProvider }, { LangfuseSpanProcessor }, lf] = await Promise.all([
    import("@opentelemetry/sdk-trace-node"),
    import("@langfuse/otel"),
    import("@langfuse/tracing"),
  ]);
  const processor = new LangfuseSpanProcessor({
    publicKey: cfg.publicKey,
    secretKey: cfg.secretKey,
    ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
    ...(cfg.environment ? { environment: cfg.environment } : {}),
  });
  const provider = new NodeTracerProvider({ spanProcessors: [processor] });
  // Registers the async-context manager too, so nested observations find their parent.
  provider.register();

  let stopped: Promise<void> | undefined;

  return {
    enabled: true,
    traceTurn(session, info, run) {
      const metadata: Record<string, string> = { ...info.metadata };
      if (info.runId) metadata.runId = info.runId;
      if (info.model) metadata.model = info.model;
      if (info.provider) metadata.provider = info.provider;
      return lf.propagateAttributes(
        { userId: info.userId, sessionId: info.sessionId, traceName: info.name, tags: info.tags, metadata },
        () =>
          lf.startActiveObservation(
            info.name,
            async (root) => {
              root.update({ input: cfg.captureContent ? info.input : undefined });
              const mapper = createTraceMapper(root as unknown as Obs, {
                captureContent: cfg.captureContent,
                messages: () => session.state.messages,
                baseIndex: session.state.messages.length,
              });
              const unsubscribe = session.subscribe(mapper.onEvent);
              let thrown: unknown;
              try {
                return await run();
              } catch (e) {
                thrown = e;
                throw e;
              } finally {
                unsubscribe();
                const r = mapper.finish(thrown);
                root.update({
                  output: cfg.captureContent ? r.output : undefined,
                  ...(r.error ? { level: "ERROR", statusMessage: r.error.slice(0, 500) } : {}),
                  ...(r.aborted ? { level: "WARNING", statusMessage: "stopped" } : {}),
                });
              }
            },
            { asType: "agent" },
          ),
      );
    },
    shutdown() {
      // Don't let an unreachable Langfuse hold the process open on exit.
      stopped ??= Promise.race([
        provider.shutdown().catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 5000).unref()),
      ]);
      return stopped;
    },
  };
}
