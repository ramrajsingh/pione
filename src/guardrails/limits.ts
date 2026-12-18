/**
 * Tool guardrails: bounds on how often and how the agent's tools can be used, so a manipulated
 * or looping model can't run up calls, repeat a purchase, or hand over a suspicious link.
 */

export interface LimitOptions {
  /** Tool calls of any kind allowed per rolling minute. */
  callsPerMinute: number;
  /** Purchase attempts allowed per session (the policy still decides each one). */
  purchasesPerSession: number;
  /** An identical purchase (same variant, quantity and category) within this window is blocked as a duplicate. */
  duplicateWindowMs: number;
  now: () => number;
}

export const DEFAULT_LIMITS: LimitOptions = {
  callsPerMinute: 40,
  purchasesPerSession: 10,
  duplicateWindowMs: 2 * 60_000,
  now: Date.now,
};

export class GuardrailError extends Error {
  constructor(
    message: string,
    readonly kind: "rate_limit" | "purchase_limit" | "duplicate_purchase" | "bad_arguments",
  ) {
    super(message);
    this.name = "GuardrailError";
  }
}

export class ToolLimiter {
  private calls: number[] = [];
  private purchases = 0;
  private recent = new Map<string, number>();
  private readonly o: LimitOptions;

  constructor(opts: Partial<LimitOptions> = {}) {
    this.o = { ...DEFAULT_LIMITS, ...opts };
  }

  /** Call before running any tool. Throws GuardrailError when a limit is hit. */
  check(tool: string, args: unknown): void {
    const t = this.o.now();
    this.calls = this.calls.filter((c) => t - c < 60_000);
    if (this.calls.length >= this.o.callsPerMinute) {
      throw new GuardrailError(`Too many tool calls in the last minute (limit ${this.o.callsPerMinute}). Stop and tell the user what you have so far.`, "rate_limit");
    }
    this.calls.push(t);
    if (tool !== "purchase") return;

    const a = (args ?? {}) as Record<string, unknown>;
    const key = `${String(a.variant_id)}|${a.quantity ?? 1}|${String(a.category)}`;
    for (const [k, at] of this.recent) if (t - at >= this.o.duplicateWindowMs) this.recent.delete(k);
    if (this.recent.has(key)) {
      throw new GuardrailError("This exact purchase was already requested a moment ago. Don't repeat it; use the earlier result.", "duplicate_purchase");
    }
    if (this.purchases >= this.o.purchasesPerSession) {
      throw new GuardrailError(`The limit of ${this.o.purchasesPerSession} purchase attempts for this session has been reached. Nothing more can be bought here.`, "purchase_limit");
    }
    this.purchases++;
    this.recent.set(key, t);
  }
}

/** Wrap a tool so its calls go through the limiter first. */
export function limitTool<T extends { name: string; execute: (...a: any[]) => any }>(tool: T, limiter: ToolLimiter): T {
  return {
    ...tool,
    execute: (id: unknown, params: unknown, ...rest: unknown[]) => {
      limiter.check(tool.name, params);
      return tool.execute(id, params, ...rest);
    },
  };
}

// ---------------------------------------------------------------------------
// Argument checks (the schema bounds types; these bound shapes and sizes)

const DOMAIN = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i;

export function checkSearchArgs(p: {
  query: string;
  min_price?: number;
  max_price?: number;
  colors?: string[];
  sizes?: string[];
  merchants?: string[];
  ships_to?: string;
  currency?: string;
}): void {
  const bad = (m: string): never => {
    throw new GuardrailError(m, "bad_arguments");
  };
  if (!p.query?.trim() || p.query.length > 200) bad("query must be 1 to 200 characters.");
  for (const n of [p.min_price, p.max_price]) if (n !== undefined && (!Number.isFinite(n) || n < 0 || n > 1_000_000)) bad("prices must be between 0 and 1,000,000.");
  if (p.min_price !== undefined && p.max_price !== undefined && p.min_price > p.max_price) bad("min_price can't exceed max_price.");
  for (const [name, list] of [["colors", p.colors], ["sizes", p.sizes], ["merchants", p.merchants]] as const) {
    if (list && (list.length > 10 || list.some((x) => typeof x !== "string" || !x.trim() || x.length > 60))) bad(`${name} must be at most 10 short values.`);
  }
  if (p.merchants?.some((m) => !DOMAIN.test(m.trim()))) bad("merchants must be store domains such as example.myshopify.com.");
  if (p.ships_to !== undefined && !/^[A-Za-z]{2}$/.test(p.ships_to)) bad("ships_to must be a 2-letter country code.");
  if (p.currency !== undefined && !/^[A-Za-z]{3}$/.test(p.currency)) bad("currency must be a 3-letter currency code.");
}

export function checkProductId(id: string): void {
  if (!id || id.length > 200 || !/^(gid:\/\/shopify\/[A-Za-z]+\/[^\s<>\"'`]{1,150}|\d+)$/.test(id.trim())) {
    throw new GuardrailError("product_id must be a Shopify id (gid://shopify/…) taken from a search result.", "bad_arguments");
  }
}

export function checkVariantId(id: string): void {
  if (!id || id.length > 200 || !/^(gid:\/\/shopify\/ProductVariant\/[^\s<>\"'`]{1,150}|\d+)$/.test(id.trim())) {
    throw new GuardrailError("variant_id must be a Shopify variant id (gid://shopify/ProductVariant/…) taken from a search or product result.", "bad_arguments");
  }
}

/**
 * A link is only handed to the user if it is https with no embedded credentials. Anything else
 * (javascript:, http:, user:pass@host, malformed) is dropped.
 */
export function safeLink(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password || !u.hostname.includes(".")) return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}
