import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { PolicyUnavailableError, type PolicyChecker } from "../policy/checker.js";
import type { PolicyMode } from "../config.js";
import { formatMoney, type Money } from "../money.js";
import { ShopError, toVariantGid, withQuantity, type ShopClient } from "../shop/client.js";
import { checkVariantId, safeLink } from "../guardrails/limits.js";
import { guard, StringEnum } from "./util.js";

export type PurchaseStatus = "approved" | "refused" | "unavailable";

export interface PurchaseDetails {
  kind: "purchase";
  status: PurchaseStatus;
  product: { productId: string; title: string };
  variant: { variantId: string; title: string; options?: string };
  quantity: number;
  /** The category declared to the policy. */
  category: string;
  unitPrice: Money & { display: string };
  total: Money & { display: string };
  merchant: { name: string; domain: string };
  /** The policy's answer. Absent when the item couldn't be bought anyway (out of stock). */
  /** checked: false when no policy was consulted (PIONE_POLICY_MODE=prompt). */
  policy?: { allowed: boolean; checked: boolean; transaction?: string; code?: string; rule?: string; explanation?: string; figures?: unknown };
  /** The link the shopper uses to pay. Only when approved. */
  link?: string;
  linkKind?: "checkout" | "merchant_buy_link" | "product_page";
  /** What the shopper still provides at checkout (address, contact, …). */
  pending?: string[];
  expiresAt?: string;
}

export type PurchaseShop = Pick<ShopClient, "getProduct" | "createCheckout" | "defaults">;

export const MAX_QUANTITY = 20;

/** Categories the model picks from. The policy decides which are allowed; these match uc1-shopify-stores. */
export const CATEGORIES = ["clothing", "accessories", "wellness", "household", "stationery", "electronics", "food", "other"] as const;

/**
 * Check a purchase against the spending policy, then hand back a checkout link.
 * Price, currency and merchant always come from a fresh Shop lookup, never from the model.
 * No order is placed and no payment is taken: the shopper pays at the link.
 */
