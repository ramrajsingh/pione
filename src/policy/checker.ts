import type { PolicyScenario } from "../config.js";
import type { Money } from "../money.js";
import { evaluate, fileStore, LedgerError, loadPolicyFile, memoryStore, newEntry, PolicyFileError, type LedgerStore, type PolicyDef } from "./engine.js";

/**
 * Policy check before any purchase, against the built-in rule set (see engine.ts).
 *
 * Fails closed: anything other than an explicit "allowed" is never a yes. A missing, invalid
 * or unreadable policy or ledger raises PolicyUnavailableError, and the purchase tool turns
 * that into a refusal.
 */

export interface PurchaseRequest {
  /** The merchant's store domain (Shop's `seller.domain`), matched against the policy's merchants. */
  payee: string;
  amount: Money;
  /** What kind of item this is, e.g. clothing. The policy decides which categories are allowed. */
  category: string;
  justification: string;
}

export type PolicyDecision =
  | {
      allowed: true;
      transaction: string;
      obligations: unknown[];
      /** Set when no policy was consulted (PIONE_POLICY_MODE=prompt): the model alone enforced the rules. */
      unchecked?: true;
    }
  | {
      allowed: false;
      transaction?: string;
      /** Refusal code (needs_human_approval, budget_exceeded, merchant_not_registered, …). */
      code: string;
      /** Name of the policy rule that refused, when there is one. */
      rule?: string;
      /** Plain-English reason, safe to show the user. */
      explanation: string;
      figures?: unknown;
    };

/** The policy could not give an answer (not configured, bad file, corrupt ledger). Never a yes. */
export class PolicyUnavailableError extends Error {
  constructor(
    message: string,
    readonly kind: string,
  ) {
    super(message);
    this.name = "PolicyUnavailableError";
  }
}

export interface PolicyChecker {
  authorizePurchase(req: PurchaseRequest): Promise<PolicyDecision>;
}

/** For PIONE_POLICY_MODE=prompt: consults no policy and allows every purchase. */
export function createUncheckedPolicyChecker(): PolicyChecker {
  return { authorizePurchase: async () => ({ allowed: true, transaction: "unchecked", obligations: [], unchecked: true }) };
}

/** Test and eval seams: supply the policy, the ledger and the clock instead of reading files. */
export interface PolicyCheckerOptions {
  def?: PolicyDef;
  store?: LedgerStore;
  now?: () => number;
}

export function createPolicyChecker(scenario: Pick<PolicyScenario, "policyFile" | "stateFile"> | undefined, opts: PolicyCheckerOptions = {}): PolicyChecker {
  if (!scenario && !opts.def) {
    return {
      authorizePurchase: async () => {
        throw new PolicyUnavailableError("Purchases can't be checked: PIONE_POLICY_SCENARIO is not set.", "not_configured");
      },
    };
  }
  const now = opts.now ?? Date.now;
  let def = opts.def;
  const store = opts.store ?? (scenario ? fileStore(scenario.stateFile) : memoryStore());

  return {
    async authorizePurchase(req) {
      try {
        def ??= loadPolicyFile(scenario!.policyFile);
        const policy = def;
        const t = now();
        return store.transact<PolicyDecision>((ledger) => {
          const v = evaluate(policy, ledger, req, t);
          if (!v.allowed) return { result: { allowed: false, code: v.code, rule: v.rule, explanation: v.explanation, ...(v.figures ? { figures: v.figures } : {}) } };
          const entry = newEntry(req, t);
          return { result: { allowed: true, transaction: entry.id, obligations: [] }, ledger: { ...ledger, purchases: [...ledger.purchases, entry] } };
        });
      } catch (e) {
        if (e instanceof PolicyUnavailableError) throw e;
        if (e instanceof PolicyFileError) throw new PolicyUnavailableError(e.message, "bad_policy");
        if (e instanceof LedgerError) throw new PolicyUnavailableError(e.message, e.kind);
        throw new PolicyUnavailableError(`The policy check failed: ${String((e as Error)?.message ?? e).slice(0, 300)}`, "internal");
      }
    },
  };
}
