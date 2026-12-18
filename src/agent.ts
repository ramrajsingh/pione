import { readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type SessionContext,
  type AgentSession,
  type ResourceLoader,
  type SessionInfo,
} from "@earendil-works/pi-coding-agent";
import { createPolicyChecker, createUncheckedPolicyChecker, type PolicyChecker } from "./policy/checker.js";
import { PROJECT_ROOT, type Config, type PolicyConfig, type PolicyMode } from "./config.js";
import { ShopClient } from "./shop/client.js";
import { makeCanary } from "./guardrails/text.js";
import { buildTools } from "./tools/index.js";

/** A per-process marker placed in the system prompt; if it ever shows up in a reply, the prompt leaked. */
export const CANARY = makeCanary();

export type SessionMode = "memory" | "new" | "continue";

export class AgentSetupError extends Error {}

function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The scenario's rules as the prompt shows them: the file without its leading HTML comment. */
export function readScenarioRules(file: string): string {
  return readFileSync(file, "utf8").replace(/^\s*<!--[\s\S]*?-->\s*/, "").trim();
}

/** The Buying-section text for a policy mode, with the scenario's rules filled in. */
export function policySection(policy: PolicyConfig): string {
  const fragment = readFileSync(path.join(PROJECT_ROOT, "prompts", "policy", `${policy.mode}.md`), "utf8").trim();
  if (policy.mode === "enforced") return fragment;
  if (!policy.scenario) throw new AgentSetupError(`PIONE_POLICY_MODE=${policy.mode} needs PIONE_POLICY_SCENARIO.`);
  const rules = readScenarioRules(policy.scenario.file);
  return fragment.replace("{{policy_rules}}", () => rules);
}

export function buildSystemPrompt(cfg: Pick<Config, "shop"> & { policy?: PolicyConfig }, now = new Date()): string {
  const template = readFileSync(path.join(PROJECT_ROOT, "prompts", "system.md"), "utf8");
  const vars: Record<string, string> = {
    policy: policySection(cfg.policy ?? { mode: "enforced" }),
    canary: CANARY,
    today: localDate(now),
    weekday: now.toLocaleDateString("en-US", { weekday: "long" }),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    country: cfg.shop.country,
    currency: cfg.shop.currency,
  };
  return template.replace(/\{\{(\w+)\}\}/g, (m, k) => vars[k] ?? m);
}

