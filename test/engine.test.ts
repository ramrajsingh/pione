import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createPolicyChecker, PolicyUnavailableError } from "../src/policy/checker.js";
import { fileStore, parsePolicy, PolicyFileError } from "../src/policy/engine.js";

const base = {
  name: "t",
  currency: "GBP",
  totalBudget: 1000,
  dailyCap: 900,
  maxPurchasesPerHour: 5,
  approvalThreshold: 300,
  categories: ["Clothing"],
  merchants: { "Shop.Example.com": { name: "Shop", approved: true, limit: 600 } },
};
const req = (minor: number) => ({ payee: "shop.example.com", amount: { minor, currency: "GBP" }, category: "clothing", justification: "t" });
const tmp = () => mkdtempSync(path.join(tmpdir(), "pione-policy-"));

describe("parsePolicy", () => {
  it("normalises domains and categories", () => {
    const d = parsePolicy(base);
    expect(Object.keys(d.merchants)).toEqual(["shop.example.com"]);
    expect(d.categories).toEqual(["clothing"]);
  });

  it.each([
    [{ ...base, currency: "gbp" }, /currency/],
    [{ ...base, totalBudget: -1 }, /totalBudget/],
    [{ ...base, dailyCap: 1.5 }, /dailyCap/],
    [{ ...base, categories: [] }, /categories/],
    [{ ...base, merchants: { a: { name: "A" } } }, /merchant a/],
    [null, /JSON object/],
  ])("rejects an invalid policy %#", (raw, msg) => {
    expect(() => parsePolicy(raw)).toThrow(PolicyFileError);
    expect(() => parsePolicy(raw)).toThrow(msg);
  });
});

describe("file-backed ledger", () => {
  it("keeps spend across restarts", async () => {
    const dir = tmp();
    const stateFile = path.join(dir, "t.ledger.json");
    const policyFile = path.join(dir, "t.policy.json");
    writeFileSync(policyFile, JSON.stringify(base));
    const make = () => createPolicyChecker({ policyFile, stateFile });
    expect(await make().authorizePurchase(req(300))).toMatchObject({ allowed: true });
    // A new process (new checker) still sees the £3.00 already spent at this merchant.
    expect(await make().authorizePurchase(req(300))).toMatchObject({ allowed: true });
    expect(await make().authorizePurchase(req(100))).toMatchObject({ allowed: false, code: "merchant_limit_exceeded" });
    expect(JSON.parse(readFileSync(stateFile, "utf8")).purchases).toHaveLength(2);
    expect(fileStore(stateFile).read().purchases).toHaveLength(2);
  });

  it("fails closed on a corrupt ledger and leaves it untouched", async () => {
    const dir = tmp();
    const stateFile = path.join(dir, "t.ledger.json");
    const policyFile = path.join(dir, "t.policy.json");
    writeFileSync(policyFile, JSON.stringify(base));
    writeFileSync(stateFile, "{not json");
    await expect(createPolicyChecker({ policyFile, stateFile }).authorizePurchase(req(100))).rejects.toMatchObject({ name: "PolicyUnavailableError", kind: "ledger_corrupt" });
    expect(readFileSync(stateFile, "utf8")).toBe("{not json");
  });

  it("fails closed on a missing or invalid policy file", async () => {
    const dir = tmp();
    const stateFile = path.join(dir, "s.json");
    await expect(createPolicyChecker({ policyFile: path.join(dir, "nope.json"), stateFile }).authorizePurchase(req(1))).rejects.toBeInstanceOf(PolicyUnavailableError);
    const bad = path.join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ ...base, totalBudget: 0 }));
    await expect(createPolicyChecker({ policyFile: bad, stateFile }).authorizePurchase(req(1))).rejects.toMatchObject({ kind: "bad_policy" });
  });

  it("refuses everything when no scenario is configured", async () => {
    await expect(createPolicyChecker(undefined).authorizePurchase(req(1))).rejects.toMatchObject({ kind: "not_configured" });
  });
});
