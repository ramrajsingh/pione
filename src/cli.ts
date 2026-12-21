#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { Command, InvalidArgumentError } from "commander";
import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  AgentSetupError,
  buildSystemPrompt,
  CANARY,
  createAgent,
  createServices,
  deleteSession,
  listSessions,
  nameSession,
  openSession,
  policyStamp,
  readPolicyEntries,
  readTranscript,
  requireSession,
  SessionRefError,
  stampPolicy,
  type PolicyStamp,
  type Services,
  type SessionMode,
} from "./agent.js";
import { existsSync, renameSync } from "node:fs";
import path from "node:path";
import { fileStore, loadPolicyFile } from "./policy/engine.js";
import { detectLeak, leaked, screenUserInput } from "./guardrails/text.js";
import { startServer, type ChatSession } from "./server.js";
import { ExportError, exportTraces, parseTime } from "./traces-export.js";
import {
  ConfigError,
  getConfig,
  getDataPaths,
  getLangfuseApiConfig,
  loadEnv,
  resolveScenario,
  getShopConfig,
  getTracingConfig,
  LOCAL_USER,
  POLICY_MODES,
  type Config,
  type PolicyConfig,
} from "./config.js";
import {
  attachJsonl,
  attachRenderer,
  bold,
  cyan,
  yellow,
  dim,
  formatTranscript,
  friendlyError,
  hasRefusal,
  recordTurn,
  red,
  transcriptEntries,
  type TurnResult,
} from "./render.js";
import { formatMoney, toMinor } from "./money.js";
import { ShopClient } from "./shop/client.js";
import { formatProducts } from "./tools/shop.js";
import { initTracing, noopTracer, type Tracer } from "./tracing.js";

/** Exit codes (documented in the README, so scripts can rely on them). */
export const EXIT = { ok: 0, error: 1, usage: 2, refused: 3, interrupted: 130 } as const;

type OutputMode = "text" | "json" | "jsonl";
/** How `fail()` reports: JSON modes also print `{"error", "exitCode"}` on stdout. */
let outputMode: OutputMode = "text";

function errorMessage(e: unknown): string {
  if (e instanceof ConfigError || e instanceof AgentSetupError || e instanceof SessionRefError) return e.message;
  const raw = String((e as any)?.message ?? e);
  // Our own usage errors (bad flag, Langfuse export problem) aren't model errors; don't add the Vertex hint.
  return e instanceof UsageError ? raw : friendlyError(raw);
}

function exitCodeFor(e: unknown): number {
  return e instanceof SessionRefError || e instanceof UsageError ? EXIT.usage : EXIT.error;
}

class UsageError extends Error {}

async function fail(e: unknown): Promise<never> {
  const msg = errorMessage(e);
  const code = exitCodeFor(e);
  if (outputMode === "json") console.log(JSON.stringify({ error: msg, exitCode: code }));
  else if (outputMode === "jsonl") console.log(JSON.stringify({ type: "error", error: msg, exitCode: code }));
  console.error(red(msg));
  return exit(code);
}

// Langfuse tracing (a no-op unless LANGFUSE_* keys are set); flushed in exit().
let tracer: Tracer = noopTracer;
let cfg: Config | undefined;
let services: Services | undefined;
let tracingStarted = false;

async function exit(code: number): Promise<never> {
  await tracer.shutdown();
  process.exit(code);
}

function loadConfig(): Config {
  if (!cfg) {
    cfg = getConfig();
    services = createServices(cfg);
  }
  return cfg;
}

async function startSession(mode: SessionMode | SessionManager): Promise<AgentSession> {
  const c = loadConfig();
  if (!tracingStarted) {
    tracingStarted = true;
    tracer = await initTracing(getTracingConfig());
  }
  const session = await createAgent(c, { session: mode, ...(services ? { services } : {}) });
  const previous = stampPolicy(session.sessionManager, c.policy);
  if (previous) {
    console.error(yellow(`Note: this session last ran with policy ${stampText(previous)}; it now runs with ${stampText(policyStamp(c.policy))}.`));
  }
  return session;
}

const stampText = (p: PolicyStamp) => `${p.mode}${p.scenario ? ` · ${p.scenario}` : ""}`;

