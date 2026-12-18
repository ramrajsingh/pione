import { Type } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";

/** String enum emitted as `{ type: "string", enum: [...] }`, which Gemini handles better than anyOf-of-consts. */
export function StringEnum<const T extends readonly string[]>(values: T, opts: { description?: string } = {}) {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...opts });
}

export function ok<D = undefined>(text: string, details?: D): AgentToolResult<D | undefined> {
  return { content: [{ type: "text", text }], details };
}

/**
 * Run a tool body and wrap its text (and optional structured details for UIs and traces).
 * Thrown errors become tool errors the model sees and can react to.
 */
export async function guard<D>(fn: () => Promise<string | { text: string; details: D }>): Promise<AgentToolResult<D | undefined>> {
  const r = await fn();
  return typeof r === "string" ? ok(r) : ok(r.text, r.details);
}
