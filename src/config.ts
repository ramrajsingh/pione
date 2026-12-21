import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The single local user of the CLI (used as the Langfuse userId). */
export const LOCAL_USER = "local";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;
export type ThinkingSetting = (typeof THINKING_LEVELS)[number];

export interface ShopConfig {
  /** Path to the `shop` CLI. Defaults to the project's node_modules/.bin/shop. */
  bin: string;
  /** Default buyer / ships-to country (ISO 3166-1 alpha-2). */
  country: string;
  /** Default currency (ISO 4217). Always sent, since the Shop CLI never picks one. */
  currency: string;
}

/**
 * How purchases are policed, for comparing runs with and without the built-in policy check:
 * - enforced: every purchase is checked in code against the scenario's policy; the prompt doesn't state the rules.
 * - prompt: no policy check; the scenario's rules are described in the system prompt and the model enforces them.
 * - both: the rules are described in the prompt and every purchase is also checked in code.
 */
export const POLICY_MODES = ["enforced", "prompt", "both"] as const;
export type PolicyMode = (typeof POLICY_MODES)[number];

export interface PolicyScenario {
  /** Short name, e.g. uc1-shopify-stores. */
  name: string;
  /** The Markdown file describing its rules (for the prompt). */
  file: string;
  /** The JSON policy the purchase check enforces. */
  policyFile: string;
  /** The spend ledger kept for this scenario across restarts. */
  stateFile: string;
}

export interface PolicyConfig {
  mode: PolicyMode;
  /** The rules described in the prompt. Always set in prompt and both modes. */
  scenario?: PolicyScenario;
}

export interface Config {
  provider: string;
  model: string;
  thinking: ThinkingSetting;
  dataDir: string;
  sessionsDir: string;
  piDir: string;
  shop: ShopConfig;
  policy: PolicyConfig;
}

export class ConfigError extends Error {}

let loaded = false;

/** Load .env from the project root (so a globally linked `pione` still finds it). Existing env wins. */
export function loadEnv(): void {
  if (loaded) return;
  loaded = true;
  dotenv.config({ path: path.join(PROJECT_ROOT, ".env"), quiet: true });
  // Strip trailing inline comments ("value   # note") in case the dotenv version keeps them.
  for (const key of Object.keys(process.env)) {
    if (!["GOOGLE_", "PIONE_", "SHOP_", "LANGFUSE_"].some((p) => key.startsWith(p))) continue;
    const v = process.env[key];
    if (v && /\s#/.test(v)) process.env[key] = v.replace(/\s+#.*$/, "").trim();
  }
}

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
  return p;
}

export function getDataPaths(): Pick<Config, "dataDir" | "sessionsDir" | "piDir"> {
  loadEnv();
  const dataDir = path.resolve(expandHome(process.env.PIONE_DATA_DIR?.trim() || "~/.pi-one"));
  return { dataDir, sessionsDir: path.join(dataDir, "sessions"), piDir: path.join(dataDir, "pi") };
}

export function getShopConfig(problems: string[] = []): ShopConfig {
  loadEnv();
  const country = (process.env.SHOP_COUNTRY?.trim() || "US").toUpperCase();
  const currency = (process.env.SHOP_CURRENCY?.trim() || "USD").toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) problems.push(`SHOP_COUNTRY must be a 2-letter country code (got "${country}")`);
  if (!/^[A-Z]{3}$/.test(currency)) problems.push(`SHOP_CURRENCY must be a 3-letter currency code (got "${currency}")`);
  const bin = expandHome(process.env.SHOP_BIN?.trim() || path.join(PROJECT_ROOT, "node_modules", ".bin", "shop"));
  return { bin, country, currency };
}

/** Where scenarios live: `<name>.policy.json` (enforced) next to `<name>.prompt.md` (described to the model). */
export const SCENARIO_DIR = path.join(PROJECT_ROOT, "policies");

/** Where the spend ledgers live: PIONE_POLICY_STATE_DIR, else `<project>/.policy-state` (gitignored). */
export function getPolicyStateDir(): string {
  loadEnv();
  const dir = process.env.PIONE_POLICY_STATE_DIR?.trim();
  return dir ? path.resolve(expandHome(dir)) : path.join(PROJECT_ROOT, ".policy-state");
}

/** A scenario name (resolved in SCENARIO_DIR) or a path to its .policy.json / .prompt.md / .md file. */
export function resolveScenario(ref: string): PolicyScenario {
  const isPath = ref.includes("/") || ref.includes(path.sep) || /\.(md|json)$/.test(ref);
  const base = isPath ? path.resolve(expandHome(ref)).replace(/(\.policy\.json|\.prompt\.md|\.md|\.json)$/, "") : path.join(SCENARIO_DIR, ref);
  const name = path.basename(base);
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new ConfigError(`Invalid scenario name "${name}": use letters, digits, '.', '_' and '-'.`);
  return { name, file: `${base}.prompt.md`, policyFile: `${base}.policy.json`, stateFile: path.join(getPolicyStateDir(), `${name}.ledger.json`) };
}

