/**
 * Novaterra Ventures LLC — harness-worker
 * RabbitHarness: a durable agent loop in a Durable Object, built the way
 * the Cloudflare Agents docs describe "Build your own harness":
 *   - Sessions  -> the transcript (Durable Object SQLite)
 *   - Tasks     -> a durable task queue and journaled step history; after
 *                  eviction, finished steps replay from the journal and the
 *                  run continues from the first unfinished step
 *   - Streams   -> per-task event stream (SSE replay + live tail)
 *   - Lifecycle -> starts the capabilities and wakes the object on alarms
 */

import { DurableObject } from "cloudflare:workers";
import { Lifecycle } from "agents/lifecycle";
import { Sessions } from "agents/sessions";
import { sseResponse, Streams } from "agents/streams";
import { Tasks, type TaskStep, type TaskValue } from "agents/tasks";
import type { ChatMessage, Env, ModelTurn, RunSummary, StepKind, StepRecord } from "./env";
import { callModel } from "./model";
import { executeTool, TOOL_DEFS } from "./tools";

export type HarnessReport = { run: RunSummary | null; snapshot: Record<string, unknown> | null };

type RunTaskInput = { taskId: string; goal: string; maxSteps?: number };
type RunOutput = { taskId: string; outcome: string; finalText: string; toolCalls: number };

type TaskRow = {
  task_id: string;
  goal: string;
  status: string;
  outcome: string;
  final_text: string;
  model: string;
  tool_calls: number;
  created_at: number;
  finished_at: number | null;
};

type StepRow = {
  task_id: string;
  seq: number;
  kind: string;
  name: string;
  status: string;
  input: string;
  output: string;
  started_at: number;
  duration_ms: number;
};

const SYSTEM_PROMPT =
  "You are a rabbit worker. Use the provided tools when they help, then give a short, plain answer. " +
  "Do not invent facts you did not read. Keep the final answer in sentence case.";

function clip(value: unknown, max = 2000): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function toStep(row: StepRow): StepRecord {
  return {
    taskId: row.task_id,
    seq: row.seq,
    kind: row.kind as StepKind,
    name: row.name,
    status: row.status === "error" ? "error" : "ok",
    input: row.input,
    output: row.output,
    startedAt: row.started_at,
    durationMs: row.duration_ms,
  };
}

