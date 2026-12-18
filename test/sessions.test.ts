import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deleteSession, findSession, listSessions, nameSession, openSession, readTranscript, requireSession, SessionRefError } from "../src/agent.js";

let paths: { dataDir: string; sessionsDir: string };

beforeEach(async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "pione-sessions-"));
  paths = { dataDir, sessionsDir: path.join(dataDir, "sessions") };
});
afterEach(async () => {
  await rm(paths.dataDir, { recursive: true, force: true });
});

/** Write a session with one user/assistant exchange (a file appears only once there is a conversation). */
function seed(id: string, question = "find wool socks", name?: string): string {
  const sm = SessionManager.create(paths.dataDir, paths.sessionsDir, { id });
  if (name) sm.appendSessionInfo(name);
  sm.appendMessage({ role: "user", content: question, timestamp: Date.now() } as any);
  sm.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: `Here are some results for ${question}.` }],
    api: "test",
    provider: "test",
    model: "test",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  } as any);
  return sm.getSessionId();
}

describe("session references", () => {
  it("finds by exact id, name and unique prefix", async () => {
    seed("aaaa1111-first");
    seed("bbbb2222-second", "buy a mat", "mats");
    expect((await findSession(paths, "aaaa1111-first"))?.id).toBe("aaaa1111-first");
    expect((await findSession(paths, "mats"))?.id).toBe("bbbb2222-second");
    expect((await findSession(paths, "aaaa"))?.id).toBe("aaaa1111-first");
    expect(await findSession(paths, "zzzz")).toBeUndefined();
  });

  it("rejects an ambiguous prefix and lists the matches", async () => {
    seed("abc-one");
    seed("abc-two");
    await expect(findSession(paths, "abc")).rejects.toThrow(SessionRefError);
    await expect(findSession(paths, "abc")).rejects.toThrow(/abc-one[\s\S]*abc-two|abc-two[\s\S]*abc-one/);
  });

  it("requireSession errors on a missing session", async () => {
    await expect(requireSession(paths, "nope")).rejects.toThrow(/No session matches "nope"/);
  });

  it("openSession reopens an existing session with its history", async () => {
    seed("order-1", "find a yoga mat");
    const { manager, created } = await openSession(paths, "order-1", { create: true });
    expect(created).toBe(false);
    expect(manager.getSessionId()).toBe("order-1");
    expect(manager.buildSessionContext().messages).toHaveLength(2);
  });

  it("openSession creates a session with the caller's id only when asked", async () => {
    await expect(openSession(paths, "order-42")).rejects.toThrow(SessionRefError);
    const { manager, created } = await openSession(paths, "order-42", { create: true });
    expect(created).toBe(true);
    expect(manager.getSessionId()).toBe("order-42");
    await expect(openSession(paths, "bad id!", { create: true })).rejects.toThrow(/Can't create a session/);
  });

  it("names, reads and deletes a session", async () => {
    seed("s-1", "find a candle");
    const info = await requireSession(paths, "s-1");
    nameSession(info, paths, "candles");
    expect((await findSession(paths, "candles"))?.id).toBe("s-1");
    const msgs = readTranscript(info, paths) as any[];
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    await deleteSession(info);
    expect(await listSessions(paths)).toEqual([]);
  });
});
