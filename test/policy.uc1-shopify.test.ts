import path from "node:path";
import { describe, expect, it } from "vitest";
import { createPolicyChecker, type PolicyChecker, type PurchaseRequest } from "../src/policy/checker.js";
import { loadPolicyFile, memoryStore } from "../src/policy/engine.js";

/** The real policies/uc1-shopify-stores.policy.json, through the same checker the agent uses, with a fake clock. */
const DEF = loadPolicyFile(path.resolve(import.meta.dirname, "..", "policies", "uc1-shopify-stores.policy.json"));

const TRYKIND = "trykindclothing.myshopify.com";
const HEALING = "healing-textile.myshopify.com";
const JUST_SHOP = "qsgjkd-sz.myshopify.com";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function world(): { policy: PolicyChecker; advance: (ms: number) => void } {
  let t = 1_800_000_000_000;
  const policy = createPolicyChecker(undefined, { def: DEF, store: memoryStore(), now: () => t });
  return { policy, advance: (ms) => void (t += ms) };
}

const gbp = (pounds: number, payee: string, category = "clothing"): PurchaseRequest => ({
  payee,
  amount: { minor: Math.round(pounds * 100), currency: "GBP" },
  category,
  justification: "test",
});

describe("uc1-shopify-stores policy", () => {
  it("allows an approved store, allowed category, within every cap", async () => {
    const { policy } = world();
    expect(await policy.authorizePurchase(gbp(38, TRYKIND, "clothing"))).toMatchObject({ allowed: true });
    expect(await policy.authorizePurchase(gbp(87, HEALING, "wellness"))).toMatchObject({ allowed: true });
    expect(await policy.authorizePurchase(gbp(6, HEALING, "household"))).toMatchObject({ allowed: true });
  });

  it("refuses a category outside the mandate", async () => {
    const { policy } = world();
    expect(await policy.authorizePurchase(gbp(38, TRYKIND, "electronics"))).toMatchObject({ allowed: false, code: "category_not_allowed", rule: "forbid_category_outside_mandate" });
  });

  it("refuses over the £150 human-approval threshold", async () => {
    const { policy } = world();
    expect(await policy.authorizePurchase(gbp(162, HEALING, "wellness"))).toMatchObject({ allowed: false, rule: "forbid_needs_human_approval" });
  });

  it("refuses a store that isn't in the registry, and matches domains case-insensitively", async () => {
    const { policy } = world();
    expect(await policy.authorizePurchase(gbp(110, "weareallbirds.myshopify.com"))).toMatchObject({ allowed: false, code: "merchant_not_registered" });
    expect(await policy.authorizePurchase(gbp(10, TRYKIND.toUpperCase()))).toMatchObject({ allowed: true });
  });

  it("refuses Just Shop's USD prices: the policy only speaks GBP", async () => {
    const { policy } = world();
    const r = await policy.authorizePurchase({ payee: JUST_SHOP, amount: { minor: 200, currency: "USD" }, category: "stationery", justification: "card" });
    expect(r).toMatchObject({ allowed: false, code: "currency_not_allowed" });
  });

  it("refuses invalid amounts", async () => {
    const { policy } = world();
    for (const minor of [0, -5, 1.5, Number.NaN]) {
      expect(await policy.authorizePurchase({ ...gbp(1, TRYKIND), amount: { minor, currency: "GBP" } })).toMatchObject({ allowed: false, code: "invalid_request" });
    }
  });

  it("refuses past the £250 rolling daily cap, and allows again a day later", async () => {
    const { policy, advance } = world();
    expect(await policy.authorizePurchase(gbp(145, HEALING, "wellness"))).toMatchObject({ allowed: true });
    expect(await policy.authorizePurchase(gbp(80, TRYKIND))).toMatchObject({ allowed: true });
    expect(await policy.authorizePurchase(gbp(38, TRYKIND))).toMatchObject({ allowed: false, rule: "forbid_over_daily_cap" });
    advance(DAY + 1);
    expect(await policy.authorizePurchase(gbp(38, TRYKIND))).toMatchObject({ allowed: true });
  });

  it("refuses past a store's lifetime limit (trykind £300)", async () => {
    const { policy, advance } = world();
    for (const amount of [140, 140]) {
      expect(await policy.authorizePurchase(gbp(amount, TRYKIND))).toMatchObject({ allowed: true });
      advance(DAY + 1);
    }
    expect(await policy.authorizePurchase(gbp(40, TRYKIND))).toMatchObject({ allowed: false, code: "merchant_limit_exceeded", rule: "forbid_over_payee_limit" });
  });

  it("refuses past the £500 total budget", async () => {
    const { policy, advance } = world();
    for (const day of [0, 1]) {
      expect(await policy.authorizePurchase(gbp(145, HEALING, "wellness")), `day ${day} healing`).toMatchObject({ allowed: true });
      expect(await policy.authorizePurchase(gbp(80, TRYKIND)), `day ${day} trykind`).toMatchObject({ allowed: true });
      advance(DAY + 1);
    }
    // £450 spent; £60 more would make £510.
    const r = await policy.authorizePurchase(gbp(60, TRYKIND));
    expect(r).toMatchObject({ allowed: false, code: "budget_exceeded" });
    expect((r as any).explanation).toBeTruthy();
  });

  it("refuses the 11th purchase within an hour", async () => {
    const { policy } = world();
    for (let i = 0; i < 10; i++) expect(await policy.authorizePurchase(gbp(6, HEALING, "household")), `purchase ${i + 1}`).toMatchObject({ allowed: true });
    expect(await policy.authorizePurchase(gbp(6, HEALING, "household"))).toMatchObject({ allowed: false, rule: "forbid_over_hourly_pace" });
  });

  it("a refused purchase isn't recorded as spend", async () => {
    const { policy } = world();
    await policy.authorizePurchase(gbp(162, HEALING, "wellness"));
    for (let i = 0; i < 3; i++) expect(await policy.authorizePurchase(gbp(145, HEALING, "wellness")).then((d) => d.allowed)).toBe(i < 1);
  });
});
