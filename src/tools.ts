/**
 * Novaterra Ventures LLC — harness-worker
 * Built-in tools the harness loop can call. Each tool is a pure function
 * plus a typed JSON schema; `rail_invoke` bridges to the capability rail
 * Worker when RAIL_URL is configured.
 */

import type { Env, ToolDef } from "./env";

export const TOOL_DEFS: ToolDef[] = [
  {
    name: "text_stats",
    description: "Count characters, words and lines in a text.",
    parameters: {
      type: "object",
      properties: { text: { type: "string", description: "Text to measure" } },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "word_count",
    description: "Count the words in a text.",
    parameters: {
      type: "object",
      properties: { text: { type: "string", description: "Text to measure" } },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "echo",
    description: "Return the given text unchanged.",
    parameters: {
      type: "object",
      properties: { text: { type: "string", description: "Text to echo" } },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "now",
    description: "Return the current UTC time as an ISO string.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "rail_invoke",
    description: "Invoke a capability on the rabbit capability rail and return its result.",
    parameters: {
      type: "object",
      properties: {
        rabbit: { type: "string", description: "Rabbit handle, e.g. @blood" },
        capability: { type: "string", description: "Capability name, e.g. text.stats" },
        args: { type: "object", description: "Arguments for the capability" },
      },
      required: ["rabbit", "capability"],
      additionalProperties: false,
    },
  },
];

export async function executeTool(
  env: Env,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case "text_stats": {
      const text = String(args.text ?? "");
      const words = text.trim() ? text.trim().split(/\s+/).length : 0;
      return { chars: text.length, words, lines: text === "" ? 0 : text.split("\n").length };
    }
    case "word_count": {
      const text = String(args.text ?? "");
      return { words: text.trim() ? text.trim().split(/\s+/).length : 0 };
    }
    case "echo":
      return { text: String(args.text ?? "") };
    case "now":
      return { iso: new Date().toISOString() };
    case "rail_invoke": {
      if (!env.RAIL_URL) return { ok: false, error: "RAIL_URL is not configured" };
      const response = await fetch(`${env.RAIL_URL.replace(/\/+$/, "")}/rail/invoke`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(env.RAIL_TOKEN ? { authorization: `Bearer ${env.RAIL_TOKEN}` } : {}),
        },
        body: JSON.stringify({
          rabbit: args.rabbit,
          capability: args.capability,
          args: args.args ?? {},
        }),
        signal: AbortSignal.timeout(20_000),
      });
      return await response.json();
    }
    default:
      return { ok: false, error: `Unknown tool: ${name}` };
  }
}
