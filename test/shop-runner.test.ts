import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { execRunner, parseEnvelope, ShopError } from "../src/shop/client.js";

const dir = mkdtempSync(path.join(tmpdir(), "pione-fake-shop-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A fake `shop` executable: a Node script that gets the CLI args. */
function fakeCli(name: string, body: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

describe("execRunner", () => {
  it("keeps the whole envelope when the CLI exits right after a large write", async () => {
    // Like the real Shop CLI: one big write, then process.exit(). Through a pipe, everything
    // past the pipe buffer (~64 KB) used to be lost.
    const bin = fakeCli(
      "big",
      `const products = Array.from({ length: 400 }, (_, i) => ({ id: "p" + i, title: "Wool socks ".repeat(40) + i }));
       process.stdout.write(JSON.stringify({ ok: true, v: 1, data: { products, args: process.argv.slice(2) } }));
       process.exit(0);`,
    );
    const out = await execRunner(bin)(["search", "--query", "wool socks"]);
    expect(out.length).toBeGreaterThan(150_000);
    const data = parseEnvelope(out);
    expect(data.products).toHaveLength(400);
    expect(data.args).toEqual(["search", "--query", "wool socks", "--format", "json"]);
  });

  it("returns the error envelope a failing command prints", async () => {
    const bin = fakeCli(
      "fails",
      `process.stdout.write(JSON.stringify({ ok: false, error: { code: "not_found", message: "no such variant" } }));
       process.exit(2);`,
    );
    const out = await execRunner(bin)(["catalog", "get", "x"]);
    expect(() => parseEnvelope(out)).toThrow(expect.objectContaining({ code: "not_found" }));
  });

  it("reports stderr when a command fails without output", async () => {
    const bin = fakeCli("crashes", `process.stderr.write("boom: bad flag"); process.exit(1);`);
    await expect(execRunner(bin)(["search"])).rejects.toMatchObject({ code: "cli_failed", message: expect.stringContaining("boom: bad flag") });
  });

  it("reports a missing CLI", async () => {
    await expect(execRunner(path.join(dir, "nope"))(["search"])).rejects.toMatchObject({ code: "cli_missing" });
  });

  it("times out a hung CLI", async () => {
    const bin = fakeCli("hangs", `setTimeout(() => {}, 60_000);`);
    const err = await execRunner(bin, 300)(["search"]).catch((e) => e);
    expect(err).toBeInstanceOf(ShopError);
    expect(err).toMatchObject({ code: "timeout", retryable: true });
  });
});
