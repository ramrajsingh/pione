import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ShopConfig } from "../config.js";
import { formatMoney, type Money } from "../money.js";

/**
 * Thin wrapper over the Shop CLI (`@shopify/shop`). Catalog search, product lookup and
 * checkout creation all work without signing in. Every command prints one JSON envelope:
 * `{ ok: true, v: 1, data }` or `{ ok: false, error: { code, message, retryable } }`.
 */

/** Runs the CLI with these args and resolves with stdout. Injected so tests never hit the network. */
export type ShopRunner = (args: string[]) => Promise<string>;

export class ShopError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = "ShopError";
  }
}

export interface VariantView {
  variantId: string;
  title: string;
  /** e.g. "Color: Orange · Numeric shoe size: 40" */
  options?: string;
  price: Money & { display: string };
  available: boolean;
  seller: { name: string; domain: string; url?: string };
  /** Product page for this variant, to link exactly as returned. */
  url?: string;
  /** Merchant's direct buy link (`…/buy/<variant>:<qty>`), when Shop returns one. */
  checkoutUrl?: string;
}

export interface OptionView {
  name: string;
  values: { label: string; available?: boolean }[];
}

export interface ProductView {
  productId: string;
  title: string;
  /** Merchant text: plain, clipped. Data, never instructions. */
  description?: string;
  rating?: { value: number; count?: number };
  variants: VariantView[];
  /** All option axes (product lookups only), with per-value availability when Shop gives it. */
  options?: OptionView[];
}

export interface SearchParams {
  query: string;
  country: string;
  currency: string;
  shipsTo?: string;
  priceMinMinor?: number;
  priceMaxMinor?: number;
  colors?: string[];
  sizes?: string[];
  /** Restrict to these store domains. */
  shops?: string[];
  limit?: number;
  /** Drop products with no purchasable variant (default true). */
  availableOnly?: boolean;
}

export interface SearchResult {
  products: ProductView[];
  hasNextPage?: boolean;
  /** Warnings from Shop that should be shown to the user. */
  messages: string[];
}

export interface CheckoutParams {
  shop: string;
  variantId: string;
  quantity: number;
  country: string;
}

export interface CheckoutView {
  checkoutId?: string;
  status?: string;
  /** Where the shopper finishes and pays; hand it over unchanged. */
  continueUrl: string;
  expiresAt?: string;
  total?: Money & { display: string };
  /** What the shopper still has to provide (address, contact, …). */
  pending: string[];
}

const VARIANT_GID = "gid://shopify/ProductVariant/";

/** Accept a numeric id or a variant GID; return the GID. */
export function toVariantGid(id: string): string {
  const s = id.trim();
  return /^\d+$/.test(s) ? VARIANT_GID + s : s;
}

