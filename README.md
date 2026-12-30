<div align="center">

<img src="docs/banner.svg" alt="burrow — the durable rabbit harness" width="100%">

[![version](https://img.shields.io/badge/version-0.1.0-14b8a6?style=flat-square)](CHANGELOG.md)
[![license](https://img.shields.io/badge/license-MIT-14b8a6?style=flat-square)](LICENSE)
[![runtime](https://img.shields.io/badge/runtime-Cloudflare%20Workers-14b8a6?style=flat-square)](https://workers.cloudflare.com/)
[![tests](https://img.shields.io/badge/tests-6%20passing-2ea043?style=flat-square)](#tests)

**The durable rabbit harness — task queue, journaled steps, resumable after eviction.**

[Live](#live) · [Architecture](#architecture) · [The loop](#the-loop) · [API](#http-api) · [Run locally](#build-and-run) · [Conventions](#engineering-conventions)

</div>

`burrow` is a Cloudflare Worker that runs a rabbit's agent work durably: a task queue, a journaled step history, model calls and tool calls, resumable after an eviction, with a report endpoint that says what it did.

Built on the [Cloudflare Agents SDK](https://developers.cloudflare.com/agents/), following the "Build your own harness" and Pi harness chapters of the Agents docs. TypeScript rather than Blood because Blood does not target the Workers V8 isolate runtime; the Blood team's spirit is kept where it fits — every model call and tool call is a named, journaled step (`step.do`) and a row in durable state, and the harness is built to recover rather than to pretend a run cannot be interrupted.

## Live

- **Base URL:** https://harness-worker.jonathonpowell.workers.dev
- **Health:** `GET /health`

```console
$ curl -s https://harness-worker.jonathonpowell.workers.dev/health
{
  "ok": true,
  "service": "harness-worker",
  "version": "0.1.0",
  "model": "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
  "mode": "workers-ai",
  "time": "2026-12-30T08:14:15.195Z"
}
```

![burrow running against the live Worker](docs/screenshot.png)

## Architecture

![burrow architecture](docs/architecture.svg)

The Agents SDK's `Sessions`, `Streams` and `Tasks` lifecycle capabilities on a plain Durable Object, one per rabbit (`RabbitHarness`, addressed by rabbit handle):

- **Sessions** — the transcript lives in the Durable Object's SQLite database; the goal is appended as a user message and the final answer as an assistant message.
- **Tasks** — the task queue and step journal. One definition, `run@v1`, runs the loop; `step.do("model:i")` and `step.do("tool:i:<id>")` memoize completed work. After an eviction the journal replays finished steps and the run continues at the first unfinished one. A model call cannot resume halfway, so an interrupted model step runs again from its start.
- **Streams** — one durable event stream per task (`queued`, `tool`, `final`, `error`); `GET /tasks/:id/stream` serves it as SSE with replay and live tail.
- **Lifecycle** — installs the three capabilities and wakes the Durable Object from its alarm to finish queued work.

Source map: `src/harness.ts` (Durable Object, task queue, loop, report), `src/index.ts` (Worker HTTP routes), `src/model.ts` (stub / OpenAI-compatible / Workers AI), `src/tools.ts` (built-in tools + `rail_invoke`), `src/env.ts` (bindings).

## The loop

1. `POST /tasks` stores a run row, appends the goal to the transcript, opens a stream and calls `tasks.run("run@v1", …)`.
2. `runAgent` builds messages (`system` + `user`), then for each step up to `maxSteps` (default 8, capped at 24):
   - calls the model through `step.do("model:i")` and records a model step row,
   - if the model asked for tools, runs each through `step.do("tool:i:<id>")`, records a tool step, and appends the tool result to the conversation,
   - if the model returned text with no tool calls, that is the final answer.
3. `step.do("finish")` appends the final assistant message, writes the run row (`done`, `step_limit` or `error`) and closes the stream.

## Model and tools

- `HARNESS_MODEL_MODE=stub` uses a deterministic stub model (tests and no-AI previews): it calls `text_stats` with the goal, then answers from the tool output.
- Otherwise `OPENAI_BASE_URL` + `OPENAI_API_KEY` select an OpenAI-compatible chat completions endpoint, falling back to the Workers AI binding `env.AI` with `HARNESS_MODEL` (default `@cf/deepseek-ai/deepseek-v4.1-flash-1214`).
- Built-in tools: `text_stats`, `word_count`, `echo`, `now`, and `rail_invoke` (calls the [warren](https://github.com/Mr-Process/warren) capability rail when `RAIL_URL` and `RAIL_TOKEN` are set).

## HTTP API

```sh
GET  /health
POST /tasks                       # { goal, maxSteps?, rabbit? } -> 202 { taskId, runId, status }
GET  /tasks?rabbit=&limit=        # recent tasks for a rabbit
GET  /tasks/:id?rabbit=           # run summary, step history, task snapshot
GET  /tasks/:id/report?rabbit=    # same report, shaped for reading
POST /tasks/:id/cancel?rabbit=    # cancel a queued or running task
GET  /tasks/:id/stream?rabbit=    # SSE event stream (replay + live tail)
```

### Enqueue a run

```console
$ curl -s -X POST "https://harness-worker.jonathonpowell.workers.dev/tasks?rabbit=@blood" \
    -H "authorization: Bearer $HARNESS_TOKEN" -H 'content-type: application/json' \
    -d '{"goal":"Count the words in this sentence please"}'
{
  "taskId": "ee7ff507-907f-4f53-9263-1bfc9e189b89",
  "runId": "task_BEEhkcIT4Awrl1ltbLAub",
  "status": "pending",
  "accepted": true,
  "rabbit": "@blood"
}
```

### Read the report

```console
$ curl -s "https://harness-worker.jonathonpowell.workers.dev/tasks/ee7ff507-907f-4f53-9263-1bfc9e189b89/report?rabbit=@blood" \
    -H "authorization: Bearer $HARNESS_TOKEN"
{
  "run": {
    "taskId": "ee7ff507-907f-4f53-9263-1bfc9e189b89",
    "goal": "Count the words in this sentence please",
    "status": "done",
    "outcome": "completed",
    "finalText": "The request itself — \"Count the words in this sentence please\" — has 7 words. If you meant a different sentence, paste it and I'll count that one.",
    "model": "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
    "toolCalls": 1,
    "steps": [
      { "seq": 0, "kind": "model", "name": "model:0",    "status": "ok" },
      { "seq": 1, "kind": "tool",  "name": "word_count", "status": "ok" },
      { "seq": 2, "kind": "model", "name": "model:1",    "status": "ok" },
      { "seq": 3, "kind": "final", "name": "finish",     "status": "ok" }
    ],
    "createdAt": 1798618462786,
    "finishedAt": 1798618464819
  },
  "snapshot": null
}
```

Each step row also carries its input, output and duration. `status` is one of `pending`, `running`, `done`, `step_limit`, `error`, `cancelled`.

## Auth

When the `HARNESS_TOKEN` secret is set, every route except `/health` requires `Authorization: Bearer <token>` (or `x-harness-token`). The secret is never committed — it lives in `.dev.vars` locally and in `wrangler secret`.

## Build and run

Requires Node 22 and npm.

```sh
npm install
npm run check    # tsc --noEmit && vitest run
npm run dev      # wrangler dev — local Worker on 127.0.0.1:8787
npm run deploy   # wrangler deploy — needs `wrangler login`
```

`vitest` uses `wrangler.test.toml` (`HARNESS_MODEL_MODE=stub`) so tests need no AI binding and no token. For local auth, create a `.dev.vars` with `HARNESS_TOKEN=<token>` (gitignored). Tests do not load `.dev.vars`, so keep nothing secret needed to pass them.

### Tests

```text
$ npm run check
tsc --noEmit                                         ✓
test/harness.spec.ts (6 tests)                       ✓
Test Files  1 passed (1)
     Tests  6 passed (6)
```

The suite runs against the Workers runtime through `@cloudflare/vitest-plugin` with the deterministic stub model, covering health, task enqueue and report, the journaled step history, cancellation and 404s.

## Engineering conventions

- **Explicit, journaled effects.** Every model call and tool call is a named `step.do` and a row in durable state; an interrupted run resumes from the journal.
- **Typed envelope everywhere.** Every route returns JSON in one shape; errors are `{ "error": "<code>" }`.
- **Configuration by binding or secret.** Non-secret config in `wrangler.toml` `[vars]`; tokens only as secrets / `.dev.vars`, never in the repo.
- **Stub mode for tests and previews** — deterministic, no credentials, no network.
- **Sentence case, plain copy** in docs and responses.
- **Novaterra Ventures LLC header** on source files.
- **Checks are the gate.** `npm run check` must pass before any push; the README records the current result.
- **One Durable Object per rabbit**; SQLite storage via `new_sqlite_classes` migration.

## Related

- [warren](https://github.com/Mr-Process/warren) — the rabbit capability rail that `rail_invoke` calls.

## License

MIT © 2026 NovaTerra Ventures LLC. See [LICENSE](LICENSE).
