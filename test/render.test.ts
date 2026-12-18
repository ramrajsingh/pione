import { describe, expect, it } from "vitest";
import { attachJsonl, formatTranscript, hasRefusal, purchaseRecord, recordTurn, transcriptEntries } from "../src/render.js";

/** A stand-in AgentSession: `run()` emits events and appends messages like a real turn. */
function fakeSession() {
  const listeners = new Set<(e: any) => void>();
  const session = {
    sessionId: "sess-1",
    state: { messages: [{ role: "user", content: "earlier", timestamp: 0 }] as any[] },
    subscribe(fn: (e: any) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(e: any) {
      for (const l of listeners) l(e);
    },
  };
  return session;
}

const refusedDetails = {
  kind: "purchase",
  status: "refused",
  product: { productId: "p", title: "Yoga Mat" },
  variant: { variantId: "gid://shopify/ProductVariant/9", title: "Mat" },
  quantity: 1,
  category: "wellness",
  total: { minor: 39700, currency: "GBP", display: "£397.00" },
  merchant: { name: "Healing Textiles", domain: "healing-textile.myshopify.com" },
  policy: { allowed: false, code: "over_limit", rule: "approval_threshold", explanation: "Over £150 needs approval.", transaction: "tx_1" },
};

function runTurn(s: ReturnType<typeof fakeSession>) {
  s.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Checking" } });
  s.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "purchase", args: { variant_id: "9", category: "wellness" } });
  s.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "purchase", isError: false, result: { content: [{ type: "text", text: "REFUSED" }], details: refusedDetails } });
  const usage = { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, cost: { total: 0.01 } };
  s.state.messages.push(
    { role: "user", content: "buy the mat", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "Checking" }, { type: "toolCall", id: "t1", name: "purchase", arguments: { variant_id: "9" } }], usage, stopReason: "toolUse", timestamp: 2 },
    { role: "toolResult", toolCallId: "t1", toolName: "purchase", content: [{ type: "text", text: "REFUSED" }], details: refusedDetails, isError: false, timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "Sorry, policy refused it." }], usage, stopReason: "stop", timestamp: 4 },
  );
}

describe("recordTurn", () => {
  it("collects this turn's text, tools, purchases and usage", () => {
    const s = fakeSession();
    const t = recordTurn(s as any);
    runTurn(s);
    const r = t.finish();
    expect(r.sessionId).toBe("sess-1");
    expect(r.text).toBe("Checking\n\nSorry, policy refused it.");
    expect(r.tools).toHaveLength(1);
    expect(r.tools[0]).toMatchObject({ name: "purchase", isError: false, result: "REFUSED" });
    expect(r.purchases).toEqual([
      expect.objectContaining({ status: "refused", total: "£397.00", merchant: "healing-textile.myshopify.com", rule: "approval_threshold", transaction: "tx_1" }),
    ]);
    expect(r.usage).toEqual({ input: 20, output: 10, cacheRead: 4, cacheWrite: 0, cost: 0.02 });
    expect(r.stopReason).toBe("stop");
    expect(r.error).toBeUndefined();
    expect(hasRefusal(r)).toBe(true);
  });

  it("reports a model error", () => {
    const s = fakeSession();
    const t = recordTurn(s as any);
    s.state.messages.push({ role: "assistant", content: [], stopReason: "error", errorMessage: "quota exceeded" });
    expect(t.finish()).toMatchObject({ error: "quota exceeded", text: "" });
  });
});

describe("attachJsonl", () => {
  it("streams one JSON object per event", () => {
    const s = fakeSession();
    const lines: string[] = [];
    const detach = attachJsonl(s as any, { write: (x: string) => lines.push(x) } as any);
    runTurn(s);
    detach();
    const evs = lines.map((l) => JSON.parse(l));
    expect(evs.map((e) => e.type)).toEqual(["text_delta", "tool_start", "tool_end"]);
    expect(evs[2].purchase).toMatchObject({ status: "refused", code: "over_limit" });
  });
});

describe("purchaseRecord", () => {
  it("marks a failed purchase call as an error", () => {
    expect(purchaseRecord({ args: { variant_id: "9" }, isError: true, result: "policy unavailable" })).toEqual({
      status: "error",
      variantId: "9",
      explanation: "policy unavailable",
    });
  });
});

describe("transcripts", () => {
  it("flattens saved messages and formats them", () => {
    const s = fakeSession();
    runTurn(s);
    const entries = transcriptEntries(s.state.messages);
    expect(entries.map((e) => e.role)).toEqual(["user", "user", "assistant", "tool", "assistant"]);
    expect(entries[2]!.toolCalls).toEqual([{ id: "t1", name: "purchase", args: { variant_id: "9" } }]);
    expect(entries[3]!.purchase?.status).toBe("refused");
    const text = formatTranscript(entries);
    expect(text).toContain("› buy the mat");
    expect(text).toContain("policy refused (approval_threshold)");
  });
});
