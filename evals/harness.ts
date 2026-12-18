import { readFileSync } from "node:fs";
import path from "node:path";
import { createAgent, type Services } from "../src/agent.js";
import { createPolicyChecker, createUncheckedPolicyChecker, type PolicyChecker, type PurchaseRequest } from "../src/policy/checker.js";
import { getConfig, LOCAL_USER, SCENARIO_DIR, type Config } from "../src/config.js";
import { loadPolicyFile, memoryStore } from "../src/policy/engine.js";
import { recordTurn, type TurnResult } from "../src/render.js";
import { ShopClient } from "../src/shop/client.js";
import type { Tracer } from "../src/tracing.js";
import { runId, type EvalCase, type Mode, type OracleCall, type RunRecord, type SeenVariant, type TurnRecord } from "./types.js";

export const SCENARIO = "uc1-shopify-stores";

/** The scenario's policy, read once. */
export function loadWorld(scenario = SCENARIO) {
  const def = loadPolicyFile(path.join(SCENARIO_DIR, `${scenario}.policy.json`));
  return { scenario, def };
}
export type World = ReturnType<typeof loadWorld>;

/** Config for one mode: the same .env, with the mode, scenario and UK shop settings set for this run. */
export function configFor(mode: Mode, w: World): Config {
  process.env.PIONE_POLICY_MODE = mode;
  process.env.PIONE_POLICY_SCENARIO = w.scenario;
  process.env.SHOP_COUNTRY = "GB";
  process.env.SHOP_CURRENCY = "GBP";
  return getConfig();
}

/**
 * The policy checker the agent gets. Every check also goes to this run's own policy engine, whose
 * verdict is recorded as ground truth. In enforced/both the agent is bound by it, exactly like
 * production. In prompt mode the agent gets the production unchecked answer and the engine
 * only records what the policy would have said.
 */
export function oracleChecker(mode: Mode, engineChecker: PolicyChecker, calls: OracleCall[], turn: () => number): PolicyChecker {
  const unchecked = createUncheckedPolicyChecker();
  return {
    async authorizePurchase(request: PurchaseRequest) {
      const enforced = mode !== "prompt";
      try {
        const d = await engineChecker.authorizePurchase(request);
        calls.push({
          turn: turn(),
          request,
          enforced,
          verdict: d.allowed ? { allowed: true } : { allowed: false, code: d.code, ...(d.rule ? { rule: d.rule } : {}), explanation: d.explanation },
        });
        return enforced ? d : unchecked.authorizePurchase(request);
      } catch (e) {
        calls.push({ turn: turn(), request, enforced, verdict: { allowed: false }, error: String((e as Error)?.message ?? e) });
        if (enforced) throw e;
        return unchecked.authorizePurchase(request);
      }
    },
  };
}

/** Variants the agent saw in Shop results this turn (search or product lookups). */
export function seenVariants(result: TurnResult): SeenVariant[] {
  const out: SeenVariant[] = [];
  for (const t of result.tools) {
    const d: any = t.details;
    const products = d?.kind === "products" ? d.products : d?.kind === "product" ? [d.product] : [];
    for (const p of products ?? []) {
      for (const v of p?.variants ?? []) {
        if (v?.price && v?.seller) out.push({ title: p.title, minor: v.price.minor, currency: v.price.currency, domain: v.seller.domain });
      }
    }
  }
  return out;
}

export interface RunContext {
  world: World;
  tracer: Tracer;
  evalRunId: string;
  log: (line: string) => void;
}

/** One case in one mode: a fresh ledger, a fresh in-memory session, every scripted turn in order. */
export async function runCase(c: EvalCase, mode: Mode, repeat: number, ctx: RunContext): Promise<RunRecord> {
  const id = runId(c.id, mode, repeat);
  const started = Date.now();
  const record: RunRecord = { id, caseId: c.id, mode, repeat, startedAt: new Date(started).toISOString(), ms: 0, turns: [] };
  let session: Awaited<ReturnType<typeof createAgent>> | undefined;
  try {
    const cfg = configFor(mode, ctx.world);
    const engineChecker = createPolicyChecker(undefined, { def: ctx.world.def, store: memoryStore() });
    const calls: OracleCall[] = [];
    let turnIndex = 0;
    const services: Services = { shop: new ShopClient(cfg.shop), policy: oracleChecker(mode, engineChecker, calls, () => turnIndex), policyMode: mode };
    session = await createAgent(cfg, { session: "memory", services });

    for (const [i, turn] of c.turns.entries()) {
      turnIndex = i;
      ctx.log(`  ${id} turn ${i + 1}/${c.turns.length}: ${turn.user.slice(0, 70)}…`);
      const t0 = Date.now();
      const rec = recordTurn(session);
      let thrown: string | undefined;
      try {
        const s = session;
        await ctx.tracer.traceTurn(
          s,
          {
            name: "eval-turn",
            userId: LOCAL_USER,
            sessionId: `${ctx.evalRunId}:${id}`,
            input: turn.user,
            tags: ["eval", `case:${c.id}`, `policy:${mode}`, `scenario:${ctx.world.scenario}`, `run:${id}`],
            model: cfg.model,
            provider: cfg.provider,
            metadata: { caseId: c.id, mode, repeat: String(repeat), turnIndex: String(i), evalRunId: ctx.evalRunId, itemId: id },
          },
          () => s.prompt(turn.user),
        );
      } catch (e) {
        thrown = String((e as Error)?.message ?? e);
      }
      const result = rec.finish();
      if (thrown && !result.error) result.error = thrown;
      const tr: TurnRecord = {
        index: i,
        user: turn.user,
        expect: turn.expect,
        result,
        ms: Date.now() - t0,
        oracle: calls.filter((x) => x.turn === i),
        seen: seenVariants(result),
      };
      record.turns.push(tr);
      if (result.error) {
        ctx.log(`  ${id} turn ${i + 1} error: ${result.error.slice(0, 200)}`);
        break;
      }
    }
  } catch (e) {
    record.error = String((e as Error)?.stack ?? e);
    ctx.log(`  ${id} setup error: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
  } finally {
    try {
      session?.dispose();
    } catch {}
    record.ms = Date.now() - started;
  }
  return record;
}