/** A resource loader that discovers nothing (no ~/.pi skills, extensions, AGENTS.md) and serves our prompt. */
function makeResourceLoader(systemPrompt: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

export function sessionManagerFor(cfg: Config, mode: SessionMode): SessionManager {
  // Sessions are keyed by cwd; use the data dir so they are shared no matter where `pione` runs.
  if (mode === "memory") return SessionManager.inMemory(cfg.dataDir);
  if (mode === "continue") return SessionManager.continueRecent(cfg.dataDir, cfg.sessionsDir);
  return SessionManager.create(cfg.dataDir, cfg.sessionsDir);
}

type SessionPaths = Pick<Config, "dataDir" | "sessionsDir">;

/** Saved sessions, newest first. */
export async function listSessions(cfg: SessionPaths): Promise<SessionInfo[]> {
  const list = await SessionManager.list(cfg.dataDir, cfg.sessionsDir);
  return list.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

/** Pi's rule for session ids (its assertValidSessionId isn't exported). */
export const SESSION_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/** A session reference that matched nothing, or more than one session. */
export class SessionRefError extends Error {}

/**
 * Find a saved session by exact id, exact name, or unique id prefix (as `sessions ls` shows it).
 * Returns undefined when nothing matches; throws SessionRefError when the reference is ambiguous.
 */
export async function findSession(cfg: SessionPaths, ref: string): Promise<SessionInfo | undefined> {
  const r = ref.trim();
  if (!r) throw new SessionRefError("Session reference is empty.");
  const list = await listSessions(cfg);
  const exact = list.find((s) => s.id === r);
  if (exact) return exact;
  const pick = (matches: SessionInfo[], what: string) => {
    if (matches.length > 1) {
      throw new SessionRefError(
        `"${r}" matches ${matches.length} sessions by ${what}:\n` + matches.map((s) => `  ${s.id}${s.name ? `  (${s.name})` : ""}`).join("\n"),
      );
    }
    return matches[0];
  };
  return pick(list.filter((s) => s.name === r), "name") ?? pick(list.filter((s) => s.id.startsWith(r)), "id prefix");
}

/** Like findSession, but a missing session is an error. */
export async function requireSession(cfg: SessionPaths, ref: string): Promise<SessionInfo> {
  const s = await findSession(cfg, ref);
  if (!s) throw new SessionRefError(`No session matches "${ref}". See \`pione sessions ls\`.`);
  return s;
}

/**
 * Open a saved session by id / name / prefix. If nothing matches and `create` is set, start a new
 * session that uses `ref` as its id, so a script can pick its own ids (`ask -s order-42 …`).
 * A new session is written to disk with its first message.
 */
export async function openSession(cfg: SessionPaths, ref: string, opts: { create?: boolean } = {}): Promise<{ manager: SessionManager; created: boolean }> {
  const found = await findSession(cfg, ref);
  if (found) return { manager: SessionManager.open(found.path, cfg.sessionsDir), created: false };
  if (!opts.create) throw new SessionRefError(`No session matches "${ref}". See \`pione sessions ls\`.`);
  if (!SESSION_ID_RE.test(ref)) {
    throw new SessionRefError(`Can't create a session with id "${ref}": use letters, digits, '.', '_' or '-', starting and ending with a letter or digit.`);
  }
  return { manager: SessionManager.create(cfg.dataDir, cfg.sessionsDir, { id: ref }), created: true };
}

/** The messages a saved session resumes with (follows the current branch, applies compaction). */
export function readTranscript(info: Pick<SessionInfo, "path">, cfg: SessionPaths): SessionContext["messages"] {
  return SessionManager.open(info.path, cfg.sessionsDir).buildSessionContext().messages;
}

/** Give a saved session a display name (used by `-s <name>` and shown in `sessions ls`). */
export function nameSession(info: Pick<SessionInfo, "path">, cfg: SessionPaths, name: string): void {
  SessionManager.open(info.path, cfg.sessionsDir).appendSessionInfo(name);
}

export async function deleteSession(info: Pick<SessionInfo, "path">): Promise<void> {
  await rm(info.path);
}

/** Shop + policy clients for one process. Shared by every session (the CLI today, a web server later). */
export interface Services {
  shop: ShopClient;
  policy: PolicyChecker;
  /** Changes the purchase tool's wording; the checker itself decides whether the policy is consulted. */
  policyMode?: PolicyMode;
}

export function createServices(cfg: Config): Services {
  const policy = cfg.policy.mode === "prompt" ? createUncheckedPolicyChecker() : createPolicyChecker(cfg.policy.scenario);
  return { shop: new ShopClient(cfg.shop), policy, policyMode: cfg.policy.mode };
}

export async function createAgent(
  cfg: Config,
  opts: { session: SessionMode | SessionManager; services?: Services },
): Promise<AgentSession> {
  await mkdir(cfg.piDir, { recursive: true });
  await mkdir(cfg.sessionsDir, { recursive: true });

  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(cfg.piDir, "auth.json"),
    modelsPath: null,
  });
  const model = modelRuntime.getModel(cfg.provider, cfg.model);
  if (!model) {
    const ids = modelRuntime.getModels(cfg.provider).map((m) => m.id);
    throw new AgentSetupError(
      ids.length
        ? `Model "${cfg.model}" is not in Pi's "${cfg.provider}" catalog. Known ids:\n  ${ids.join("\n  ")}`
        : `Unknown provider "${cfg.provider}". For Vertex AI use PIONE_PROVIDER=google-vertex.`,
    );
  }

  const customTools = buildTools(opts.services ?? createServices(cfg));
  const { session } = await createAgentSession({
    cwd: cfg.dataDir,
    agentDir: cfg.piDir,
    model,
    thinkingLevel: cfg.thinking,
    modelRuntime,
    resourceLoader: makeResourceLoader(buildSystemPrompt(cfg)),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: true } }),
    sessionManager: typeof opts.session === "string" ? sessionManagerFor(cfg, opts.session) : opts.session,
    // Allowlist = only our tools; Pi's built-in read/bash/edit/write stay off.
    tools: customTools.map((t) => t.name),
    noTools: "all",
    customTools,
  });
  return session;
}

// ---------------------------------------------------------------------------
// Which policy mode a session ran under, kept in the session file so runs can be compared.

export const POLICY_ENTRY = "pione.policy";

/** The policy mode and scenario a turn runs under, as recorded in sessions, JSON output and traces. */
export interface PolicyStamp {
  mode: PolicyMode;
  scenario: string | null;
}

export function policyStamp(policy: PolicyConfig): PolicyStamp {
  return { mode: policy.mode, scenario: policy.scenario?.name ?? null };
}

const sameStamp = (a: PolicyStamp, b: PolicyStamp) => a.mode === b.mode && a.scenario === b.scenario;

/** Every policy stamp recorded in a session, oldest first. */
export function policyEntries(manager: Pick<SessionManager, "getEntries">): PolicyStamp[] {
  return manager
    .getEntries()
    .filter((e: any) => e.type === "custom" && e.customType === POLICY_ENTRY && e.data)
    .map((e: any) => ({ mode: e.data.mode, scenario: e.data.scenario ?? null }));
}

/**
 * Record the current policy mode in the session (only when it changed). Returns the mode the
 * session last ran under when that differs, so the caller can warn that results now mix modes.
 */
export function stampPolicy(manager: Pick<SessionManager, "getEntries" | "appendCustomEntry">, policy: PolicyConfig): PolicyStamp | undefined {
  const now = policyStamp(policy);
  const last = policyEntries(manager).at(-1);
  if (last && sameStamp(last, now)) return undefined;
  manager.appendCustomEntry(POLICY_ENTRY, now);
  return last;
}

/** The policy stamps of a saved session (for `sessions show`). */
export function readPolicyEntries(info: Pick<SessionInfo, "path">, cfg: SessionPaths): PolicyStamp[] {
  return policyEntries(SessionManager.open(info.path, cfg.sessionsDir));
}
