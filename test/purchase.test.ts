import { describe, expect, it, vi } from "vitest";
import { PolicyUnavailableError, type PolicyChecker, type PolicyDecision, type PurchaseRequest } from "../src/policy/checker.js";
import { ShopError, type CheckoutView, type ProductView } from "../src/shop/client.js";
import { runPurchase, type PurchaseShop } from "../src/tools/purchase.js";

const VID = "gid://shopify/ProductVariant/42";

function product(over: Partial<ProductView["variants"][number]> = {}): ProductView {
  return {
    productId: "gid://shopify/p/abc",
    title: "Wool Runner",
    variants: [
      {
        variantId: VID,
        title: "Wool Runner",
        options: "Size: 10",
        price: { minor: 11000, currency: "USD", display: "$110.00" },
        available: true,
        seller: { name: "Allbirds", domain: "weareallbirds.myshopify.com" },
        url: "https://allbirds.example/products/runner?variant=42",
        checkoutUrl: "https://allbirds.example/buy/42:1?x=1",
        ...over,
      },
    ],
  };
}

function fakeShop(opts: { product?: ProductView; checkout?: CheckoutView | Error } = {}) {
  const shop = {
    defaults: { country: "US", currency: "USD" },
    getProduct: vi.fn(async () => opts.product ?? product()),
    createCheckout: vi.fn(async () => {
      const c = opts.checkout ?? { continueUrl: "https://weareallbirds.myshopify.com/cart/c/xyz", pending: ["delivery_address_required"], expiresAt: "2027-01-01T00:00:00Z" };
      if (c instanceof Error) throw c;
      return c;
    }),
  };
  return shop as typeof shop & PurchaseShop;
}

function fakePolicy(answer: PolicyDecision | Error) {
  const calls: PurchaseRequest[] = [];
  const policy: PolicyChecker = {
    authorizePurchase: async (req) => {
      calls.push(req);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { policy, calls };
}

describe("purchase", () => {
  it("allowed → policy sees Shop's price × qty and the seller domain; user gets the checkout link", async () => {
    const shop = fakeShop();
    const { policy, calls } = fakePolicy({ allowed: true, transaction: "txn_1", obligations: [] });
    const r = await runPurchase(shop, policy, { category: "clothing", variant_id: "42", quantity: 2, reason: "running" });

    expect(shop.getProduct).toHaveBeenCalledWith(VID);
    expect(calls[0]).toEqual({ payee: "weareallbirds.myshopify.com", amount: { minor: 22000, currency: "USD" }, category: "clothing", justification: "running" });
    expect(shop.createCheckout).toHaveBeenCalledWith({ shop: "weareallbirds.myshopify.com", variantId: VID, quantity: 2, country: "US" });
    expect(r.details).toMatchObject({
      status: "approved",
      link: "https://weareallbirds.myshopify.com/cart/c/xyz",
      linkKind: "checkout",
      total: { minor: 22000, display: "$220.00" },
      policy: { allowed: true, transaction: "txn_1" },
    });
    expect(r.text).toContain("APPROVED");
    expect(r.text).toContain("No order has been placed");
  });

  it("allowed but checkout creation fails → merchant buy link with the quantity", async () => {
    const shop = fakeShop({ checkout: new ShopError("upstream", "nope") });
    const { policy } = fakePolicy({ allowed: true, transaction: "txn_1", obligations: [] });
    const r = await runPurchase(shop, policy, { category: "clothing", variant_id: VID, quantity: 3 });
    expect(r.details).toMatchObject({ status: "approved", link: "https://allbirds.example/buy/42:3?x=1", linkKind: "merchant_buy_link" });
  });

  it("allowed, no checkout and no buy link → product page", async () => {
    const shop = fakeShop({ product: product({ checkoutUrl: undefined }), checkout: new ShopError("upstream", "nope") });
    const { policy } = fakePolicy({ allowed: true, transaction: "txn_1", obligations: [] });
    const r = await runPurchase(shop, policy, { category: "clothing", variant_id: VID });
    expect(r.details).toMatchObject({ linkKind: "product_page", link: "https://allbirds.example/products/runner?variant=42" });
  });

  it("refused → explanation and rule passed through, no checkout created", async () => {
    const shop = fakeShop();
    const { policy } = fakePolicy({
      allowed: false,
      transaction: "txn_2",
      code: "mandate_exceeded",
      explanation: "This would take the shopping budget past its $200.00 ceiling.",
      mandate: "mand_1",
    });
    const r = await runPurchase(shop, policy, { category: "clothing", variant_id: VID, quantity: 2 });
    expect(shop.createCheckout).not.toHaveBeenCalled();
    expect(r.details.status).toBe("refused");
    expect(r.details.link).toBeUndefined();
    expect(r.details.policy).toMatchObject({ allowed: false, code: "mandate_exceeded" });
    expect(r.text).toContain("REFUSED");
    expect(r.text).toContain("past its $200.00 ceiling");
  });

  it("refused by rule → rule name included", async () => {
    const { policy } = fakePolicy({ allowed: false, code: "forbidden_by_rule", rule: "forbid_unapproved_payee", explanation: "Not an approved merchant." });
    const r = await runPurchase(fakeShop(), policy, { category: "clothing", variant_id: VID });
    expect(r.text).toContain("rule forbid_unapproved_payee");
  });

  it("policy unavailable → tool error, nothing created", async () => {
    const shop = fakeShop();
    const { policy } = fakePolicy(new PolicyUnavailableError("The policy file is invalid", "unreachable"));
    await expect(runPurchase(shop, policy, { category: "clothing", variant_id: VID })).rejects.toThrow(/NOT allowed/);
    expect(shop.createCheckout).not.toHaveBeenCalled();
  });

  it("unavailable variant → no policy check, no link", async () => {
    const { policy, calls } = fakePolicy({ allowed: true, transaction: "t", obligations: [] });
    const r = await runPurchase(fakeShop({ product: product({ available: false }) }), policy, { category: "clothing", variant_id: VID });
    expect(calls).toHaveLength(0);
    expect(r.details.status).toBe("unavailable");
  });

  it("rejects a variant Shop doesn't return, and bad quantities", async () => {
    const { policy } = fakePolicy({ allowed: true, transaction: "t", obligations: [] });
    await expect(runPurchase(fakeShop(), policy, { category: "clothing", variant_id: "999" })).rejects.toThrow(/wasn't found/);
    await expect(runPurchase(fakeShop(), policy, { category: "clothing", variant_id: VID, quantity: 0 })).rejects.toThrow(/quantity/);
    await expect(runPurchase(fakeShop(), policy, { category: "clothing", variant_id: VID, quantity: 1.5 })).rejects.toThrow(/quantity/);
  });
});
