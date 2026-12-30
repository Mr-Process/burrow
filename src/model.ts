/**
 * Novaterra Ventures LLC — harness-worker
 * Model adapters for the harness loop: Workers AI binding, an
 * OpenAI-compatible endpoint, or a deterministic stub for tests.
 */

import type { ChatMessage, Env, ModelTurn, ToolCall, ToolDef } from "./env";

type WorkersAiResponse = {
  response?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
    };
  }>;
};

function parseToolCalls(raw: WorkersAiResponse | null | undefined): ToolCall[] {
  const calls = raw?.choices?.[0]?.message?.tool_calls ?? [];
  const out: ToolCall[] = [];
  calls.forEach((call, index) => {
    const name = call.function?.name;
    if (!name) return;
    let args: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(call.function?.arguments || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch {
      args = {};
    }
    out.push({ id: call.id || `call_${index}`, name, arguments: args });
  });
  return out;
}

function extractText(raw: WorkersAiResponse | null | undefined): string {
  if (!raw) return "";
  if (typeof raw.response === "string") return raw.response;
  return raw.choices?.[0]?.message?.content ?? "";
}

async function callWorkersAI(
  env: Env,
  model: string,
  messages: ChatMessage[],
  tools: ToolDef[],
): Promise<ModelTurn> {
  if (!env.AI) throw new Error("Workers AI binding (AI) is not available");
  const payload: Record<string, unknown> = {
    messages,
    tools: tools.map((t) => ({ type: "function", function: t })),
  };
  const raw = (await env.AI.run(model as never, payload as never)) as WorkersAiResponse;
  return { text: extractText(raw), toolCalls: parseToolCalls(raw), model };
}

async function callOpenAICompatible(
  env: Env,
  model: string,
  messages: ChatMessage[],
  tools: ToolDef[],
): Promise<ModelTurn> {
  const base = (env.OPENAI_BASE_URL ?? "").replace(/\/+$/, "");
  const response = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.OPENAI_API_KEY ?? ""}`,
    },
    body: JSON.stringify({
      model,
      messages,
      tools: tools.map((t) => ({ type: "function", function: t })),
      tool_choice: "auto",
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new Error(`OpenAI-compatible endpoint returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  const raw = (await response.json()) as WorkersAiResponse;
  return { text: extractText(raw), toolCalls: parseToolCalls(raw), model };
}

/**
 * Deterministic stub model: on the first step it asks for the `text_stats`
 * tool with the user's goal, then answers with the tool result. Used in
 * tests and when a preview has no AI binding.
 */
export function stubModel(messages: ChatMessage[]): ModelTurn {
  const last = messages[messages.length - 1];
  const firstUser = messages.find((m) => m.role === "user");
  if (last?.role === "tool") {
    return {
      text: `Stub answer based on tool output: ${last.content.slice(0, 500)}`,
      toolCalls: [],
      model: "stub",
    };
  }
  return {
    text: "",
    toolCalls: [
      {
        id: "call_stub_1",
        name: "text_stats",
        arguments: { text: firstUser?.content ?? "" },
      },
    ],
    model: "stub",
  };
}

export async function callModel(
  env: Env,
  model: string,
  messages: ChatMessage[],
  tools: ToolDef[],
): Promise<ModelTurn> {
  if (env.HARNESS_MODEL_MODE === "stub" || model === "stub") return stubModel(messages);
  if (env.OPENAI_BASE_URL && env.OPENAI_API_KEY) return callOpenAICompatible(env, model, messages, tools);
  if (env.AI) return callWorkersAI(env, model, messages, tools);
  return {
    text: "No model is configured for this harness (no AI binding and no OpenAI-compatible endpoint).",
    toolCalls: [],
    model: "none",
  };
}
