# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-30

### Added

- `RabbitHarness` Durable Object, one per rabbit: durable task queue, journaled step history, transcript and per-task event stream on the Agents SDK `Tasks`, `Sessions`, `Streams` and Lifecycle capabilities.
- `run@v1` agent loop with `step.do("model:i")` and `step.do("tool:i:<id>")` memoization, resumable after eviction, `maxSteps` capped at 24.
- Model backends: deterministic `stub` mode, any OpenAI-compatible chat completions endpoint, or Workers AI (`@cf/deepseek-ai/deepseek-v4.1-flash-1214` by default).
- Built-in tools `text_stats`, `word_count`, `echo`, `now`, and `rail_invoke` for the capability rail.
- HTTP API: `GET /health`, `POST /tasks`, `GET /tasks`, `GET /tasks/:id`, `GET /tasks/:id/report`, `POST /tasks/:id/cancel`, `GET /tasks/:id/stream` (SSE).
- Optional bearer-token auth via the `HARNESS_TOKEN` secret.
- Vitest suite against the Workers runtime with the stub model: 6 tests.

### Published

- First public release: `https://github.com/Mr-Process/burrow`
- Live at `https://harness-worker.jonathonpowell.workers.dev`