export class RabbitHarness extends DurableObject<Env> {
  readonly sessions = new Sessions();
  readonly streams = new Streams();
  readonly tasks = new Tasks({
    definitions: {
      "run@v1": async (input: RunTaskInput, step: TaskStep) => this.runAgent(input, step),
    },
  });
  readonly lifecycle = Lifecycle.install(this).use(this.sessions).use(this.streams).use(this.tasks);
  readonly session = this.sessions.session();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS harness_runs (
        task_id TEXT PRIMARY KEY,
        goal TEXT NOT NULL,
        status TEXT NOT NULL,
        outcome TEXT NOT NULL DEFAULT '',
        final_text TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        tool_calls INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS harness_steps (
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        input TEXT NOT NULL,
        output TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        PRIMARY KEY (task_id, seq)
      );
      CREATE INDEX IF NOT EXISTS harness_steps_task ON harness_steps(task_id, seq);
    `);
  }

  private recordStep(step: StepRecord): void {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO harness_steps
        (task_id, seq, kind, name, status, input, output, started_at, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      step.taskId,
      step.seq,
      step.kind,
      step.name,
      step.status,
      step.input,
      step.output,
      step.startedAt,
      step.durationMs,
    );
  }

  private updateRun(taskId: string, patch: Partial<Pick<TaskRow, "status" | "outcome" | "final_text" | "tool_calls" | "finished_at">>): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      sets.push(`${key} = ?`);
      params.push(value);
    }
    if (sets.length === 0) return;
    this.ctx.storage.sql.exec(`UPDATE harness_runs SET ${sets.join(", ")} WHERE task_id = ?`, ...params, taskId);
  }

  private getRunRow(taskId: string): TaskRow | null {
    const rows = this.ctx.storage.sql
      .exec<TaskRow>("SELECT * FROM harness_runs WHERE task_id = ?", taskId)
      .toArray();
    return rows[0] ?? null;
  }

  private getSteps(taskId: string): StepRecord[] {
    return this.ctx.storage.sql
      .exec<StepRow>("SELECT * FROM harness_steps WHERE task_id = ? ORDER BY seq ASC", taskId)
      .toArray()
      .map(toStep);
  }

  /** Enqueue a new agent run for this rabbit. Returns the task id and run id. */
  async enqueue(input: { goal: string; maxSteps?: number }): Promise<{ taskId: string; runId: string; status: string; accepted: boolean }> {
    const goal = String(input.goal ?? "").trim();
    if (!goal) throw new Error("goal is required");
    const maxSteps = Math.min(Math.max(1, Number(input.maxSteps ?? this.env.HARNESS_MAX_STEPS ?? "8") || 8), 24);
    const taskId = crypto.randomUUID();
    const model = this.env.HARNESS_MODEL_MODE === "stub" ? "stub" : (this.env.HARNESS_MODEL ?? "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
    const now = Date.now();

    this.ctx.storage.sql.exec(
      `INSERT INTO harness_runs (task_id, goal, status, outcome, final_text, model, tool_calls, created_at, finished_at)
       VALUES (?, ?, 'queued', '', '', ?, 0, ?, NULL)`,
      taskId,
      goal,
      model,
      now,
    );

    await this.session.appendMessage({
      id: `${taskId}:user`,
      role: "user",
      parts: [{ type: "text", text: goal }],
    });

    const stream = await this.streams.open(taskId);
    stream.append({ type: "queued", taskId, goal, at: now });

    const receipt = await this.tasks.run("run@v1", { taskId, goal, maxSteps });
    this.updateRun(taskId, { status: receipt.status });
    return { taskId, runId: receipt.runId, status: receipt.status, accepted: receipt.accepted };
  }

  /** The durable loop: journaled model calls and tool calls per task. */
  private async runAgent(input: RunTaskInput, step: TaskStep): Promise<RunOutput> {
    const { taskId, goal } = input;
    const maxSteps = Math.min(Math.max(1, input.maxSteps ?? 8), 24);
    const model = this.env.HARNESS_MODEL_MODE === "stub" ? "stub" : (this.env.HARNESS_MODEL ?? "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
    const startedAt = Date.now();
    this.updateRun(taskId, { status: "running" });
    let stream: Awaited<ReturnType<Streams["open"]>> | null = null;
    try {
      stream = await this.streams.open(taskId);
    } catch {
      stream = null;
    }

    const messages: ChatMessage[] = [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: goal },
    ];

    let seq = 0;
    let toolCalls = 0;
    let finalText = "";
    let outcome = "completed";

    try {
      for (let i = 0; i < maxSteps; i++) {
        const modelSeq = seq++;
        const turn = (await step.do(`model:${i}`, async (): Promise<TaskValue> => {
          const stepStart = Date.now();
          try {
            const result = await callModel(this.env, model, messages, TOOL_DEFS);
            this.recordStep({
              taskId,
              seq: modelSeq,
              kind: "model",
              name: `model:${i}`,
              status: "ok",
              input: clip(messages[messages.length - 1]),
              output: clip({ text: result.text, toolCalls: result.toolCalls }),
              startedAt: stepStart,
              durationMs: Date.now() - stepStart,
            });
            return result as unknown as TaskValue;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.recordStep({
              taskId,
              seq: modelSeq,
              kind: "model",
              name: `model:${i}`,
              status: "error",
              input: clip(messages[messages.length - 1]),
              output: clip(message),
              startedAt: stepStart,
              durationMs: Date.now() - stepStart,
            });
            throw error;
          }
        })) as unknown as ModelTurn;

        messages.push({
          role: "assistant",
          content: turn.text ?? "",
          ...(turn.toolCalls.length
            ? {
                tool_calls: turn.toolCalls.map((c) => ({
                  id: c.id,
                  type: "function" as const,
                  function: { name: c.name, arguments: JSON.stringify(c.arguments) },
                })),
              }
            : {}),
        });

        if (turn.toolCalls.length === 0) {
          finalText = turn.text ?? "";
          outcome = "completed";
          break;
        }

        for (const call of turn.toolCalls) {
          const toolSeq = seq++;
          const result = (await step.do(`tool:${i}:${call.id}`, async (): Promise<TaskValue> => {
            const stepStart = Date.now();
            const value = await executeTool(this.env, call.name, call.arguments);
            this.recordStep({
              taskId,
              seq: toolSeq,
              kind: "tool",
              name: call.name,
              status: "ok",
              input: clip(call.arguments),
              output: clip(value),
              startedAt: stepStart,
              durationMs: Date.now() - stepStart,
            });
            return value as unknown as TaskValue;
          })) as unknown;
          toolCalls += 1;
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.name,
            content: JSON.stringify(result),
          });
          stream?.append({ type: "tool", name: call.name, at: Date.now() });
        }

        if (i === maxSteps - 1) {
          finalText = turn.text ?? "Stopped at the step limit before the model gave a final answer.";
          outcome = "step_limit";
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.updateRun(taskId, { status: "error", outcome: "error", final_text: message, tool_calls: toolCalls, finished_at: Date.now() });
      this.recordStep({
        taskId,
        seq,
        kind: "note",
        name: "error",
        status: "error",
        input: "",
        output: clip(message),
        startedAt: Date.now(),
        durationMs: 0,
      });
      stream?.append({ type: "error", message: clip(message, 500), at: Date.now() });
      stream?.error(message.slice(0, 200));
      throw error;
    }

    const finalSeq = seq++;
    await step.do("finish", async () => {
      const stepStart = Date.now();
      await this.session.appendMessage({
        id: `${taskId}:assistant`,
        role: "assistant",
        parts: [{ type: "text", text: finalText }],
      });
      this.recordStep({
        taskId,
        seq: finalSeq,
        kind: "final",
        name: "finish",
        status: "ok",
        input: "",
        output: clip(finalText),
        startedAt: stepStart,
        durationMs: Date.now() - stepStart,
      });
      this.updateRun(taskId, {
        status: outcome === "completed" ? "done" : outcome,
        outcome,
        final_text: finalText,
        tool_calls: toolCalls,
        finished_at: Date.now(),
      });
      stream?.append({ type: "final", text: finalText, at: Date.now() });
      stream?.close();
      return true;
    });

    return { taskId, outcome, finalText, toolCalls };
  }

  /** Full report for one task: run row, journaled steps and snapshot. */
  async getReport(taskId: string): Promise<HarnessReport> {
    const row = this.getRunRow(taskId);
    const snapshot = (await this.tasks.get(taskId)) as unknown as Record<string, unknown> | null;
    if (!row) return { run: null, snapshot };
    return {
      run: {
        taskId: row.task_id,
        goal: row.goal,
        status: row.status,
        outcome: row.outcome,
        finalText: row.final_text,
        model: row.model,
        toolCalls: row.tool_calls,
        steps: this.getSteps(taskId),
        createdAt: row.created_at,
        finishedAt: row.finished_at,
      },
      snapshot,
    };
  }

  /** List recent tasks (run rows) newest first. */
  listTasks(limit = 25): RunSummary[] {
    const rows = this.ctx.storage.sql
      .exec<TaskRow>("SELECT * FROM harness_runs ORDER BY created_at DESC LIMIT ?", Math.min(Math.max(1, limit), 100))
      .toArray();
    return rows.map((row) => ({
      taskId: row.task_id,
      goal: row.goal,
      status: row.status,
      outcome: row.outcome,
      finalText: row.final_text,
      model: row.model,
      toolCalls: row.tool_calls,
      steps: this.getSteps(row.task_id),
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    }));
  }

  async cancel(taskId: string): Promise<{ ok: boolean }> {
    const cancelled = await this.tasks.cancel(taskId, "cancelled by request");
    if (cancelled) {
      this.updateRun(taskId, { status: "cancelled", outcome: "cancelled", finished_at: Date.now() });
    }
    return { ok: cancelled };
  }

  /** SSE endpoint for a task's durable event stream. */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/stream") {
      const taskId = url.searchParams.get("taskId") ?? "";
      if (!taskId) return new Response("taskId required", { status: 400 });
      return sseResponse(this.streams, taskId, { request });
    }
    return new Response("Not found", { status: 404 });
  }
}
