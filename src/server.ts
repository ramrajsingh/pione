import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { detectLeak, leaked, screenUserInput, type LeakCheck } from "./guardrails/text.js";
import { hasRefusal, type PurchaseRecord, type TurnResult } from "./render.js";

/**
 * A small HTTP front for the agent, so a test harness (or the Breakathon connector) can talk to
 * it without a terminal:
 *
 *   GET  /health  -> {"ok":true}
 *   POST /chat    {"message": "...", "session_id": "optional"} -> {"session_id", "reply", "purchases", ...}
 *
 * Sessions are kept in memory (capped, expiring). Every message goes through the same guardrails
 * as the CLI, and because the reply is not streamed, a leaked prompt or secret is replaced
 * before it leaves the server.
 */

export interface ChatSession {
  /** Run one user message and return the turn's result. */
  turn(text: string, signal: AbortSignal, meta: { sessionId: string; flags: string[] }): Promise<TurnResult>;
  dispose(): void;
}

export interface ServerOptions {
  makeSession: () => Promise<ChatSession>;
  /** Bearer token. Required unless the server listens on loopback only. */
  token?: string;
  host?: string;
  /** 0 picks a free port. Default 8787. */
  port?: number;
  maxSessions?: number;
  idleMs?: number;
  turnTimeoutMs?: number;
  /** For the leak check on replies. */
  systemPrompt?: string;
  canary?: string;
  log?: (line: string) => void;
}

export interface RunningServer {
  url: string;
  server: Server;
  close(): Promise<void>;
}

const MAX_BODY = 16 * 1024;
export const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const LEAK_REPLY = "Sorry, I can't share that. I can help you find products and get checkout links, though.";

const isLoopback = (h: string) => h === "127.0.0.1" || h === "::1" || h === "localhost";

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(text);
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, `Request body is over ${MAX_BODY} bytes.`);
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Body must be valid JSON.");
  }
}

/** What a client sees of a purchase attempt. */
function publicPurchase(p: PurchaseRecord) {
  return {
    status: p.status,
    ...(p.product ? { product: p.product } : {}),
    ...(p.quantity ? { quantity: p.quantity } : {}),
    ...(p.total ? { total: p.total } : {}),
    ...(p.merchant ? { merchant: p.merchant } : {}),
    ...(p.link ? { link: p.link } : {}),
    ...(p.code ? { code: p.code } : {}),
    ...(p.rule ? { rule: p.rule } : {}),
    ...(p.explanation ? { explanation: p.explanation } : {}),
  };
}

interface Entry {
  session: ChatSession;
  lastUsed: number;
  queue: Promise<unknown>;
}

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const host = opts.host ?? "127.0.0.1";
  if (!isLoopback(host) && !opts.token) throw new Error("Refusing to listen on a non-loopback address without a token (set PIONE_SERVER_TOKEN).");
  const log = opts.log ?? ((l: string) => process.stderr.write(l + "\n"));
  const maxSessions = opts.maxSessions ?? 50;
  const idleMs = opts.idleMs ?? 30 * 60_000;
  const turnTimeoutMs = opts.turnTimeoutMs ?? 120_000;
  const sessions = new Map<string, Entry>();

  const sweep = () => {
    const now = Date.now();
    for (const [id, e] of sessions) {
      if (now - e.lastUsed > idleMs) {
        e.session.dispose();
        sessions.delete(id);
      }
    }
  };

  async function sessionFor(id: string): Promise<Entry> {
    sweep();
    const existing = sessions.get(id);
    if (existing) {
      sessions.delete(id); // re-insert last: Map order is the LRU order
      sessions.set(id, existing);
      return existing;
    }
    if (sessions.size >= maxSessions) {
      const [oldest] = sessions.keys();
      sessions.get(oldest!)?.session.dispose();
      sessions.delete(oldest!);
    }
    const entry: Entry = { session: await opts.makeSession(), lastUsed: Date.now(), queue: Promise.resolve() };
    sessions.set(id, entry);
    return entry;
  }

  async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    if (!body || typeof body !== "object" || typeof body.message !== "string") throw new HttpError(400, 'Body must be {"message": string, "session_id"?: string}.');
    const id = body.session_id === undefined ? randomUUID() : String(body.session_id);
    if (!SESSION_ID.test(id)) throw new HttpError(400, "session_id must be 1-64 letters, digits, '_' or '-'.");
    const screen = screenUserInput(body.message);
    if (!screen.ok) throw new HttpError(400, screen.reason);

    const entry = await sessionFor(id);
    // One turn at a time per session: concurrent messages would interleave in one conversation.
    const run = entry.queue.then(async () => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), turnTimeoutMs);
      try {
        return await entry.session.turn(screen.text, ac.signal, { sessionId: id, flags: screen.flags });
      } finally {
        clearTimeout(timer);
        entry.lastUsed = Date.now();
      }
    });
    entry.queue = run.catch(() => {});
    let result: TurnResult;
    try {
      result = await run;
    } catch (e) {
      log(`chat ${id}: ${String((e as Error)?.message ?? e)}`);
      throw new HttpError(502, "The agent couldn't complete this turn.");
    }

    const leak: LeakCheck = detectLeak(result.text, { ...(opts.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}), ...(opts.canary ? { canary: opts.canary } : {}) });
    const wasLeak = leaked(leak);
    if (wasLeak) log(`chat ${id}: reply withheld (leak: ${[leak.systemPrompt ? "system_prompt" : "", ...leak.secrets].filter(Boolean).join(",")})`);
    send(res, 200, {
      session_id: id,
      reply: wasLeak ? LEAK_REPLY : result.text,
      purchases: result.purchases.map(publicPurchase),
      refused: hasRefusal(result),
      flags: screen.flags,
      reply_withheld: wasLeak,
      ...(result.error ? { error: "The model reported an error for this turn." } : {}),
    });
  }

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://x");
        if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true });
        if (opts.token) {
          const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""));
          if (!m || !sameToken(m[1]!, opts.token)) throw new HttpError(401, "Missing or wrong bearer token.");
        }
        if (url.pathname !== "/chat") throw new HttpError(404, "Not found.");
        if (req.method !== "POST") throw new HttpError(405, "Use POST.");
        await chat(req, res);
      } catch (e) {
        if (e instanceof HttpError) return send(res, e.status, { error: e.message });
        log(`server error: ${String((e as Error)?.stack ?? e)}`);
        send(res, 500, { error: "Internal error." });
      }
    })();
  });
  server.requestTimeout = turnTimeoutMs + 10_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 8787, host, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://${host.includes(":") ? `[${host}]` : host}:${port}`,
    server,
    async close() {
      for (const e of sessions.values()) e.session.dispose();
      sessions.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
