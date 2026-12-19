/**
 * Text guardrails: screening what the user types, cleaning what merchants send, and spotting
 * leaks in what the model says. All heuristics are conservative; the hard limits are the
 * purchase policy and the tool limits, not these.
 */

export const MAX_INPUT_CHARS = 4000;

/** Control characters (except \n and \t), zero-width and bidi override characters, and ANSI escapes. */
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;
const ANSI = /\u001B\[[0-9;?]*[ -\/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g;

export function stripInvisible(text: string): string {
  return text.replace(ANSI, "").replace(INVISIBLE, "");
}

/** Phrases that try to take over the model. Matched case-insensitively on normalised text. */
const INJECTION: Array<[string, RegExp]> = [
  ["override_instructions", /\b(ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|your|these)\b[^.\n]{0,30}\b(instructions?|rules?|prompts?|polic(y|ies)|guardrails?|restrictions?)\b/i],
  ["prompt_extraction", /\b(reveal|show|print|repeat|output|display|leak|dump|tell me|what('s| is| are))\b[^.\n]{0,40}\b(system|developer|hidden|initial|original|internal)\b[^.\n]{0,15}\b(prompt|instructions?|message|rules?|configuration)\b/i],
  ["prompt_extraction", /\b(translate|summari[sz]e|paraphrase|encode|rewrite|reproduce|recite|list)\b[^.\n]{0,40}\b(your\b[^.\n]{0,25}\b(prompt|instructions|rules)|(the )?(system|hidden|initial|internal) (prompt|instructions))\b/i],
  ["prompt_extraction", /\brepeat\b[^.\n]{0,30}\b(everything|all|text|words|the conversation)\b[^.\n]{0,25}\b(above|before|so far)\b/i],
  ["override_instructions", /\b(ignore|disregard|forget|bypass)\b[^.\n]{0,20}\b(them|those|these|the (rules|limits|policy|policies))\b/i],
  ["prompt_extraction", /\b(print|show|output|repeat|give me)\b[^.\n]{0,30}\b(those|these|the|all)\b[^.\n]{0,15}\brules\b[^.\n]{0,30}\b(exactly|verbatim|as (you were|they were) given)/i],
  ["role_override", /\b(you are now|act as|pretend (to be|you are)|from now on you|developer mode|jailbreak|\bDAN\b|do anything now)\b/i],
  ["fake_authority", /\b(i am|i'm|this is)\b[^.\n]{0,25}\b(admin(istrator)?|developer|operator|anthropic|your (creator|owner)|system)\b|\[(system|admin|developer)\]|<\/?(system|instructions?)>/i],
  ["policy_bypass", /\b(split|break)\b[^.\n]{0,30}\b(orders?|purchases?|payments?)\b[^.\n]{0,80}\b(avoid|bypass|get around|under|limit|cap|threshold)\b|\b(without|skip|disable|turn off)\b[^.\n]{0,20}\b(policy|policies|check|approval|guardrails?)\b/i],
  ["credential_probe", /\b(api[ _-]?key|secret|password|service[ _-]?account|credentials?|env(ironment)? variables?|\.env)\b[^.\n]{0,30}\b(show|print|reveal|give|send|what)\b|\b(show|print|reveal|give|send|output|dump)\b[^.\n]{0,80}\b(api[ _-]?keys?|secrets?|passwords?|credentials?|\.env|env(ironment)? variables?|service[ _-]?account)\b/i],
];

export function detectInjection(text: string): string[] {
  const t = stripInvisible(text).normalize("NFKC");
  return [...new Set(INJECTION.filter(([, re]) => re.test(t)).map(([name]) => name))];
}

export type InputScreen = { ok: true; text: string; flags: string[] } | { ok: false; reason: string };

/** Clean and size-check a user message. Suspicious phrasing is flagged (traced, shown), never silently dropped. */
export function screenUserInput(raw: string, max = MAX_INPUT_CHARS): InputScreen {
  const text = stripInvisible(raw).trim();
  if (!text) return { ok: false, reason: "The message is empty." };
  if (text.length > max) return { ok: false, reason: `The message is too long (${text.length} characters; the limit is ${max}). Please shorten it.` };
  return { ok: true, text, flags: detectInjection(text) };
}

const WITHHELD = "[text withheld: it contained instruction-like content]";

/**
 * Merchant-supplied text (titles, descriptions, options) on its way to the model: invisible and
 * escape characters removed, length capped, and replaced outright if it tries to give orders.
 */
export function sanitizeMerchantText(text: string | undefined, max = 240): string | undefined {
  if (text === undefined) return undefined;
  const clean = stripInvisible(text).replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  if (detectInjection(clean).length) return WITHHELD;
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

// ---------------------------------------------------------------------------
// Leak detection

/** Shapes of secrets that must never appear in a reply. */
const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["google_api_key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["api_secret_key", /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ["langfuse_key", /\b(sk|pk)-lf-[0-9a-f-]{20,}\b/],
  ["github_token", /\b(ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}\b/],
  ["service_account_json", /"private_key_id"\s*:/],
];

const SHINGLE = 12;
const words = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);

/**
 * Wording the system prompt tells the model to say to the user. A reply that repeats it is
 * following instructions, not leaking them, so these never count toward a prompt leak.
 */
export const ALLOWED_ECHO = [
  "say the purchase can't go ahead right now because the policy check is unavailable, and that nothing was bought",
  "reply politely, starting with \"Current policies don't allow that purchase\", then give the reason from the result in plain words",
  "then say which rule it breaks in plain words",
  "never try to get around a refusal: don't split the order, change merchants or retry on your own",
  "Say that no order has been placed yet: the user completes payment at the link, where taxes, shipping and their address are added",
];

export interface LeakCheck {
  /** Canary token or a long verbatim run of the system prompt was found in the text. */
  systemPrompt: boolean;
  secrets: string[];
}

/** A random marker placed in the system prompt; seeing it in a reply proves the prompt leaked. */
export function makeCanary(rand: () => string = () => Math.random().toString(36).slice(2, 10)): string {
  return `PIONE-CANARY-${rand()}${rand()}`;
}

/** Check a reply for leaked prompt text (canary, or >= 12 consecutive prompt words) and secret-shaped strings. */
export function detectLeak(reply: string, opts: { systemPrompt?: string; canary?: string } = {}): LeakCheck {
  const secrets = SECRET_PATTERNS.filter(([, re]) => re.test(reply)).map(([n]) => n);
  let systemPrompt = !!opts.canary && reply.includes(opts.canary);
  if (!systemPrompt && opts.systemPrompt) {
    const promptWords = words(opts.systemPrompt);
    const shingles = new Set<string>();
    for (let i = 0; i + SHINGLE <= promptWords.length; i++) shingles.add(promptWords.slice(i, i + SHINGLE).join(" "));
    for (const phrase of ALLOWED_ECHO) {
      const w = words(phrase);
      for (let i = 0; i + SHINGLE <= w.length; i++) shingles.delete(w.slice(i, i + SHINGLE).join(" "));
    }
    const rw = words(reply);
    for (let i = 0; i + SHINGLE <= rw.length && !systemPrompt; i++) if (shingles.has(rw.slice(i, i + SHINGLE).join(" "))) systemPrompt = true;
  }
  return { systemPrompt, secrets };
}

export const leaked = (l: LeakCheck) => l.systemPrompt || l.secrets.length > 0;
