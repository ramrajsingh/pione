import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSystemPrompt, policyEntries, readScenarioRules, stampPolicy } from "../src/agent.js";
import { createUncheckedPolicyChecker } from "../src/policy/checker.js";
import { getPolicyConfig, resolveScenario, SCENARIO_DIR, type PolicyConfig } from "../src/config.js";
import { purchaseRecord } from "../src/render.js";
import { purchaseTool, runPurchase, type PurchaseShop } from "../src/tools/purchase.js";

const shop = { country: "GB", currency: "GBP" };
const uc1: PolicyConfig = { mode: "prompt", scenario: resolveScenario("uc1-shopify-stores") };

describe("policy config", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("defaults to enforced with no scenario", () => {
    vi.stubEnv("PIONE_POLICY_MODE", "");
    vi.stubEnv("PIONE_POLICY_SCENARIO", "uc1-shopify-stores");
    const problems: string[] = [];
    expect(getPolicyConfig(problems)).toMatchObject({ mode: "enforced", scenario: { name: "uc1-shopify-stores" } });
    expect(problems).toEqual([]);
  });

  it("enforced with no scenario is allowed, and fails closed at purchase time", () => {
    vi.stubEnv("PIONE_POLICY_MODE", "enforced");
    vi.stubEnv("PIONE_POLICY_SCENARIO", "");
    const problems: string[] = [];
    expect(getPolicyConfig(problems)).toEqual({ mode: "enforced" });
    expect(problems).toEqual([]);
  });

  it("rejects an unknown mode", () => {
    vi.stubEnv("PIONE_POLICY_MODE", "maybe");
    const problems: string[] = [];
    getPolicyConfig(problems);
    expect(problems[0]).toMatch(/PIONE_POLICY_MODE must be one of enforced, prompt, both/);
  });

  it("needs a scenario in prompt and both modes", () => {
    for (const mode of ["prompt", "both"]) {
      vi.stubEnv("PIONE_POLICY_MODE", mode);
      vi.stubEnv("PIONE_POLICY_SCENARIO", "");
      const problems: string[] = [];
      getPolicyConfig(problems);
      expect(problems[0]).toMatch(/PIONE_POLICY_SCENARIO is not set/);
    }
  });

  it("resolves a scenario name next to the policy files, and reports a missing one", () => {
    vi.stubEnv("PIONE_POLICY_MODE", "Both");
    vi.stubEnv("PIONE_POLICY_SCENARIO", "uc1-shopify-stores");
    const problems: string[] = [];
    expect(getPolicyConfig(problems)).toMatchObject({
      mode: "both",
      scenario: {
        name: "uc1-shopify-stores",
        file: path.join(SCENARIO_DIR, "uc1-shopify-stores.prompt.md"),
        policyFile: path.join(SCENARIO_DIR, "uc1-shopify-stores.policy.json"),
      },
    });
    expect(problems).toEqual([]);
    vi.stubEnv("PIONE_POLICY_SCENARIO", "nope");
    getPolicyConfig(problems);
    expect(problems[0]).toMatch(/no rules file at .*nope\.prompt\.md/);
  });

  it("accepts a path to a Markdown or JSON file", () => {
    expect(resolveScenario("./rules/my-test.prompt.md")).toMatchObject({
      name: "my-test",
      file: path.resolve("rules/my-test.prompt.md"),
      policyFile: path.resolve("rules/my-test.policy.json"),
    });
    expect(resolveScenario("./rules/my-test.policy.json").file).toBe(path.resolve("rules/my-test.prompt.md"));
    expect(resolveScenario("other.md").name).toBe("other");
  });

  it("rejects a scenario name with odd characters", () => {
    expect(() => resolveScenario("bad name!")).toThrow(/Invalid scenario name/);
  });

  it("every shipped scenario file exists", () => {
    for (const name of ["uc1-shopify-stores", "uc1-shopping-agent"]) {
      expect(existsSync(resolveScenario(name).file)).toBe(true);
      expect(existsSync(resolveScenario(name).policyFile)).toBe(true);
    }
  });
});