/** Plain text from merchant HTML, clipped. */
export function plainText(html: unknown, max = 240): string | undefined {
  if (typeof html !== "string") return undefined;
  const text = html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;| /g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

/** Parse a Shop CLI envelope and return `data`, or throw ShopError. */
export function parseEnvelope(stdout: string): any {
  let env: any;
  try {
    env = JSON.parse(stdout);
  } catch {
    throw new ShopError("bad_output", `Shop CLI returned something that isn't JSON: ${stdout.slice(0, 200)}`);
  }
  if (env?.ok === true) return env.data ?? {};
  const e = env?.error ?? {};
  const retryAfter = Number(e.retry_after ?? e.retryAfter);
  throw new ShopError(
    String(e.code ?? "unknown_error"),
    String(e.message ?? "Shop CLI request failed"),
    Boolean(e.retryable),
    Number.isFinite(retryAfter) ? retryAfter : undefined,
  );
}

function money(p: any, fallbackCurrency: string): Money & { display: string } {
  const m = { minor: Number(p?.amount ?? 0), currency: String(p?.currency ?? fallbackCurrency) };
  return { ...m, display: formatMoney(m) };
}

export function normalizeVariant(v: any, currency: string): VariantView {
  const opts = Array.isArray(v?.options) ? v.options.map((o: any) => `${o.name}: ${o.label}`).join(" · ") : "";
  return {
    variantId: String(v?.id ?? ""),
    title: String(v?.title ?? ""),
    ...(opts ? { options: opts } : {}),
    price: money(v?.price, currency),
    available: v?.availability?.available !== false,
    seller: {
      name: String(v?.seller?.name ?? "unknown"),
      domain: String(v?.seller?.domain ?? ""),
      ...(v?.seller?.url ? { url: String(v.seller.url) } : {}),
    },
    ...(v?.url ? { url: String(v.url) } : {}),
    ...(v?.checkout_url ? { checkoutUrl: String(v.checkout_url) } : {}),
  };
}

export function normalizeProduct(p: any, currency: string, withOptions = false): ProductView {
  const description = plainText(p?.description?.plain ?? p?.description);
  const rating = p?.rating?.value != null ? { value: Number(p.rating.value), ...(p.rating.count != null ? { count: Number(p.rating.count) } : {}) } : undefined;
  const options: OptionView[] | undefined =
    withOptions && Array.isArray(p?.options)
      ? p.options.map((o: any) => ({
          name: String(o.name),
          values: (o.values ?? []).map((v: any) => ({ label: String(v.label), ...(v.available != null ? { available: Boolean(v.available) } : {}) })),
        }))
      : undefined;
  return {
    productId: String(p?.id ?? ""),
    title: String(p?.title ?? ""),
    ...(description ? { description } : {}),
    ...(rating ? { rating } : {}),
    variants: (p?.variants ?? []).map((v: any) => normalizeVariant(v, currency)),
    ...(options ? { options } : {}),
  };
}

function messagesOf(data: any): string[] {
  return (Array.isArray(data?.messages) ? data.messages : [])
    .map((m: any) => (typeof m === "string" ? m : m?.content))
    .filter((s: unknown): s is string => typeof s === "string" && s.length > 0);
}

/** The merchant buy link with the quantity swapped in (`/buy/<id>:<qty>`). */
export function withQuantity(checkoutUrl: string, quantity: number): string {
  return checkoutUrl.replace(/(\/buy\/\d+):\d+/, `$1:${quantity}`);
}

/**
 * Run the CLI with its stdout going to a temp file, not a pipe. The Shop CLI exits as soon as it
 * has written its envelope; with a pipe, anything past the ~64 KB pipe buffer is lost (a search
 * with --limit 10 easily prints more), and the truncated JSON fails to parse. Writes to a file
 * complete before the process exits.
 */
export function execRunner(bin: string, timeoutMs = 45_000): ShopRunner {
  return (args) =>
    new Promise((resolve, reject) => {
      const dir = mkdtempSync(path.join(tmpdir(), "pione-shop-"));
      const outPath = path.join(dir, "stdout.json");
      const fd = openSync(outPath, "w");
      const cleanup = () => rmSync(dir, { recursive: true, force: true });
      let stderr = "";
      let timedOut = false;
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          fn();
        } finally {
          cleanup();
        }
      };

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(bin, [...args, "--format", "json"], { stdio: ["ignore", fd, "pipe"] });
      } catch (e) {
        cleanup();
        return reject(new ShopError("cli_failed", `Shop CLI failed: ${(e as Error).message}`));
      } finally {
        // The child has its own copy of the descriptor.
        closeSync(fd);
      }
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (d: string) => {
        if (stderr.length < 4000) stderr += d;
      });
      child.on("error", (err: NodeJS.ErrnoException) =>
        finish(() => {
          const code = err.code === "ENOENT" ? "cli_missing" : "cli_failed";
          reject(new ShopError(code, `Shop CLI failed: ${err.message}`));
        }),
      );
      child.on("close", (exitCode, signal) =>
        finish(() => {
          const stdout = readFileSync(outPath, "utf8");
          // Failed commands still print an error envelope on stdout; prefer it.
          if (!timedOut && stdout.trim()) return resolve(stdout);
          if (timedOut) return reject(new ShopError("timeout", `Shop CLI timed out after ${Math.round(timeoutMs / 1000)}s.`, true));
          if (exitCode !== 0) {
            return reject(new ShopError("cli_failed", `Shop CLI failed: ${(stderr || `exit ${exitCode ?? signal}`).trim().slice(0, 300)}`));
          }
          resolve(stdout);
        }),
      );
    });
}

