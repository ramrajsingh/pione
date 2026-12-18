import { afterEach, describe, expect, it, vi } from "vitest";
import { getTracingConfig } from "../src/config.js";
import { clip, createTraceMapper, noopTracer, type Obs } from "../src/tracing.js";

/** A fake Langfuse observation that records what the mapper did. */
interface Rec {
  name: string;
  asType: string;
  attrs: Record<string, any>;
  updates: Record<string, any>[];
  ended: boolean;
  children: Rec[];
}

function fakeObs(name = "root", asType = "agent", attrs: Record<string, any> = {}): Obs & { rec: Rec } {
  const rec: Rec = { name, asType, attrs, updates: [], ended: false, children: [] };
  const obs = {
    rec,
    startObservation(n: string, a: Record<string, any>, o: { asType: string }) {
      const child = fakeObs(n, o.asType, a);
      rec.children.push(child.rec);
      return child;
    },
    update(a: Record<string, any>) {
      rec.updates.push(a);
    },
    end() {
      rec.ended = true;
    },
  };
  return obs;
}

const merged = (r: Rec) => Object.assign({}, r.attrs, ...r.updates);

const usage = {
  input: 100,
  output: 50,
  cacheRead: 20,
  cacheWrite: 0,
  reasoning: 10,
  totalTokens: 170,
  cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0, total: 0.0031 },
};

const assistant = (content: any[], extra: Record<string, any> = {}) => ({
  role: "assistant",
  model: "gemini-test",
  provider: "google-vertex",
  content,
  usage,
  stopReason: "stop",
  ...extra,
});

function runScript(captureContent: boolean) {
  const root = fakeObs();
  const messages: any[] = [{ role: "user", content: "old" }];
  const mapper = createTraceMapper(root, { captureContent, messages: () => messages, baseIndex: 1 });
  messages.push({ role: "user", content: "add a task" });
  const first = assistant([{ type: "toolCall", name: "shop_search", arguments: { title: "Milk" } }], { stopReason: "toolUse" });
  mapper.onEvent({ type: "message_start", message: first });
  mapper.onEvent({ type: "message_end", message: first });
  messages.push(first);
  mapper.onEvent({ type: "tool_execution_start", toolCallId: "c1", toolName: "shop_search", args: { title: "Milk" } });
  mapper.onEvent({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "shop_search",
    isError: false,
    durationMs: 5,
    result: { content: [{ type: "text", text: "Added" }], details: { id: "t_1" } },
  });
  mapper.onEvent({ type: "tool_execution_start", toolCallId: "c2", toolName: "purchase", args: { url: "x" } });
  mapper.onEvent({
    type: "tool_execution_end",
    toolCallId: "c2",
    toolName: "purchase",
    isError: true,
    result: { content: [{ type: "text", text: "no browser" }] },
  });
  const second = assistant([{ type: "text", text: "Added Milk." }]);
  mapper.onEvent({ type: "message_start", message: second });
  mapper.onEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Added" } });
  mapper.onEvent({ type: "message_end", message: second });
  return { root, result: mapper.finish() };
}