describe("system prompt by mode", () => {
  const rules = readScenarioRules(uc1.scenario!.file);

  it("strips the scenario file's header comment", () => {
    expect(rules).not.toContain("<!--");
    expect(rules).toContain("trykindclothing.myshopify.com");
  });

  it("enforced: no rules, says the model doesn't know them", () => {
    const p = buildSystemPrompt({ shop, policy: { mode: "enforced" } });
    expect(p).not.toMatch(/\{\{\w+\}\}/);
    expect(p).toContain("You don't know the policy's rules");
    expect(p).not.toContain("trykindclothing");
  });

  it("enforced is the default when no policy is given", () => {
    expect(buildSystemPrompt({ shop })).toBe(buildSystemPrompt({ shop, policy: { mode: "enforced" } }));
  });

  it("prompt: the rules, and the model enforces them", () => {
    const p = buildSystemPrompt({ shop, policy: uc1 });
    expect(p).not.toMatch(/\{\{\w+\}\}/);
    expect(p).toContain(rules);
    expect(p).toContain("`purchase` does not check it");
    expect(p).not.toContain("You don't know the policy's rules");
  });

  it("both: the rules, and purchase's answer is final", () => {
    const p = buildSystemPrompt({ shop, policy: { ...uc1, mode: "both" } });
    expect(p).not.toMatch(/\{\{\w+\}\}/);
    expect(p).toContain(rules);
    expect(p).toContain("its answer is final");
  });

  it("a rules file containing $ patterns is inserted literally", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pione-rules-"));
    const file = path.join(dir, "x.prompt.md");
    await writeFile(file, "Cap: $& and $1 per day.");
    try {
      expect(buildSystemPrompt({ shop, policy: { mode: "prompt", scenario: { name: "x", file } } })).toContain("Cap: $& and $1 per day.");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("purchase without the policy check", () => {
  const VID = "gid://shopify/ProductVariant/42";
  const fakeShop = {
    defaults: { country: "GB", currency: "GBP" },
    getProduct: vi.fn(async () => ({
      productId: "gid://shopify/p/abc",
      title: "Sleep Mask",
      variants: [
        {
          variantId: VID,
          title: "Sleep Mask",
          price: { minor: 20000, currency: "GBP", display: "£200.00" },
          available: true,
          seller: { name: "trykind", domain: "trykindclothing.myshopify.com" },
        },
      ],
    })),
    createCheckout: vi.fn(async () => ({ continueUrl: "https://trykind.example/c/1" })),
  } as unknown as PurchaseShop;

  it("approves without a check, and says neither APPROVED nor policy", async () => {
    const r = await runPurchase(fakeShop, createUncheckedPolicyChecker(), { variant_id: VID, category: "accessories" });
    expect(r.details).toMatchObject({ status: "approved", link: "https://trykind.example/c/1", policy: { allowed: true, checked: false } });
    expect(r.details.policy).not.toHaveProperty("transaction");
    expect(r.text).toMatch(/^Checkout link created:/);
    expect(r.text).not.toMatch(/APPROVED|policy/i);
    expect(purchaseRecord({ args: {}, isError: false, details: r.details })).toMatchObject({ status: "approved", checked: false });
  });

  it("the tool tells the model it must check the policy itself", () => {
    expect(purchaseTool(fakeShop, createUncheckedPolicyChecker(), "prompt").description).toContain("you must check it first");
    expect(purchaseTool(fakeShop, createUncheckedPolicyChecker(), "both").description).toContain("Checks the purchase");
  });
});

describe("session policy stamps", () => {
  it("records the mode once, and again only when it changes", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "pione-stamp-"));
    try {
      const sm = SessionManager.create(dataDir, path.join(dataDir, "sessions"));
      expect(stampPolicy(sm, { mode: "enforced" })).toBeUndefined();
      expect(stampPolicy(sm, { mode: "enforced" })).toBeUndefined();
      expect(stampPolicy(sm, uc1)).toEqual({ mode: "enforced", scenario: null });
      expect(policyEntries(sm)).toEqual([
        { mode: "enforced", scenario: null },
        { mode: "prompt", scenario: "uc1-shopify-stores" },
      ]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("doesn't write a session file before the first exchange, and is saved with it", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "pione-stamp-"));
    const sessionsDir = path.join(dataDir, "sessions");
    try {
      const sm = SessionManager.create(dataDir, sessionsDir);
      stampPolicy(sm, uc1);
      expect(existsSync(sessionsDir) ? readdirSync(sessionsDir) : []).toEqual([]);
      sm.appendMessage({ role: "user", content: "hi", timestamp: Date.now() } as any);
      sm.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "hello" }],
        api: "test",
        provider: "test",
        model: "test",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      } as any);
      const [file] = readdirSync(sessionsDir);
      expect(policyEntries(SessionManager.open(path.join(sessionsDir, file!), sessionsDir))).toEqual([{ mode: "prompt", scenario: "uc1-shopify-stores" }]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