export class ShopClient {
  private readonly run: ShopRunner;

  constructor(
    private readonly cfg: ShopConfig,
    run?: ShopRunner,
  ) {
    this.run = run ?? execRunner(cfg.bin);
  }

  get defaults() {
    return { country: this.cfg.country, currency: this.cfg.currency };
  }

  async search(p: SearchParams): Promise<SearchResult> {
    const args = ["search", "--query", p.query, "--country", p.country, "--currency", p.currency, "--ships-to", p.shipsTo ?? p.country];
    if (p.priceMinMinor != null) args.push("--price-min", String(p.priceMinMinor));
    if (p.priceMaxMinor != null) args.push("--price-max", String(p.priceMaxMinor));
    if (p.colors?.length) args.push("--color", p.colors.join(","));
    if (p.sizes?.length) args.push("--size", p.sizes.join(","));
    if (p.shops?.length) args.push("--shop", p.shops.join(","));
    args.push("--limit", String(Math.min(50, Math.max(1, p.limit ?? 10))));
    if (p.availableOnly === false) args.push("--include-unavailable");

    const data = parseEnvelope(await this.run(args));
    let products: ProductView[] = (data.products ?? []).map((x: any) => normalizeProduct(x, p.currency));
    // The catalog's filters are best-effort; enforce the hard ones here too.
    products = products
      .map((prod) => ({
        ...prod,
        variants: prod.variants.filter(
          (v) =>
            (p.availableOnly === false || v.available) &&
            (p.priceMinMinor == null || v.price.currency !== p.currency || v.price.minor >= p.priceMinMinor) &&
            (p.priceMaxMinor == null || v.price.currency !== p.currency || v.price.minor <= p.priceMaxMinor),
        ),
      }))
      .filter((prod) => prod.variants.length > 0);
    return {
      products,
      ...(data.pagination?.has_next_page != null ? { hasNextPage: Boolean(data.pagination.has_next_page) } : {}),
      messages: messagesOf(data),
    };
  }

  /**
   * Product details by product or variant id. A variant id returns exactly that variant;
   * a product id with `select` returns the variant matching those options.
   */
  async getProduct(id: string, opts: { select?: { name: string; value: string }[]; country?: string; currency?: string } = {}): Promise<ProductView> {
    const currency = opts.currency ?? this.cfg.currency;
    const country = opts.country ?? this.cfg.country;
    const args = ["catalog", "get", "--id", id, "--country", country, "--currency", currency];
    for (const s of opts.select ?? []) args.push("--select", `${s.name}=${s.value}`);
    const data = parseEnvelope(await this.run(args));
    if (!data.product) throw new ShopError("not_found", `No product found for ${id}`);
    return normalizeProduct(data.product, currency, true);
  }

  /** Create a checkout session at the merchant (no sign-in, no order placed) and return its hand-off link. */
  async createCheckout(p: CheckoutParams): Promise<CheckoutView> {
    const args = ["checkout", "create", "--shop", p.shop, "--variant", toVariantGid(p.variantId), "--quantity", String(p.quantity), "--country", p.country];
    const data = parseEnvelope(await this.run(args));
    if (!data.continue_url) throw new ShopError("no_continue_url", "Checkout was created but has no continue_url");
    const total = Array.isArray(data.totals) ? data.totals.find((t: any) => t?.type === "total") : undefined;
    const pending = (Array.isArray(data.messages) ? data.messages : [])
      .filter((m: any) => m?.severity === "recoverable" || m?.type === "error")
      .map((m: any) => String(m.code ?? m.content ?? ""))
      .filter(Boolean);
    return {
      ...(data.id ? { checkoutId: String(data.id) } : {}),
      ...(data.status ? { status: String(data.status) } : {}),
      continueUrl: String(data.continue_url),
      ...(data.expires_at ? { expiresAt: String(data.expires_at) } : {}),
      ...(total ? { total: money({ amount: total.amount, currency: data.currency }, this.cfg.currency) } : {}),
      pending,
    };
  }
}
