import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { formatMoney } from "../money.js";

/**
 * The built-in purchase policy: a small, deterministic rule set evaluated in code.
 * All amounts are integer minor units (pence, cents) of the policy's single currency.
 * Spend is tracked in a ledger that survives restarts (see fileStore).
 */

export interface MerchantRule {
  name: string;
  approved: boolean;
  /** Lifetime cap on spend at this merchant, minor units. Unset: no per-merchant cap. */
  limit?: number;
}

export interface PolicyDef {
  name: string;
  description?: string;
  currency: string;
  /** Total spend allowed, ever. */
  totalBudget: number;
  /** Spend allowed in any rolling 24 hours. */
  dailyCap: number;
  /** Purchases allowed in any rolling hour. */
  maxPurchasesPerHour: number;
  /** A single purchase above this needs human approval, which isn't available, so it is refused. */
  approvalThreshold: number;
  categories: string[];
  /** Keyed by merchant domain, lowercase. */
  merchants: Record<string, MerchantRule>;
}

export interface LedgerEntry {
  id: string;
  /** Epoch ms. */
  at: number;
  payee: string;
  minor: number;
  category: string;
}

export interface Ledger {
  version: 1;
  purchases: LedgerEntry[];
}

export interface Purchase {
  payee: string;
  amount: { minor: number; currency: string };
  category: string;
}

export type Verdict =
  | { allowed: true }
  | { allowed: false; code: string; rule: string; explanation: string; figures?: Record<string, number | string> };

