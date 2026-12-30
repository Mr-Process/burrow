# harness-worker — rabbit harness

A Cloudflare Worker that runs a rabbit's agent work durably: a task queue, a journaled step history, model calls and tool calls, resumable after an eviction, with a report endpoint that says what it did.

Novaterra Ventures LLC. Cloudflare Workers type; built on the Cloudflare Agents SDK, following the "Build your own harness" and Pi harness chapters of the Agents docs.

## Why TypeScript, not Blood

Blood compiles to native code and WebAssembly, not to the Cloudflare Workers V8 isolate runtime. So the harness is TypeScript on the Cloudflare Agents SDK, in the Blood team's spirit where it fits: the loop makes its effects explicit — every model call and tool call is a named, journaled step (`step.do`) and a row in durable state — and the harness is built to recover rather than to pretend a run cannot be interrupted.

## Architecture (from the Agents docs)

The docs' "Build your own harness" sketch uses the Agents SDK's experimental `Sessions`, `Streams` and `Tasks` Lifecycle capabilities on a plain Durable Object:

- **Sessions** — the transcript lives in the Durable Object's SQLite database; the goal is appended as a user message and the final answer as an assistant message.
- **Tasks** — the task queue and step journal. One definition, `run@v1`, runs the loop; `step.do("model:i")` and `step.do("tool:i:<id>")` memoize completed work. After an eviction the journal replays finished steps and the run continues at the first unfinished one. A model call cannot resume halfway, so an interrupted model step runs again from its start.
- **Streams** — one durable event stream per task (`queued`, `tool`, `final`, `error`); `GET /tasks/:id/stream` serves it as SSE with replay and live tail.
- **Lifecycle** — installs the three capabilities and wakes the Durable Object from its alarm to finish queued work.

One Durable Object (`RabbitHarness`) exists per rabbit name.

## The loop

1. `POST /tasks` stores a run row, appends the goal to the transcript, opens a stream and calls `tasks.run("run@v1", …)`.
2. `runAgent` builds messages (`system` + `user`), then for each step up to `maxSteps` (default 8, capped at 24):
   - calls the model through `step.do("model:i")` and records a model step row,
   - if the model asked for tools, runs each through `step.do("tool:i:<id>")`, records a tool step, and appends the tool result to the conversation,
   - if the model returned text with no tool calls, that is the final answer.
3. `step.do("finish")` appends the final assistant message, writes the run row (`done`, `step_limit` or `error`) and closes the stream.

## Model and tools

- `HARNESS_MODEL_MODE=stub` uses a deterministic stub model (used by tests and no-AI previews): it calls `text_stats` with the goal, then answers from the tool output.
- Otherwise, `OPENAI_BASE_URL` + `OPENAI_API_KEY` select an OpenAI-compatible chat completions endpoint, falling back to the Workers AI binding `env.AI` with `HARNESS_MODEL` (default `@cf/deepseek-ai/deepseek-v4.1-flash-1214`).
- Built-in tools: `text_stats`, `word_count`, `echo`, `now`, and `rail_invoke` (calls the capability rail when `RAIL_URL` and `RAIL_TOKEN` are set).

## HTTP API

```sh
GET  /health
POST /tasks                       # { goal, maxSteps?, rabbit? } -> 202 { taskId, runId, status }
GET  /tasks?rabbit=&limit=        # recent tasks for a rabbit
GET  /tasks/:id?rabbit=           # run summary, step history, task snapshot
GET  /tasks/:id/report?rabbit=    # same report, for reading
POST /tasks/:id/cancel?rabbit=    # cancel a queued or running task
GET  /tasks/:id/stream?rabbit=    # SSE event stream (replay + live tail)
```

Report shape:

```json
{
  "run": {
    "taskId": "…",
    "goal": "Count the words in this sentence please",
    "status": "done",
    "outcome": "completed",
    "finalText": "Stub answer based on tool output: {\"chars\":39,\"words\":7,\"lines\":1}",
    "model": "stub",
    "toolCalls": 1,
    "steps": [
      { "seq": 0, "kind": "model", "name": "model:0", "status": "ok" },
      { "seq": 1, "kind": "tool", "name": "text_stats", "status": "ok" },
      { "seq": 2, "kind": "model", "name": "model:1", "status": "ok" },
      { "seq": 3, "kind": "final", "name": "finish", "status": "ok" }
    ],
    "createdAt": 1767141600000,
    "finishedAt": 1767141600500
  },
  "snapshot": { "runId": "…", "status": "completed" }
}
```

## Auth

When the `HARNESS_TOKEN` secret is set, every route except `/health` requires `Authorization: Bearer <token>`.

## Commands

```sh
npm install
npm run check   # tsc --noEmit && vitest run
npm run dev     # wrangler dev
npm run deploy  # wrangler deploy
```

`vitest` uses `wrangler.test.toml` (`HARNESS_MODEL_MODE=stub`) so tests need no AI binding.

## Reference

- Cloudflare Agents docs: https://developers.cloudflare.com/agents/
- Local docs copy: `~/Dev/assistant-output/cloudflare-agents/` (`07-harnesses.md` — Build your own harness, Pi harness)
- Owner: Blood team / rabbit team on Mr.32
