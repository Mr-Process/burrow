/**
 * Novaterra Ventures LLC — harness-worker
 * Environment and shared types for the durable rabbit harness.
 */

export interface Env {
  RABBIT_HARNESS: DurableObjectNamespace<import("./harness").RabbitHarness>;
  AI?: Ai;
  /** Workers AI model id, e.g. @cf/deepseek-ai/deepseek-v4.1-flash-1214 */
  HARNESS_MODEL?: string;
  /** "stub" uses a deterministic local model (tests, no-AI previews). */
  HARNESS_MODEL_MODE?: string;
  HARNESS_MAX_STEPS?: string;
  /** Optional OpenAI-compatible endpoint. */
  OPENAI_BASE_URL?: string;
  OPENAI_API_KEY?: string;
  /** Optional capability rail integration. */
  RAIL_URL?: string;
  RAIL_TOKEN?: string;
  /** When set, every route except /health requires Authorization: Bearer <token>. */
  HARNESS_TOKEN?: string;
}

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
};

export type ToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

export type ModelTurn = {
  text: string;
  toolCalls: ToolCall[];
  model: string;
};

export type ToolDef = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type StepKind = "model" | "tool" | "final" | "note";

export type StepRecord = {
  taskId: string;
  seq: number;
  kind: StepKind;
  name: string;
  status: "ok" | "error";
  input: string;
  output: string;
  startedAt: number;
  durationMs: number;
};

export type RunSummary = {
  taskId: string;
  goal: string;
  status: string;
  outcome: string;
  finalText: string;
  model: string;
  toolCalls: number;
  steps: StepRecord[];
  createdAt: number;
  finishedAt: number | null;
};