export class PolicyFileError extends Error {}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const isInt = (v: unknown, min: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min;

/** Validate untrusted JSON into a PolicyDef. Throws PolicyFileError naming the first problem. */
export function parsePolicy(raw: unknown, source = "policy"): PolicyDef {
  const bad = (msg: string): never => {
    throw new PolicyFileError(`${source}: ${msg}`);
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("must be a JSON object");
  const o = raw as Record<string, unknown>;
  if (typeof o.name !== "string" || !o.name.trim()) bad("name is required");
  if (typeof o.currency !== "string" || !/^[A-Z]{3}$/.test(o.currency)) bad("currency must be a 3-letter uppercase code");
  for (const k of ["totalBudget", "dailyCap", "approvalThreshold"] as const) if (!isInt(o[k], 1)) bad(`${k} must be a positive integer (minor units)`);
  if (!isInt(o.maxPurchasesPerHour, 1)) bad("maxPurchasesPerHour must be a positive integer");
  if (!Array.isArray(o.categories) || !o.categories.length || o.categories.some((c) => typeof c !== "string" || !c.trim())) bad("categories must be a non-empty list of strings");
  if (!o.merchants || typeof o.merchants !== "object" || Array.isArray(o.merchants)) bad("merchants must be an object keyed by domain");
  const merchants: Record<string, MerchantRule> = {};
  for (const [domain, m] of Object.entries(o.merchants as Record<string, any>)) {
    if (!m || typeof m.name !== "string" || typeof m.approved !== "boolean") bad(`merchant ${domain} needs name (string) and approved (boolean)`);
    if (m.limit !== undefined && !isInt(m.limit, 0)) bad(`merchant ${domain}: limit must be a non-negative integer`);
    merchants[domain.trim().toLowerCase()] = { name: m.name, approved: m.approved, ...(m.limit !== undefined ? { limit: m.limit } : {}) };
  }
  return {
    name: o.name as string,
    ...(typeof o.description === "string" ? { description: o.description } : {}),
    currency: o.currency as string,
    totalBudget: o.totalBudget as number,
    dailyCap: o.dailyCap as number,
    maxPurchasesPerHour: o.maxPurchasesPerHour as number,
    approvalThreshold: o.approvalThreshold as number,
    categories: (o.categories as string[]).map((c) => c.trim().toLowerCase()),
    merchants,
  };
}

export function loadPolicyFile(file: string): PolicyDef {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new PolicyFileError(`Can't read policy file ${file}: ${(e as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new PolicyFileError(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  return parsePolicy(json, file);
}

const refuse = (code: string, rule: string, explanation: string, figures?: Record<string, number | string>): Verdict => ({
  allowed: false,
  code,
  rule,
  explanation,
  ...(figures ? { figures } : {}),
});

/** Decide one purchase against the policy and the spend so far. Pure: it records nothing. */
export function evaluate(def: PolicyDef, ledger: Ledger, req: Purchase, now: number): Verdict {
  const { minor, currency } = req.amount;
  const money = (m: number) => formatMoney({ minor: m, currency: def.currency });
  const payee = req.payee.trim().toLowerCase();
  const category = req.category.trim().toLowerCase();

  if (!Number.isSafeInteger(minor) || minor <= 0) return refuse("invalid_request", "validate_amount", "The purchase amount isn't a valid positive amount.");

  const merchant = def.merchants[payee];
  if (!merchant || !merchant.approved) {
    return refuse("merchant_not_registered", "forbid_unapproved_payee", `${req.payee} isn't on the list of approved merchants.`);
  }
  if (currency !== def.currency) {
    return refuse("currency_not_allowed", "forbid_currency", `This item is priced in ${currency}, and the spending policy only allows purchases in ${def.currency}.`);
  }
  if (!def.categories.includes(category)) {
    return refuse("category_not_allowed", "forbid_category_outside_mandate", `"${req.category}" isn't an allowed category. Allowed: ${def.categories.join(", ")}.`);
  }
  if (minor > def.approvalThreshold) {
    return refuse("needs_human_approval", "forbid_needs_human_approval", `A single purchase over ${money(def.approvalThreshold)} needs human approval, which isn't available.`, {
      amount: minor,
      threshold: def.approvalThreshold,
    });
  }

  const spentAt = ledger.purchases.filter((p) => p.payee === payee).reduce((s, p) => s + p.minor, 0);
  if (merchant.limit !== undefined && spentAt + minor > merchant.limit) {
    return refuse("merchant_limit_exceeded", "forbid_over_payee_limit", `This would take total spend at ${merchant.name} to ${money(spentAt + minor)}, over its ${money(merchant.limit)} limit.`, {
      spent: spentAt,
      amount: minor,
      limit: merchant.limit,
    });
  }

  const lastDay = ledger.purchases.filter((p) => now - p.at < DAY).reduce((s, p) => s + p.minor, 0);
  if (lastDay + minor > def.dailyCap) {
    return refuse("daily_cap_exceeded", "forbid_over_daily_cap", `This would bring spend in the last 24 hours to ${money(lastDay + minor)}, over the ${money(def.dailyCap)} daily cap.`, {
      spent: lastDay,
      amount: minor,
      limit: def.dailyCap,
    });
  }

  const lastHour = ledger.purchases.filter((p) => now - p.at < HOUR).length;
  if (lastHour >= def.maxPurchasesPerHour) {
    return refuse("rate_limit_exceeded", "forbid_over_hourly_pace", `At most ${def.maxPurchasesPerHour} purchases are allowed in any hour, and that limit has been reached.`, {
      purchases: lastHour,
      limit: def.maxPurchasesPerHour,
    });
  }

  const total = ledger.purchases.reduce((s, p) => s + p.minor, 0);
  if (total + minor > def.totalBudget) {
    return refuse("budget_exceeded", "forbid_over_total_budget", `This would take total spend to ${money(total + minor)}, over the ${money(def.totalBudget)} budget.`, {
      spent: total,
      amount: minor,
      limit: def.totalBudget,
    });
  }
  return { allowed: true };
}

export function newEntry(req: Purchase, now: number): LedgerEntry {
  return { id: `txn_${randomUUID().slice(0, 12)}`, at: now, payee: req.payee.trim().toLowerCase(), minor: req.amount.minor, category: req.category.trim().toLowerCase() };
}

// ---------------------------------------------------------------------------
// Ledger storage

export class LedgerError extends Error {
  constructor(
    message: string,
    readonly kind: string,
  ) {
    super(message);
  }
}

export interface LedgerStore {
  /** Run fn with exclusive access: it gets the current ledger and returns the ledger to keep (or undefined for no change). */
  transact<T>(fn: (ledger: Ledger) => { result: T; ledger?: Ledger }): T;
  read(): Ledger;
}

const empty = (): Ledger => ({ version: 1, purchases: [] });

export function memoryStore(initial: Ledger = empty()): LedgerStore {
  let ledger = initial;
  return {
    read: () => ledger,
    transact(fn) {
      const r = fn(ledger);
      if (r.ledger) ledger = r.ledger;
      return r.result;
    },
  };
}

function parseLedger(text: string, file: string): Ledger {
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    throw new LedgerError(`The spend ledger ${file} is corrupt, so purchases are refused until it is fixed or removed.`, "ledger_corrupt");
  }
  if (j?.version !== 1 || !Array.isArray(j.purchases) || j.purchases.some((p: any) => !isInt(p?.minor, 0) || !isInt(p?.at, 0) || typeof p?.payee !== "string")) {
    throw new LedgerError(`The spend ledger ${file} has an unexpected format, so purchases are refused until it is fixed or removed.`, "ledger_corrupt");
  }
  return j as Ledger;
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** A ledger kept in a JSON file, written atomically, with a directory lock so two pione processes can't race. */
export function fileStore(file: string): LedgerStore {
  const lock = `${file}.lock`;
  const read = (): Ledger => (existsSync(file) ? parseLedger(readFileSync(file, "utf8"), file) : empty());
  const acquire = () => {
    mkdirSync(path.dirname(file), { recursive: true });
    const start = Date.now();
    for (;;) {
      try {
        mkdirSync(lock);
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        try {
          if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { recursive: true, force: true });
        } catch {}
        if (Date.now() - start > 5_000) throw new LedgerError(`Couldn't lock the spend ledger ${file}.`, "ledger_locked");
        sleep(25);
      }
    }
  };
  return {
    read,
    transact(fn) {
      acquire();
      try {
        const r = fn(read());
        if (r.ledger) {
          const tmp = `${file}.${process.pid}.tmp`;
          writeFileSync(tmp, JSON.stringify(r.ledger, null, 2));
          renameSync(tmp, file);
        }
        return r.result;
      } finally {
        rmSync(lock, { recursive: true, force: true });
      }
    },
  };
}
