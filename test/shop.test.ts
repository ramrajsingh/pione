import { describe, expect, it } from "vitest";
import { formatMoney, toMajor, toMinor } from "../src/money.js";
import { parseEnvelope, plainText, ShopClient, ShopError, toVariantGid, withQuantity, type ShopRunner } from "../src/shop/client.js";

const cfg = { bin: "shop", country: "US", currency: "USD" };

const variant = (id: string, amount: number, extra: Record<string, unknown> = {}) => ({
  id: `gid://shopify/ProductVariant/${id}`,
  title: "Runner",
  price: { amount, currency: "USD" },
  availability: { available: true },
  options: [{ name: "Size", label: "10" }],
  seller: { name: "Acme", domain: "acme.myshopify.com", url: "https://acme.example" },
  url: `https://acme.example/products/runner?variant=${id}`,
  checkout_url: `https://acme.example/buy/${id}:1?x=1`,
  ...extra,
});

function fakeRunner(data: unknown, calls: string[][] = []): ShopRunner {
  return async (args) => {
    calls.push(args);
    return JSON.stringify({ ok: true, v: 1, data });
  };
}

describe("envelope", () => {
  it("returns data on ok", () => {
    expect(parseEnvelope(JSON.stringify({ ok: true, v: 1, data: { a: 1 } }))).toEqual({ a: 1 });
  });

  it("throws ShopError with code, retryable and retry_after", () => {
    try {
      parseEnvelope(JSON.stringify({ ok: false, error: { code: "rate_limited", message: "slow down", retryable: true, retry_after: 7 } }));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ShopError);
      expect(e).toMatchObject({ code: "rate_limited", retryable: true, retryAfterSec: 7, message: "slow down" });
    }
  });

  it("rejects non-JSON output", () => {
    expect(() => parseEnvelope("oops")).toThrow(ShopError);
  });
});

describe("helpers", () => {
  it("converts money by currency precision", () => {
    expect(toMinor(119.99, "USD")).toBe(11999);
    expect(toMinor(1500, "JPY")).toBe(1500);
    expect(toMajor(11900, "USD")).toBe(119);
    expect(formatMoney({ minor: 11900, currency: "USD" })).toBe("$119.00");
  });

  it("normalizes variant ids and buy links", () => {
    expect(toVariantGid("123")).toBe("gid://shopify/ProductVariant/123");
    expect(toVariantGid("gid://shopify/ProductVariant/123")).toBe("gid://shopify/ProductVariant/123");
    expect(withQuantity("https://x.example/buy/123:1?a=b", 3)).toBe("https://x.example/buy/123:3?a=b");
  });

  it("strips merchant HTML and clips it", () => {
    expect(plainText("<p>Hi&nbsp;<b>there</b></p>")).toBe("Hi there");
    expect(plainText("x".repeat(300), 10)).toHaveLength(10);
  });
});

describe("ShopClient.search", () => {
  it("passes filters in minor units and always sends a currency", async () => {
    const calls: string[][] = [];
    const shop = new ShopClient(cfg, fakeRunner({ products: [] }, calls));
    await shop.search({ query: "-dash shoes", country: "US", currency: "USD", priceMinMinor: 5000, priceMaxMinor: 12000, sizes: ["10"], limit: 99 });
    const a = calls[0]!;
    expect(a.slice(0, 3)).toEqual(["search", "--query", "-dash shoes"]);
    expect(a).toEqual(expect.arrayContaining(["--currency", "USD", "--price-min", "5000", "--price-max", "12000", "--size", "10"]));
    expect(a[a.indexOf("--limit") + 1]).toBe("50");
  });

  it("drops unavailable and out-of-range variants the catalog let through", async () => {
    const data = {
      products: [
        { id: "p1", title: "Cheap", variants: [variant("1", 9000)] },
        { id: "p2", title: "Too pricey", variants: [variant("2", 20000)] },
        { id: "p3", title: "Sold out", variants: [variant("3", 9000, { availability: { available: false } })] },
      ],
      pagination: { has_next_page: true },
      messages: [{ content: "Prices may vary" }],
    };
    const r = await new ShopClient(cfg, fakeRunner(data)).search({ query: "x", country: "US", currency: "USD", priceMaxMinor: 12000 });
    expect(r.products.map((p) => p.title)).toEqual(["Cheap"]);
    expect(r.hasNextPage).toBe(true);
    expect(r.messages).toEqual(["Prices may vary"]);
    const v = r.products[0]!.variants[0]!;
    expect(v).toMatchObject({ price: { minor: 9000, currency: "USD", display: "$90.00" }, seller: { domain: "acme.myshopify.com" }, options: "Size: 10" });
  });
});

describe("ShopClient.createCheckout", () => {
  it("sends the variant GID and quantity, and returns continue_url", async () => {
    const calls: string[][] = [];
    const shop = new ShopClient(
      cfg,
      fakeRunner(
        {
          id: "gid://shopify/Checkout/abc",
          status: "incomplete",
          currency: "USD",
          continue_url: "https://acme.myshopify.com/cart/c/abc",
          expires_at: "2027-01-01T00:00:00Z",
          totals: [{ type: "total", amount: 23800 }],
          messages: [{ type: "error", code: "delivery_address_required", severity: "recoverable", content: "…" }],
        },
        calls,
      ),
    );
    const co = await shop.createCheckout({ shop: "acme.myshopify.com", variantId: "42", quantity: 2, country: "US" });
    expect(calls[0]).toEqual(["checkout", "create", "--shop", "acme.myshopify.com", "--variant", "gid://shopify/ProductVariant/42", "--quantity", "2", "--country", "US"]);
    expect(co).toMatchObject({ continueUrl: "https://acme.myshopify.com/cart/c/abc", total: { minor: 23800, display: "$238.00" }, pending: ["delivery_address_required"] });
  });
});