export async function runPurchase(
  shop: PurchaseShop,
  policy: PolicyChecker,
  p: { variant_id: string; category: string; quantity?: number; reason?: string },
): Promise<{ text: string; details: PurchaseDetails }> {
  const quantity = p.quantity ?? 1;
  const category = p.category?.trim().toLowerCase();
  if (!category) throw new Error("category is required");
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) throw new Error(`quantity must be a whole number from 1 to ${MAX_QUANTITY}`);

  checkVariantId(p.variant_id);
  const gid = toVariantGid(p.variant_id);
  const product = await shop.getProduct(gid);
  const v = product.variants.find((x) => x.variantId === gid);
  if (!v) throw new Error(`Variant ${p.variant_id} wasn't found. Use shop_product to get the current variant id.`);
  if (!v.seller.domain) throw new Error("Shop didn't return the merchant's store domain, so the purchase can't be checked.");

  const unitPrice = v.price;
  const totalMoney = { minor: unitPrice.minor * quantity, currency: unitPrice.currency };
  const total = { ...totalMoney, display: formatMoney(totalMoney) };
  const base = {
    kind: "purchase" as const,
    product: { productId: product.productId, title: product.title },
    variant: { variantId: v.variantId, title: v.title, ...(v.options ? { options: v.options } : {}) },
    quantity,
    category,
    unitPrice,
    total,
    merchant: { name: v.seller.name, domain: v.seller.domain },
  };
  const item = `${quantity} × ${product.title}${v.options ? ` (${v.options})` : ""} from ${v.seller.name} — ${total.display}`;

  if (!v.available) {
    return { text: `UNAVAILABLE: ${item} is not purchasable right now. No policy check was made.`, details: { ...base, status: "unavailable" } };
  }

  let decision;
  try {
    decision = await policy.authorizePurchase({
      payee: v.seller.domain,
      amount: totalMoney,
      category,
      justification: p.reason?.trim() || `Buy ${quantity} × ${product.title} from ${v.seller.name}`,
    });
  } catch (e) {
    if (e instanceof PolicyUnavailableError) {
      throw new Error(`The purchase policy check couldn't be completed, so this purchase is NOT allowed. ${e.message}`);
    }
    throw e;
  }

  if (!decision.allowed) {
    const policyInfo = {
      allowed: false,
      checked: true,
      code: decision.code,
      explanation: decision.explanation,
      ...(decision.transaction ? { transaction: decision.transaction } : {}),
      ...(decision.rule ? { rule: decision.rule } : {}),
      ...(decision.figures ? { figures: decision.figures } : {}),
    };
    return {
      text:
        `REFUSED by purchase policy: ${item}.\n` +
        `Reason: ${decision.explanation}\n` +
        `(code ${decision.code}${decision.rule ? `, rule ${decision.rule}` : ""}). No link was created. Do not retry or work around this.`,
      details: { ...base, status: "refused", policy: policyInfo },
    };
  }

  // Allowed: get the link the shopper pays at.
  let link: string | undefined;
  let linkKind: PurchaseDetails["linkKind"];
  let pending: string[] | undefined;
  let expiresAt: string | undefined;
  try {
    const co = await shop.createCheckout({ shop: v.seller.domain, variantId: v.variantId, quantity, country: shop.defaults.country });
    link = safeLink(co.continueUrl);
    if (!link) throw new ShopError("unsafe_link", "Checkout returned a link that isn't a plain https URL");
    linkKind = "checkout";
    pending = co.pending;
    expiresAt = co.expiresAt;
  } catch (e) {
    if (!(e instanceof ShopError)) throw e;
    if (v.checkoutUrl) {
      link = safeLink(withQuantity(v.checkoutUrl, quantity));
      linkKind = "merchant_buy_link";
    }
    if (!link && v.url) {
      link = safeLink(v.url);
      linkKind = "product_page";
    }
    if (!link) linkKind = undefined;
  }

  const details: PurchaseDetails = {
    ...base,
    status: "approved",
    policy: { allowed: true, checked: !decision.unchecked, ...(decision.unchecked ? {} : { transaction: decision.transaction }) },
    ...(link ? { link, linkKind } : {}),
    ...(pending?.length ? { pending } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
  const linkText = link
    ? `${linkKind === "product_page" ? "Product page (choose the same options and quantity there)" : "Checkout link"}: ${link}` +
      (expiresAt ? `\nThe checkout link expires ${expiresAt}.` : "")
    : "No checkout link could be created; ask the user to try again later.";
  // Unchecked: say only what happened, so the model isn't told a policy check was made.
  return {
    text:
      `${decision.unchecked ? "Checkout link created" : "APPROVED by purchase policy"}: ${item}.\n${linkText}\n` +
      `No order has been placed and no payment was taken; the user pays at the link. Taxes and shipping are settled at checkout.`,
    details,
  };
}

export function purchaseTool(shop: PurchaseShop, policy: PolicyChecker, mode: PolicyMode = "enforced") {
  const description =
    mode === "prompt"
      ? "Use when the user clearly wants to buy a specific variant and the purchase follows the spending policy. " +
        "Returns a checkout link for the user to pay. It does not check the policy: you must check it first. " +
        "Price and merchant are looked up fresh; never pass them yourself."
      : "Use when the user clearly wants to buy a specific variant. Checks the purchase against the user's spending policy " +
        "(budget, approved merchants). If allowed, returns a checkout link for the user to pay; if refused, returns the reason. " +
        "Price and merchant are looked up fresh; never pass them yourself.";
  return defineTool({
    name: "purchase",
    label: mode === "prompt" ? "Buy (checkout link)" : "Buy (policy check + checkout link)",
    description,
    parameters: Type.Object({
      variant_id: Type.String({ description: "Variant id (gid://shopify/ProductVariant/…) from shop_search or shop_product" }),
      category: StringEnum(CATEGORIES, {
        description:
          "What the item is, honestly: clothing (apparel, underwear, sleepwear, swimwear), accessories (bags, scrunchies, sleep masks), " +
          "wellness (yoga, meditation), household (cleaning, home goods), stationery (cards, paper), electronics, food, other",
      }),
      quantity: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_QUANTITY, description: "Default 1" })),
      reason: Type.Optional(Type.String({ description: "One line on why the user is buying this, recorded with the policy check" })),
    }),
    execute: (_id, p) => guard<PurchaseDetails>(() => runPurchase(shop, policy, p)),
  });
}
