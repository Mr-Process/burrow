/**
 * Novaterra Ventures LLC — harness-worker tests
 * Run the durable agent loop with the deterministic stub model and check
 * the task queue, step history and report endpoints.
 */

import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type Report = {
  run: {
    taskId: string;
    goal: string;
    status: string;
    outcome: string;
    finalText: string;
    toolCalls: number;
    steps: { seq: number; kind: string; name: string; status: string }[];
  };
};

function call(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(`http://example.com${path}`, init));
}

function post(path: string, body: unknown): Promise<Response> {
  return call(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForTask(taskId: string, rabbit: string, timeoutMs = 15000): Promise<Report> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await call(`/tasks/${taskId}?rabbit=${rabbit}`);
    if (response.status === 200) {
      const report = (await response.json()) as Report;
      if (["done", "step_limit", "error", "cancelled"].includes(report.run.status)) return report;
    }
    await sleep(100);
  }
  throw new Error(`Task ${taskId} did not settle within ${timeoutMs} ms`);
}

describe("harness-worker HTTP API", () => {
  it("answers health with the model mode", async () => {
    const response = await call("/health");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; mode: string };
    expect(body.ok).toBe(true);
    expect(body.mode).toBe("stub");
  });

  it("runs a task through the stub model and tool call, then reports what it did", async () => {
    const created = await post("/tasks", { goal: "Count the words in this sentence please", rabbit: "@test-rabbit" });
    expect(created.status).toBe(202);
    const receipt = (await created.json()) as { taskId: string; status: string };
    expect(receipt.taskId).toBeTruthy();

    const report = await waitForTask(receipt.taskId, "@test-rabbit");
    expect(report.run.status).toBe("done");
    expect(report.run.outcome).toBe("completed");
    expect(report.run.toolCalls).toBe(1);
    expect(report.run.finalText).toContain("Stub answer based on tool output");
    expect(report.run.finalText).toContain("words");

    const kinds = report.run.steps.map((s) => s.kind);
    expect(kinds).toContain("model");
    expect(kinds).toContain("tool");
    expect(kinds).toContain("final");
    expect(report.run.steps.map((s) => s.seq)).toEqual([...report.run.steps.map((s) => s.seq)].sort((a, b) => a - b));
  });

  it("lists tasks for a rabbit", async () => {
    const list = (await (await call("/tasks?rabbit=@test-rabbit")).json()) as { tasks: { taskId: string }[] };
    expect(list.tasks.length).toBeGreaterThan(0);
  });

  it("returns 404 for an unknown task", async () => {
    const response = await call("/tasks/no-such-task?rabbit=@test-rabbit");
    expect(response.status).toBe(404);
  });

  it("rejects a missing goal", async () => {
    const response = await post("/tasks", { rabbit: "@test-rabbit" });
    expect(response.status).toBe(400);
  });

  it("returns 404 for an unknown route", async () => {
    const response = await call("/nope");
    expect(response.status).toBe(404);
  });
});
