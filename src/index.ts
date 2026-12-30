/**
 * Novaterra Ventures LLC — harness-worker
 * Worker entry: HTTP API for the durable rabbit harness. One Durable Object
 * ("RabbitHarness") per rabbit carries its task queue, step journal and
 * event stream.
 */

import type { Env } from "./env";
import { RabbitHarness, type HarnessReport } from "./harness";

export { RabbitHarness };

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function isAuthorized(request: Request, env: Env): boolean {
  if (!env.HARNESS_TOKEN) return true;
  const bearer = request.headers.get("authorization");
  return bearer === `Bearer ${env.HARNESS_TOKEN}` || request.headers.get("x-harness-token") === env.HARNESS_TOKEN;
}

const INFO = {
  name: "harness-worker",
  description: "Rabbit harness: a durable agent loop on Cloudflare Workers with a task queue, journaled steps and a report endpoint.",
  version: "0.1.0",
  endpoints: {
    "GET /health": "Service and model configuration",
    "POST /tasks": "Enqueue an agent run: { goal, maxSteps?, rabbit? }",
    "GET /tasks?rabbit=&limit=": "List recent tasks for a rabbit",
    "GET /tasks/:id?rabbit=": "Task snapshot, step history and final answer",
    "GET /tasks/:id/report?rabbit=": "The same report, shaped for reading",
    "POST /tasks/:id/cancel?rabbit=": "Cancel a queued or running task",
    "GET /tasks/:id/stream?rabbit=": "Server-Sent Events stream of task events (durable, replayable)",
  },
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/health" && request.method === "GET") {
      return json({
        ok: true,
        service: "harness-worker",
        version: "0.1.0",
        model: env.HARNESS_MODEL_MODE === "stub" ? "stub" : (env.HARNESS_MODEL ?? "@cf/deepseek-ai/deepseek-v4.1-flash-1214"),
        mode: env.HARNESS_MODEL_MODE === "stub" ? "stub" : env.OPENAI_BASE_URL ? "openai-compatible" : env.AI ? "workers-ai" : "none",
        time: new Date().toISOString(),
      });
    }

    if (path === "/" && request.method === "GET") return json(INFO);

    if (!isAuthorized(request, env)) return json({ error: "unauthorized" }, 401);

    const rabbit = url.searchParams.get("rabbit") ?? "default";
    const agent = env.RABBIT_HARNESS.getByName(rabbit);

    if (path === "/tasks" && request.method === "POST") {
      let body: { goal?: string; maxSteps?: number; rabbit?: string };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return json({ error: "invalid JSON body" }, 400);
      }
      if (!body || typeof body.goal !== "string" || !body.goal.trim()) {
        return json({ error: "goal is required" }, 400);
      }
      const target = body.rabbit ? env.RABBIT_HARNESS.getByName(body.rabbit) : agent;
      const result = await target.enqueue({ goal: body.goal, maxSteps: body.maxSteps });
      return json({ ...result, rabbit: body.rabbit ?? rabbit }, 202);
    }

    if (path === "/tasks" && request.method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? "25");
      const tasks = await agent.listTasks(Number.isFinite(limit) ? limit : 25);
      return json({ rabbit, tasks });
    }

    const streamMatch = /^\/tasks\/([^/]+)\/stream$/.exec(path);
    if (streamMatch && request.method === "GET") {
      const taskId = decodeURIComponent(streamMatch[1]);
      const streamRequest = new Request(`https://harness.internal/stream?taskId=${encodeURIComponent(taskId)}`, {
        method: "GET",
        headers: request.headers,
        signal: request.signal,
      });
      return agent.fetch(streamRequest);
    }

    const reportMatch = /^\/tasks\/([^/]+)\/report$/.exec(path);
    if (reportMatch && request.method === "GET") {
      const report = (await agent.getReport(decodeURIComponent(reportMatch[1]))) as HarnessReport;
      if (!report.run) return json({ error: "task_not_found" }, 404);
      return json(report);
    }

    const cancelMatch = /^\/tasks\/([^/]+)\/cancel$/.exec(path);
    if (cancelMatch && request.method === "POST") {
      return json(await agent.cancel(decodeURIComponent(cancelMatch[1])));
    }

    const taskMatch = /^\/tasks\/([^/]+)$/.exec(path);
    if (taskMatch && request.method === "GET") {
      const report = (await agent.getReport(decodeURIComponent(taskMatch[1]))) as HarnessReport;
      if (!report.run) return json({ error: "task_not_found" }, 404);
      return json(report);
    }

    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;