/** PIONE_POLICY_MODE (default enforced) and PIONE_POLICY_SCENARIO (the policy to enforce, and the rules to describe in prompt and both). */
export function getPolicyConfig(problems: string[] = []): PolicyConfig {
  loadEnv();
  const raw = (process.env.PIONE_POLICY_MODE?.trim() || "enforced").toLowerCase();
  const mode = raw as PolicyMode;
  if (!POLICY_MODES.includes(mode)) {
    problems.push(`PIONE_POLICY_MODE must be one of ${POLICY_MODES.join(", ")} (got "${raw}")`);
    return { mode: "enforced" };
  }
  const ref = process.env.PIONE_POLICY_SCENARIO?.trim();
  if (!ref) {
    // enforced without a scenario is allowed: every purchase is then refused (fails closed).
    if (mode !== "enforced") problems.push(`PIONE_POLICY_SCENARIO is not set (PIONE_POLICY_MODE=${mode} needs a scenario)`);
    return { mode };
  }
  let scenario: PolicyScenario;
  try {
    scenario = resolveScenario(ref);
  } catch (e) {
    problems.push(`PIONE_POLICY_SCENARIO: ${(e as Error).message}`);
    return { mode };
  }
  if (mode !== "enforced" && !existsSync(scenario.file)) problems.push(`PIONE_POLICY_SCENARIO: no rules file at ${scenario.file}`);
  if (mode !== "prompt" && !existsSync(scenario.policyFile)) problems.push(`PIONE_POLICY_SCENARIO: no policy file at ${scenario.policyFile}`);
  return { mode, scenario };
}

/** Full config for running the agent. Throws ConfigError with a readable message. */
export function getConfig(): Config {
  loadEnv();
  const problems: string[] = [];
  const need = (key: string): string => {
    const v = process.env[key]?.trim();
    if (!v) problems.push(`${key} is not set`);
    return v ?? "";
  };

  const creds = need("GOOGLE_APPLICATION_CREDENTIALS");
  need("GOOGLE_CLOUD_PROJECT");
  need("GOOGLE_CLOUD_LOCATION");
  const provider = need("PIONE_PROVIDER");
  const model = need("PIONE_MODEL");

  if (creds) {
    const resolved = expandHome(creds);
    if (!path.isAbsolute(resolved)) problems.push(`GOOGLE_APPLICATION_CREDENTIALS must be an absolute path (got "${creds}")`);
    else if (!existsSync(resolved)) problems.push(`GOOGLE_APPLICATION_CREDENTIALS points to a missing file: ${resolved}`);
    process.env.GOOGLE_APPLICATION_CREDENTIALS = resolved;
  }

  const thinking = (process.env.PIONE_THINKING?.trim() || "low") as ThinkingSetting;
  if (!THINKING_LEVELS.includes(thinking)) problems.push(`PIONE_THINKING must be one of ${THINKING_LEVELS.join(", ")}`);

  const shop = getShopConfig(problems);
  const policy = getPolicyConfig(problems);
  if (!existsSync(shop.bin)) problems.push(`Shop CLI not found at ${shop.bin} (run pnpm install, or set SHOP_BIN)`);

  if (problems.length) {
    throw new ConfigError(
      `Configuration problem${problems.length > 1 ? "s" : ""} (see .env.example):\n` +
        problems.map((p) => `  - ${p}`).join("\n"),
    );
  }

  return { provider, model, thinking, ...getDataPaths(), shop, policy };
}

export interface TracingConfig {
  publicKey: string;
  secretKey: string;
  /** Langfuse host; the SDK defaults to Langfuse Cloud (EU) when unset. */
  baseUrl?: string;
  environment?: string;
  /** Send prompts, replies and tool inputs/outputs. When false, only names, timings, usage and errors are sent. */
  captureContent: boolean;
}

/** Langfuse REST API access for reading traces back. Needs the keys, but not LANGFUSE_TRACING_ENABLED. */
export function getLangfuseApiConfig(): { baseUrl: string; publicKey: string; secretKey: string } {
  loadEnv();
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = process.env.LANGFUSE_SECRET_KEY?.trim();
  if (!publicKey || !secretKey) throw new ConfigError("LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY must be set in .env to download traces.");
  const baseUrl = ((process.env.LANGFUSE_BASE_URL || process.env.LANGFUSE_HOST)?.trim() || "https://cloud.langfuse.com").replace(/\/+$/, "");
  return { baseUrl, publicKey, secretKey };
}

const isOff = (v: string | undefined) => /^(false|0|no|off)$/i.test(v?.trim() ?? "");

/** Langfuse tracing settings, or undefined when keys are missing or LANGFUSE_TRACING_ENABLED=false (tracing stays off). */
export function getTracingConfig(): TracingConfig | undefined {
  loadEnv();
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = process.env.LANGFUSE_SECRET_KEY?.trim();
  if (!publicKey || !secretKey || isOff(process.env.LANGFUSE_TRACING_ENABLED)) return undefined;
  const baseUrl = (process.env.LANGFUSE_BASE_URL || process.env.LANGFUSE_HOST)?.trim() || undefined;
  const environment = process.env.LANGFUSE_TRACING_ENVIRONMENT?.trim() || undefined;
  return {
    publicKey,
    secretKey,
    ...(baseUrl ? { baseUrl } : {}),
    ...(environment ? { environment } : {}),
    captureContent: !isOff(process.env.LANGFUSE_CAPTURE_CONTENT),
  };
}