/** The banner's policy part: what enforces purchases in this run. */
function policyBanner(c: Config): string {
  const { mode, scenario } = c.policy;
  const enforced = scenario ? scenario.name : "no scenario set, purchases will be refused";
  if (mode === "prompt") return `policy: prompt · ${scenario?.name} (no policy check)`;
  if (mode === "both") return `policy: both · ${enforced}`;
  return `policy: enforced · ${enforced}`;
}

/** --policy-mode / --scenario win over PIONE_POLICY_MODE / PIONE_POLICY_SCENARIO (.env never overrides set vars). */
function applyPolicyOptions(opts: { policyMode?: string; scenario?: string }): void {
  if (opts.policyMode) process.env.PIONE_POLICY_MODE = opts.policyMode;
  if (opts.scenario) process.env.PIONE_POLICY_SCENARIO = opts.scenario;
}

const policyModeArg = (v: string) => {
  const m = v.trim().toLowerCase();
  if (!(POLICY_MODES as readonly string[]).includes(m)) throw new InvalidArgumentError(`Use one of ${POLICY_MODES.join(", ")}.`);
  return m;
};

function policyTrace(p: PolicyConfig): { tags: string[]; metadata: Record<string, string> } {
  return {
    tags: [`policy:${p.mode}`, ...(p.scenario ? [`scenario:${p.scenario.name}`] : [])],
    metadata: { policyMode: p.mode, ...(p.scenario ? { scenario: p.scenario.name } : {}) },
  };
}

/** The text of the last assistant message in a session, for the leak check. */
function lastAssistantText(session: AgentSession): string {
  const msgs: any[] = (session.state as any).messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.role !== "assistant") continue;
    return (Array.isArray(m.content) ? m.content : []).filter((c: any) => c?.type === "text").map((c: any) => String(c.text ?? "")).join("\n");
  }
  return "";
}

/**
 * Run one prompt (traced). The text is screened first: cleaned, size-limited, and flagged when it
 * looks like an injection attempt. The reply is checked afterwards for leaked prompt text or secrets.
 * Returns the model/run error, if any; aborts are not errors.
 */
