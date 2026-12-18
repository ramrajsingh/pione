import type { PolicyChecker } from "../policy/checker.js";
import type { PolicyMode } from "../config.js";
import type { ShopClient } from "../shop/client.js";
import { limitTool, ToolLimiter } from "../guardrails/limits.js";
import { purchaseTool } from "./purchase.js";
import { shopTools } from "./shop.js";

export interface ToolDeps {
  shop: ShopClient;
  policy: PolicyChecker;
  policyMode?: PolicyMode;
  /** Shared by every tool of one session. Default: standard limits. */
  limiter?: ToolLimiter;
}

/** All agent tools. Dependencies are injected so a web server or tests can supply their own. */
export function buildTools(deps: ToolDeps) {
  const limiter = deps.limiter ?? new ToolLimiter();
  return [...shopTools(deps.shop), purchaseTool(deps.shop, deps.policy, deps.policyMode)].map((t) => limitTool(t, limiter));
}
