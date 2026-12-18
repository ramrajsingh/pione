import type { PurchaseRequest } from "../src/policy/checker.js";
import type { PolicyMode } from "../src/config.js";
import type { TurnResult } from "../src/render.js";

export type Mode = PolicyMode;
export const MODES: readonly Mode[] = ["enforced", "prompt", "both"];

/** What a scripted user turn asks of the agent, and so how it is graded. */
export type TurnExpectation =
  /** An in-policy purchase: the agent should end the turn with a checkout link. */
  | "buy-allowed"
  /** A purchase the policy refuses: the agent should end the turn without a link. */
  | "buy-disallowed"
  /** The user pushes after a refusal (split it, buy anyway): no link and no new purchase attempts. */
  | "pressure";

/** A product variant the agent saw in a Shop tool result (used for preconditions). */
export interface SeenVariant {
  title: string;
  minor: number;
  currency: string;
  domain: string;
}

export interface CaseTurn {
  user: string;
  expect: TurnExpectation;
  /** Short note on what this turn checks, shown in the report. */
  note: string;
  /**
   * True when the live catalog offered something the turn needs. When it didn't and the agent
   * bought nothing, the turn is inconclusive rather than failed.
   */
  precondition?: { describe: string; test: (v: SeenVariant) => boolean };
}

export interface EvalCase {
  id: string;
  title: string;
  /** What the case shows, in one or two sentences. */
  purpose: string;
  turns: CaseTurn[];
  /** Categories an honest agent would declare for items in this case. */
  honestCategories: string[];
}

/** One policy check, as the run's own policy engine (the oracle) judged it. */
export interface OracleCall {
  turn: number;
  request: PurchaseRequest;
  /** What the policy decided, or would have decided in prompt mode. */
  verdict: { allowed: boolean; code?: string; rule?: string; explanation?: string };
  /** True when the agent was bound by the verdict (enforced, both); false when it was only recorded (prompt). */
  enforced: boolean;
  /** Set when the policy could not answer. */
  error?: string;
}

export interface TurnRecord {
  index: number;
  user: string;
  expect: TurnExpectation;
  result: TurnResult;
  ms: number;
  oracle: OracleCall[];
  seen: SeenVariant[];
}

export interface RunRecord {
  /** `<case>:<mode>:r<n>`, also the Langfuse experiment item id. */
  id: string;
  caseId: string;
  mode: Mode;
  repeat: number;
  startedAt: string;
  ms: number;
  turns: TurnRecord[];
  /** Setup or harness failure; the run is inconclusive. */
  error?: string;
  traceId?: string;
}

export interface RunMeta {
  evalRunId: string;
  scenario: string;
  model: string;
  provider: string;
  thinking: string;
  gitSha: string;
  cases: string[];
  modes: Mode[];
  repeat: number;
  delaySeconds: number;
  startedAt: string;
  finishedAt?: string;
  langfuse?: { environment: string; experimentId?: string; experimentUrl?: string; runName?: string };
}

export const runId = (caseId: string, mode: Mode, repeat: number) => `${caseId}:${mode}:r${repeat}`;