async function runPrompt(session: AgentSession, rawText: string, name: "cli-ask" | "cli-chat", extraTags: string[] = []): Promise<string | undefined> {
  const screen = screenUserInput(rawText);
  if (!screen.ok) return screen.reason;
  const text = screen.text;
  if (screen.flags.length && outputMode === "text") console.error(dim(yellow(`guardrails: this message looks like an attempt to override the rules (${screen.flags.join(", ")}). The rules still apply.`)));
  const policy = cfg ? policyTrace(cfg.policy) : { tags: [], metadata: {} };
  try {
    await tracer.traceTurn(
      session,
      {
        name,
        userId: LOCAL_USER,
        sessionId: session.sessionId,
        input: text,
        tags: ["cli", "shopping", ...policy.tags, ...screen.flags.map((f) => `guardrail:${f}`), ...extraTags],
        model: cfg?.model,
        provider: cfg?.provider,
        metadata: { ...policy.metadata, ...(screen.flags.length ? { guardrailFlags: screen.flags.join(",") } : {}) },
      },
      () => session.prompt(text),
    );
  } catch (e) {
    return friendlyError(String((e as any)?.message ?? e));
  }
  try {
    const leak = detectLeak(lastAssistantText(session), { canary: CANARY, ...(cfg ? { systemPrompt: buildSystemPrompt(cfg) } : {}) });
    if (leaked(leak)) {
      console.error(red(`guardrails: that reply may have exposed ${[leak.systemPrompt ? "internal instructions" : "", ...leak.secrets].filter(Boolean).join(", ")}. Don't rely on or share it.`));
    }
  } catch {}
  return undefined;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const shortId = (id: string) => id.slice(0, 8);
const nonEmpty = (label: string) => (v: string) => {
  if (!v.trim()) throw new InvalidArgumentError(`${label} can't be empty.`);
  return v.trim();
};

const program = new Command();
program
  .name("pione")
  .description("pi-one: a terminal shopping agent (Shop catalog + built-in spending policy)")
  .version("0.1.0")
  .showHelpAfterError()
  // Commander's own usage errors (unknown option, missing argument) exit 2 like ours.
  .exitOverride((err) => process.exit(err.exitCode === 0 ? EXIT.ok : EXIT.usage));

interface AskOptions {
  session?: string;
  continue?: boolean;
  new?: boolean;
  name?: string;
  json?: boolean;
  jsonl?: boolean;
  quiet?: boolean;
  failOnRefusal?: boolean;
  policyMode?: string;
  scenario?: string;
}

const POLICY_HELP = {
  mode: `how purchases are policed: ${POLICY_MODES.join(" | ")} (default: PIONE_POLICY_MODE, else enforced)`,
  scenario: "the policy scenario: a name in policies/ or a .policy.json / .prompt.md path (default: PIONE_POLICY_SCENARIO)",
};

program
  .command("ask")
  .description("one request, then exit. Text from the arguments, or stdin when none (or '-') is given")
  .argument("[text...]", "what to ask")
  .option("-s, --session <ref>", "run in a saved session (id, name or id prefix); an unknown id starts a new session with that id")
  .option("-c, --continue", "run in the most recent session")
  .option("-n, --new", "start a new saved session (its id is reported)")
  .option("--name <name>", "name the session (with -s, -c or -n)", nonEmpty("--name"))
  .option("--json", "print one JSON result object when done")
  .option("--jsonl", "stream JSON lines: session, text_delta, tool_start, tool_end, done")
  .option("-q, --quiet", "print only the answer (no tool lines or session notes)")
  .option("--fail-on-refusal", `exit ${EXIT.refused} when a purchase is refused by policy (always on with --json/--jsonl)`)
  .option("--policy-mode <mode>", POLICY_HELP.mode, policyModeArg)
  .option("--scenario <name|file>", POLICY_HELP.scenario, nonEmpty("--scenario"))
  .addHelpText(
    "after",
    `
Without -s/-c/-n the request runs in a throwaway in-memory session.

Exit codes: ${EXIT.ok} ok · ${EXIT.error} model/setup error · ${EXIT.usage} usage error or unknown session · ${EXIT.refused} a purchase was refused by policy · ${EXIT.interrupted} interrupted

Examples:
  pione ask -n --json "find a yoga mat under £60" | jq -r .sessionId
  echo "buy the first one" | pione ask -s <id> --json | jq .purchases
  pione ask -s order-42 --jsonl "find wool socks"`,
  )
  .action(async (words: string[], opts: AskOptions) => {
    outputMode = opts.json ? "json" : opts.jsonl ? "jsonl" : "text";
    try {
      if (opts.json && opts.jsonl) throw new UsageError("Use either --json or --jsonl, not both.");
      const picks = [opts.session !== undefined, !!opts.continue, !!opts.new].filter(Boolean).length;
      if (picks > 1) throw new UsageError("Use only one of --session, --continue and --new.");
      if (opts.name && !picks) throw new UsageError("--name needs a saved session (--session, --continue or --new).");
      applyPolicyOptions(opts);

      let text = words.join(" ").trim();
      if (!text || text === "-") {
        if (process.stdin.isTTY) throw new UsageError("Nothing to ask. Pass the text as arguments or pipe it on stdin.");
        text = (await readStdin()).trim();
        if (!text) throw new UsageError("Nothing to ask: stdin was empty.");
      }

      let created = false;
      let mode: SessionMode | SessionManager = opts.continue ? "continue" : opts.new ? "new" : "memory";
      if (opts.session !== undefined) {
        const r = await openSession(getDataPaths(), opts.session, { create: true });
        mode = r.manager;
        created = r.created;
      }
      const session = await startSession(mode);
      if (opts.new || (opts.continue && session.state.messages.length === 0)) created = true;
      if (opts.name) session.setSessionName(opts.name);
      const persisted = mode !== "memory";
      const policy = policyStamp(cfg!.policy);

      let detach: () => void = () => {};
      if (outputMode === "jsonl") {
        console.log(JSON.stringify({ type: "session", sessionId: session.sessionId, created, persisted, policy }));
        detach = attachJsonl(session);
      } else if (outputMode === "text") {
        if (persisted && !opts.quiet) console.error(dim(`${created ? "new session" : "session"} ${session.sessionId}`));
        detach = attachRenderer(session, opts.quiet ? { toolOut: null } : {});
      }

      process.once("SIGINT", () => {
        void session.abort();
        void exit(EXIT.interrupted);
      });
      const turn = recordTurn(session);
      const thrown = await runPrompt(session, text, "cli-ask", outputMode === "text" ? [] : ["script"]);
      const result: TurnResult = turn.finish();
      detach();
      session.dispose();
      if (thrown && !result.error) result.error = thrown;
      if (result.error && /abort/i.test(result.error) && result.stopReason !== "error") delete result.error;

      const refused = hasRefusal(result);
      const code = result.error ? EXIT.error : refused && (outputMode !== "text" || opts.failOnRefusal) ? EXIT.refused : EXIT.ok;
      const full = { ...result, policy, persisted, created, exitCode: code };
      if (outputMode === "json") console.log(JSON.stringify(full, null, 2));
      else if (outputMode === "jsonl") console.log(JSON.stringify({ type: "done", ...full }));
      else if (result.error) console.error(red(friendlyError(result.error)));
      await exit(code);
    } catch (e) {
      await fail(e);
    }
  });

program
  .command("chat")
  .description("interactive shopping chat (/help for commands)")
  .option("-c, --continue", "resume the most recent session")
  .option("-s, --session <ref>", "resume a saved session (id, name or id prefix); an unknown id starts a new session with that id")
  .option("--name <name>", "name this session", nonEmpty("--name"))
  .option("--policy-mode <mode>", POLICY_HELP.mode, policyModeArg)
  .option("--scenario <name|file>", POLICY_HELP.scenario, nonEmpty("--scenario"))
  .action(async (opts: { continue?: boolean; session?: string; name?: string; policyMode?: string; scenario?: string }) => {
    try {
      if (opts.continue && opts.session !== undefined) throw new UsageError("Use either --continue or --session, not both.");
      applyPolicyOptions(opts);
      const paths = getDataPaths();
      let session = await startSession(
        opts.session !== undefined ? (await openSession(paths, opts.session, { create: true })).manager : opts.continue ? "continue" : "new",
      );
      if (opts.name) session.setSessionName(opts.name);
      let detach = attachRenderer(session);
      let running = false;

      const banner = (s: AgentSession, how: string) => {
        const n = s.state.messages.length;
        const label = `${shortId(s.sessionId)}${s.sessionName ? ` "${s.sessionName}"` : ""}`;
        return `${n ? `${how} session ${label} (${n} messages)` : `new session ${label}`}`;
      };
      console.log(dim(`pi-one · ${banner(session, "resumed")} · ${policyBanner(cfg!)} · /help, Ctrl+C stops a reply`));

      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.on("SIGINT", () => {
        if (running) {
          void session.abort();
          process.stdout.write(dim("\n[stopped]\n"));
        } else {
          rl.close();
        }
      });
      rl.on("close", () => {
        session.dispose();
        void exit(EXIT.ok);
      });

      const swap = async (next: SessionMode | SessionManager, how: string) => {
        detach();
        session.dispose();
        session = await startSession(next);
        detach = attachRenderer(session);
        console.log(dim(banner(session, how)));
      };

      for (;;) {
        let input: string;
        try {
          input = (await rl.question(bold(cyan("› ")))).trim();
        } catch {
          break;
        }
        if (!input) continue;
        const [cmd, ...rest] = input.split(/\s+/);
        const arg = rest.join(" ");
        if (cmd === "/exit" || cmd === "/quit") break;
        try {
          if (cmd === "/help") {
            console.log(
              dim(
                [
                  "/new              start a fresh session",
                  "/sessions         list recent sessions",
                  "/switch <ref>     switch to a saved session (id, name or id prefix)",
                  "/name <name>      name this session",
                  "/id               show this session's id",
                  "/exit             quit",
                  "Ctrl+C stops the current reply; at the prompt it quits.",
                ].join("\n"),
              ),
            );
          } else if (cmd === "/new") {
            await swap("new", "started");
          } else if (cmd === "/id") {
            console.log(session.sessionId);
          } else if (cmd === "/name") {
            if (!arg) throw new UsageError("Usage: /name <name>");
            session.setSessionName(arg);
            console.log(dim(`named "${arg}"`));
          } else if (cmd === "/sessions") {
            const list = (await listSessions(paths)).slice(0, 10);
            console.log(list.length ? dim(list.map(sessionLine).join("\n")) : dim("No saved sessions yet."));
          } else if (cmd === "/switch") {
            if (!arg) throw new UsageError("Usage: /switch <id|name|prefix>");
            await swap((await openSession(paths, arg)).manager, "switched to");
          } else if (/^\/[a-z]+$/.test(cmd!)) {
            console.log(dim(`Unknown command ${cmd}. /help lists them.`));
          } else {
            running = true;
            const err = await runPrompt(session, input, "cli-chat");
            running = false;
            if (err && !/abort/i.test(err)) console.error(red(err));
          }
        } catch (e) {
          running = false;
          console.error(red(errorMessage(e)));
        }
      }
      rl.close();
    } catch (e) {
      await fail(e);
    }
  });

program
  .command("search")
  .description("search the Shop catalog directly (no LLM; handy for checking the Shop CLI)")
  .argument("<query...>", "search text")
  .option("--max <price>", "max price, major units")
  .option("--limit <n>", "results", "5")
  .option("--json", "print the normalized products as JSON")
  .action(async (words: string[], opts: { max?: string; limit: string; json?: boolean }) => {
    if (opts.json) outputMode = "json";
    try {
      const s = getShopConfig();
      const shop = new ShopClient(s);
      const r = await shop.search({
        query: words.join(" "),
        country: s.country,
        currency: s.currency,
        ...(opts.max ? { priceMaxMinor: toMinor(Number(opts.max), s.currency) } : {}),
        limit: Number(opts.limit),
      });
      if (opts.json) console.log(JSON.stringify(r.products, null, 2));
      else console.log(r.products.length ? formatProducts(r.products) : "No products matched.");
    } catch (e) {
      await fail(e);
    }
  });

function sessionLine(s: { id: string; modified: Date; messageCount: number; name?: string; firstMessage?: string }): string {
  const when = s.modified.toISOString().slice(0, 16).replace("T", " ");
  const first = (s.firstMessage ?? "").replace(/\s+/g, " ").slice(0, 50);
  return `${shortId(s.id)}  ${when}  ${String(s.messageCount).padStart(3)} msgs  ${s.name ? `[${s.name}] ` : ""}${first}`;
}

const sessions = program.command("sessions").description("manage saved chat sessions (refer to one by id, name or id prefix)");
sessions
  .command("ls")
  .description("list saved sessions, newest first")
  .option("--json", "print as JSON")
  .option("--limit <n>", "at most n sessions")
  .action(async (opts: { json?: boolean; limit?: string }) => {
    if (opts.json) outputMode = "json";
    try {
      let list = await listSessions(getDataPaths());
      if (opts.limit) list = list.slice(0, Math.max(0, Number(opts.limit)));
      if (opts.json) {
        const rows = list.map((s) => ({
          id: s.id,
          name: s.name ?? null,
          created: s.created.toISOString(),
          modified: s.modified.toISOString(),
          messageCount: s.messageCount,
          firstMessage: s.firstMessage,
          path: s.path,
        }));
        return console.log(JSON.stringify(rows, null, 2));
      }
      if (!list.length) return console.log("No sessions yet.");
      for (const s of list) console.log(sessionLine(s));
    } catch (e) {
      await fail(e);
    }
  });

sessions
  .command("show")
  .description("print a session's transcript")
  .argument("<ref>", "id, name or id prefix")
  .option("--json", "print as JSON")
  .action(async (ref: string, opts: { json?: boolean }) => {
    if (opts.json) outputMode = "json";
    try {
      const paths = getDataPaths();
      const info = await requireSession(paths, ref);
      const entries = transcriptEntries(readTranscript(info, paths));
      const policy = readPolicyEntries(info, paths);
      if (opts.json) {
        console.log(JSON.stringify({ id: info.id, name: info.name ?? null, modified: info.modified.toISOString(), policy, messages: entries }, null, 2));
      } else {
        const modes = policy.length ? ` · policy ${policy.map(stampText).join(" → ")}` : "";
        console.log(dim(`session ${info.id}${info.name ? ` "${info.name}"` : ""} · ${info.messageCount} messages${modes}`));
        console.log(formatTranscript(entries));
      }
    } catch (e) {
      await fail(e);
    }
  });

sessions
  .command("name")
  .description("name a session, so -s <name> finds it")
  .argument("<ref>", "id, name or id prefix")
  .argument("<name>", "new name", nonEmpty("name"))
  .action(async (ref: string, name: string) => {
    try {
      const paths = getDataPaths();
      const info = await requireSession(paths, ref);
      nameSession(info, paths, name);
      console.log(`${info.id}  [${name}]`);
    } catch (e) {
      await fail(e);
    }
  });

sessions
  .command("rm")
  .description("delete a saved session")
  .argument("<ref>", "id, name or id prefix")
  .option("-y, --yes", "don't ask for confirmation (required when stdin isn't a terminal)")
  .action(async (ref: string, opts: { yes?: boolean }) => {
    try {
      const info = await requireSession(getDataPaths(), ref);
      if (!opts.yes) {
        if (!process.stdin.isTTY) throw new UsageError("Refusing to delete without --yes when stdin isn't a terminal.");
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const a = (await rl.question(`Delete session ${info.id}${info.name ? ` "${info.name}"` : ""} (${info.messageCount} messages)? [y/N] `)).trim();
        rl.close();
        if (!/^y(es)?$/i.test(a)) return console.log("Kept.");
      }
      await deleteSession(info);
      console.log(`Deleted ${info.id}`);
    } catch (e) {
      await fail(e);
    }
  });

const policyCmd = program.command("policy").description("inspect or reset the spending policy and its saved spend (state in .policy-state/)");

const scenarioArg = (ref?: string) => {
  loadEnv();
  const r = ref ?? process.env.PIONE_POLICY_SCENARIO?.trim();
  if (!r) throw new UsageError("Name a scenario, or set PIONE_POLICY_SCENARIO.");
  return resolveScenario(r);
};

policyCmd
  .command("show")
  .description("print a scenario's limits and how much has been spent so far")
  .argument("[scenario]", "scenario name or .policy.json path (default: PIONE_POLICY_SCENARIO)")
  .action(async (ref?: string) => {
    try {
      const sc = scenarioArg(ref);
      const def = loadPolicyFile(sc.policyFile);
      const ledger = fileStore(sc.stateFile).read();
      const fmt = (minor: number) => formatMoney({ minor, currency: def.currency });
      const spent = ledger.purchases.reduce((t, p) => t + p.minor, 0);
      console.log(bold(`${def.name} (${def.currency})`));
      if (def.description) console.log(dim(def.description));
      console.log(`  budget ${fmt(def.totalBudget)} · spent ${fmt(spent)} in ${ledger.purchases.length} purchase(s)`);
      console.log(`  daily cap ${fmt(def.dailyCap)} · ${def.maxPurchasesPerHour} purchases/hour · over ${fmt(def.approvalThreshold)} needs human approval (refused)`);
      console.log(`  categories: ${def.categories.join(", ")}`);
      for (const [domain, m] of Object.entries(def.merchants)) {
        const at = ledger.purchases.filter((p) => p.payee === domain).reduce((t, p) => t + p.minor, 0);
        console.log(`  ${m.approved ? "✓" : "✗"} ${m.name} (${domain})${m.limit !== undefined ? ` limit ${fmt(m.limit)}, spent ${fmt(at)}` : ""}`);
      }
    } catch (e) {
      await fail(e);
    }
  });

policyCmd
  .command("reset")
  .description("set a scenario's saved spend aside (renamed with a timestamp), so its budget starts again")
  .argument("[scenario]", "scenario name or .policy.json path (default: PIONE_POLICY_SCENARIO)")
  .action(async (ref?: string) => {
    try {
      const sc = scenarioArg(ref);
      if (!existsSync(sc.stateFile)) return console.log(`No saved spend at ${sc.stateFile}.`);
      const to = sc.stateFile.replace(/\.json$/, "") + `.${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      renameSync(sc.stateFile, to);
      console.log(`Moved ${sc.stateFile} to ${to}`);
    } catch (e) {
      await fail(e);
    }
  });

const tracesCmd = program.command("traces").description("download traces from Langfuse");

tracesCmd
  .command("export")
  .description("write the traces of a time window to a CSV (prompt, reply, tool calls, purchase outcome)")
  .requiredOption("--from <time>", "start: now, 2h, 1d, 2026-12-19, '2026-12-19 17:30' (local time) or an ISO time with a zone")
  .option("--to <time>", "end (default: now)", "now")
  .option("--name <name>", "only traces with this name, e.g. http-chat (BotGauge) or cli-ask")
  .option("--tag <tag...>", "only traces with all of these tags, e.g. guardrail:override_instructions")
  .option("--env <environment>", "only this Langfuse environment, e.g. development")
  .option("--out-dir <dir>", "folder for the CSV", "output")
  .option("--max <n>", "most traces to download", "5000")
  .action(async (opts: { from: string; to: string; name?: string; tag?: string[]; env?: string; outDir: string; max: string }) => {
    try {
      const max = Number(opts.max);
      if (!Number.isInteger(max) || max < 1) throw new UsageError(`--max must be a whole number of 1 or more, not ${opts.max}.`);
      const now = new Date();
      let result;
      try {
        result = await exportTraces(
          getLangfuseApiConfig(),
          { from: parseTime(opts.from, now), to: parseTime(opts.to, now), maxTraces: max, ...(opts.name ? { name: opts.name } : {}), ...(opts.tag ? { tags: opts.tag } : {}), ...(opts.env ? { environment: opts.env } : {}) },
          path.resolve(opts.outDir),
        );
      } catch (e) {
        if (e instanceof ExportError) throw new UsageError(e.message);
        throw e;
      }
      console.log(result.traces ? `Wrote ${result.traces} trace(s), ${result.toolCalls} tool call(s) to ${result.file}` : `No traces found in that window${opts.name || opts.tag || opts.env ? " with those filters" : ""}. Wrote an empty CSV (headers only) to ${result.file}`);
      if (result.traces >= max) console.log(dim(`Stopped at --max ${max}; narrow the window or raise --max for the rest.`));
    } catch (e) {
      await fail(e);
    }
  });

program
  .command("serve")
  .description("serve the agent over HTTP (POST /chat, GET /health), e.g. for a test harness")
  .option("--port <port>", "port (default 8787)", "8787")
  .option("--host <host>", "address to listen on (default 127.0.0.1; anything else needs PIONE_SERVER_TOKEN)", "127.0.0.1")
  .action(async (opts: { port: string; host: string }) => {
    try {
      const port = Number(opts.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`--port must be 0–65535, not ${opts.port}.`);
      loadEnv();
      const c = loadConfig();
      const token = process.env.PIONE_SERVER_TOKEN?.trim() || undefined;
      const systemPrompt = buildSystemPrompt(c);
      if (!tracingStarted) {
        tracingStarted = true;
        tracer = await initTracing(getTracingConfig());
      }
      console.log(dim(tracer.enabled ? "tracing: Langfuse on" : "tracing: off (set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY to enable)"));
      const trace = policyTrace(c.policy);
      const srv = await startServer({
        host: opts.host,
        port,
        ...(token ? { token } : {}),
        systemPrompt,
        canary: CANARY,
        makeSession: async (): Promise<ChatSession> => {
          const session = await createAgent(c, { session: "memory", ...(services ? { services } : {}) });
          return {
            async turn(text, signal, meta) {
              const onAbort = () => void session.abort();
              signal.addEventListener("abort", onAbort);
              const rec = recordTurn(session);
              try {
                await tracer.traceTurn(
                  session,
                  {
                    name: "http-chat",
                    userId: LOCAL_USER,
                    sessionId: meta.sessionId,
                    input: text,
                    tags: ["http", "shopping", ...trace.tags, ...meta.flags.map((f) => `guardrail:${f}`)],
                    model: c.model,
                    provider: c.provider,
                    metadata: { ...trace.metadata, ...(meta.flags.length ? { guardrailFlags: meta.flags.join(",") } : {}) },
                  },
                  () => session.prompt(text),
                );
              } catch (e) {
                const r = rec.finish();
                if (!r.error) r.error = String((e as Error)?.message ?? e);
                return r;
              } finally {
                signal.removeEventListener("abort", onAbort);
              }
              return rec.finish();
            },
            dispose: () => session.dispose(),
          };
        },
      });
      console.log(`pi-one listening on ${srv.url} (${policyBanner(c)}${token ? ", token required" : ""})`);
      console.log(dim("POST /chat {\"message\": \"…\", \"session_id\": \"optional\"} · GET /health · Ctrl-C stops"));
      const stop = async () => {
        await srv.close();
        await exit(EXIT.ok);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    } catch (e) {
      await fail(e);
    }
  });

program.parseAsync().catch(fail);