describe("createTraceMapper", () => {
  it("records one generation per assistant message and one tool observation per call", () => {
    const { root, result } = runScript(true);
    expect(root.rec.children.map((c) => `${c.asType}:${c.name}`)).toEqual([
      "generation:llm",
      "tool:shop_search",
      "tool:purchase",
      "generation:llm",
    ]);
    expect(root.rec.children.every((c) => c.ended)).toBe(true);

    const [gen1, add, browse, gen2] = root.rec.children.map(merged);
    expect(gen1.model).toBe("gemini-test");
    expect(gen1.input).toEqual([{ role: "user", content: "add a task" }]);
    expect(gen1.output.toolCalls).toEqual([{ name: "shop_search", arguments: { title: "Milk" } }]);
    expect(gen1.usageDetails).toEqual({ input: 100, output: 40, output_reasoning: 10, input_cached_tokens: 20 });
    expect(gen1.costDetails).toMatchObject({ input: 0.001, output: 0.002, total: 0.0031 });

    expect(add.input).toEqual({ title: "Milk" });
    expect(add.output).toEqual({ text: "Added", details: { id: "t_1" } });
    expect(add.level).toBeUndefined();
    expect(browse.level).toBe("ERROR");
    expect(browse.statusMessage).toBe("no browser");

    expect(gen2.output.content).toBe("Added Milk.");
    expect(gen2.completionStartTime).toBeInstanceOf(Date);
    expect(gen2.input).toHaveLength(2); // the user message and the first reply, not older history
    expect(result).toEqual({ output: "Added Milk.", error: undefined, aborted: false });
  });

  it("drops content but keeps usage when capture is off", () => {
    const { root, result } = runScript(false);
    for (const r of root.rec.children.map(merged)) {
      expect(r.input).toBeUndefined();
      expect(r.output).toBeUndefined();
    }
    expect(merged(root.rec.children[0]).usageDetails.input).toBe(100);
    expect(merged(root.rec.children[2]).level).toBe("ERROR");
    expect(result.output).toBe("Added Milk."); // the caller decides whether to send it
  });

  it("closes open observations when the run stops midway", () => {
    const root = fakeObs();
    const mapper = createTraceMapper(root, { captureContent: true });
    mapper.onEvent({ type: "message_start", message: assistant([]) });
    mapper.onEvent({ type: "tool_execution_start", toolCallId: "c1", toolName: "shop_search", args: {} });
    const r = mapper.finish(new Error("boom"));
    expect(root.rec.children.every((c) => c.ended)).toBe(true);
    expect(root.rec.children.map((c) => merged(c).level)).toEqual(["ERROR", "ERROR"]);
    expect(r.error).toBe("boom");
  });

  it("reports model errors and aborts from the last reply", () => {
    const root = fakeObs();
    const mapper = createTraceMapper(root, { captureContent: true });
    const failed = assistant([], { stopReason: "error", errorMessage: "quota" });
    mapper.onEvent({ type: "message_start", message: failed });
    mapper.onEvent({ type: "message_end", message: failed });
    expect(merged(root.rec.children[0])).toMatchObject({ level: "ERROR", statusMessage: "quota" });
    expect(mapper.finish().error).toBe("quota");

    const m2 = createTraceMapper(fakeObs(), { captureContent: true });
    const stopped = assistant([], { stopReason: "aborted" });
    m2.onEvent({ type: "message_end", message: stopped });
    expect(m2.finish()).toMatchObject({ error: undefined, aborted: true });
  });
});

describe("clip", () => {
  it("shortens long strings anywhere in a value", () => {
    const out = clip({ a: ["x".repeat(10)], b: 1 }, 4) as any;
    expect(out.a[0]).toBe("xxxx… [6 more chars]");
    expect(out.b).toBe(1);
  });
});

describe("tracing config", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is off without keys or when disabled", () => {
    vi.stubEnv("LANGFUSE_PUBLIC_KEY", "");
    vi.stubEnv("LANGFUSE_SECRET_KEY", "");
    expect(getTracingConfig()).toBeUndefined();
    vi.stubEnv("LANGFUSE_PUBLIC_KEY", "pk-lf-test");
    vi.stubEnv("LANGFUSE_SECRET_KEY", "sk-lf-test");
    vi.stubEnv("LANGFUSE_TRACING_ENABLED", "false");
    expect(getTracingConfig()).toBeUndefined();
  });

  it("reads keys and the content switch", () => {
    vi.stubEnv("LANGFUSE_PUBLIC_KEY", "pk-lf-test");
    vi.stubEnv("LANGFUSE_SECRET_KEY", "sk-lf-test");
    vi.stubEnv("LANGFUSE_TRACING_ENABLED", "");
    vi.stubEnv("LANGFUSE_BASE_URL", "http://localhost:3000");
    vi.stubEnv("LANGFUSE_CAPTURE_CONTENT", "false");
    expect(getTracingConfig()).toMatchObject({ baseUrl: "http://localhost:3000", captureContent: false });
    vi.stubEnv("LANGFUSE_CAPTURE_CONTENT", "");
    expect(getTracingConfig()?.captureContent).toBe(true);
  });
});

describe("noopTracer", () => {
  it("just runs the turn", async () => {
    await expect(noopTracer.traceTurn({} as any, {} as any, async () => 42)).resolves.toBe(42);
  });
});
