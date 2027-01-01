---
name: observability
description: Find or add ctxpipe telemetry. Use for a request id, trace, log, metric, user, org, or job in HyperDX or ClickHouse, or AWS state through the audit role; for new spans, evlog fields, or metrics; or for localhost OTLP.
---

# Observability

Hosted stack: HyperDX at `hyperdx.ctxpipe.dev`, in the production AWS account (factory `machines/observability`). URLs, accounts, dashboards, MCP clients, and laptop OTLP: [USING.md](../../../ops/observability/USING.md). Attribute history: [ADR-011](../../../.ai/memory/decisions/ADR-011-backend-observability-otel.md).

## Find a signal

1. Take the id you have: response header `x-request-id` (`request.id`), a W3C `traceId`, `enduser.id` plus a time window, `ctxpipe.org.slug` / `ctxpipe.org.id`, or an OpenWorkflow run (`SpanName` `workflow_run.create`, `workflow_run.execute`, or `step_attempt.execute` on scope `openworkflow`). Correlate runs with `openworkflow.run.id`. Execution spans carry `ctxpipe.actor.type=job`. Each execution is its own trace, linked to `workflow_run.create`; step spans are children of that execution.
2. Name the environment: `production`, `pr-<digits>`, `observability`, or `local-<name>`. Dashboards and the shared filter: [USING.md](../../../ops/observability/USING.md#dashboards).
3. Read logs, traces (with the LLM prompt text), and metrics in HyperDX (MCP `hyperdx`). Then read AWS state through the audit role: CloudWatch Logs, ECS services and events, RDS, EC2. A process that exited before export: its CloudWatch lines are in HyperDX as `service.name=cloudwatch:<log group>`. URLs, keys and the audit profiles: [USING.md](../../../ops/observability/USING.md#agent-hosts).
4. Done when the failing span or log line is named, or the window is empty and the environment, service, and time range are written down.

Stay inside a few hours. `otel` parts older than 3 days sit on the cold bucket; a cold read fails within 120s when the bucket is down. Traces and logs stay 30 days, metrics 390.

```sql
SELECT Timestamp, ServiceName, SpanName, StatusCode, Duration, TraceId
FROM otel.otel_traces
WHERE Timestamp >= now() - INTERVAL 2 HOUR
  AND DeploymentEnvironment = 'production'
  AND ServiceName = 'backend'
  AND SpanAttributes['request.id'] = '<id>'
LIMIT 50
```

Time range first, then `DeploymentEnvironment`, then `ServiceName` or `TraceId`. Map lookups come after those. `Duration` is nanoseconds.

### Keys

One key per concept. Resource attributes: `service.name` (`backend`, `openworkflow`, `codesearch`, `ui`), `service.namespace=ctxpipe` on backend, codesearch, the UI server, and the UI relay, `deployment.environment`. Scope names are not `service.name`.

On ECS, the backend and the worker (`openworkflow`) also have `service.instance.id`: the id of the ECS task, from the task metadata endpoint. It is on their traces, metrics, and logs, and it is the last part of the name of the task's CloudWatch log stream (for example `backend/backend/<id>`). Outside ECS it is not set.

The UI server and the browser both send as `ui`. Use `telemetry.sdk.language` to tell them apart: `nodejs` is the UI server, `webjs` is the browser. The UI server writes one `SERVER` span for each request (`http.request.method`, `url.path`, `http.response.status_code`; none for the `/.otel` relay). For each `console.error`, such as an SSR render error, it sets that span to Error, adds an `exception` event, and writes a log with severity ERROR in the same trace. Of the error text, only an approved head is exported: an HTTP reason such as `Unauthorized`, a network code such as `ECONNRESET`, `Request failed (<status>)`, or a React error number. Other text is `{redacted}`, and the stack frames show where the error came from.

`deployment.environment` on backend traces, metrics, and logs, codesearch, the UI server, and the UI relay is `DEPLOYMENT_ENVIRONMENT` when that is set (`RAILWAY_ENVIRONMENT_NAME` is the fallback while Railway previews exist), otherwise `deployment.environment` from `OTEL_RESOURCE_ATTRIBUTES`, otherwise `production` when `NODE_ENV=production`, otherwise `development`.

| Key | Where it is set |
| --- | --- |
| `request.id` | Incoming `x-request-id` when it matches `^[A-Za-z0-9._:-]{1,128}$`; otherwise a new UUID. Echoed on every response. |
| `traceId` / `spanId` | Active span, top-level on the evlog event. There is no `trace_id` attribute. |
| `enduser.id` | User id from auth. Omitted for actor `org_api_key`. |
| `ctxpipe.org.id` / `ctxpipe.org.slug` | Org from auth. |
| `ctxpipe.mcp.org.slug_hash` | MCP tool and resource spans: hash of the org slug of the call (ADR-051). |
| `ctxpipe.actor.type` | `user`, `org_api_key`, `oauth_client`, `webhook`, `job`. |
| `ctxpipe.api_key.id` | Key id. The secret is not an attribute. |
| `ctxpipe.oauth.client_id` | OAuth client id. |
| `ctxpipe.mcp.tool` | MCP tool name on that request. |
| `ctxpipe.mcp.args` / `ctxpipe.mcp.query.length` / `ctxpipe.mcp.result.count` / `ctxpipe.mcp.result.top_score` | `mcp.tool` spans of the read tools: argument names (no values), query length, result count, and the best score (ADR-051 §9). No query text or hit ref. |
| `ctxpipe.conversation.id` | Conversation or thread id. |
| `ctxpipe.repository.id` / `ctxpipe.connection.id` | Present when the request or job input has them. |
| `ctxpipe.ingest.*` | Ingestion v2 (ADR-052). The spans are `ingestion.run`, `ingestion.shard`, and `ingestion.step`. `ingestion.run` has `source.sha`, `bundle`, `status`, `shards`, `ops`, `rejects`, `partial`, and `withheld`. It has `since`: `base` for a push run with a base (CTX-2110), then also `since.base_run`, `since.changed_paths`, `roots.unchanged`, and `instructions.changed`; else `full`, with the reason code in `since.reason` (`full_reingest`, `reingestion`, `no_version`, `no_base`, `bases_differ`, `no_roots`, `diff_unavailable`, `diff_too_large`). `ingestion.shard` has `steps.skipped`: the steps that the shard skipped, because their input did not change since the base. When a Workspace is refused (at assemble or at publish), the run span has the error status, `error.type` `workspace_refused`, `refused` (the count of refused Workspaces), and `refused.rules` (the fixed codes of the causes: a validator rule, a broker code, `merge_model`, `publish_failed`, `relinked`, or `refused`). A refused assemble publishes nothing to its Workspace. `ingestion.step` has `run.id`, `shard`, `step`, `skill`, `ref.base`, `ref.tip`, `ops`, `rejects`, `validation`, `attempts`, and `partial`. When the step takes the work of another execution, it also has `adopted` (`commit` or `tip`) and `adopted.ops`. It has `error.type` only when the step is `partial`. The model proxy writes an `ingestion.model_call` generation with token usage and `ctxpipe.ingest.run.id`. Its `gen_ai.usage.cost` is the gateway cost of the call. It is the same value that the run's `spendUsd` counts, so the sum of the spans of a run is its `spendUsd` (CTX-1522). When the gateway reports no cost, the span has the tokens at the fallback prices, `ctxpipe.ingest.model_call.cost_estimated` is true, and the proxy logs `ingestion-v2.model-cost-estimated`. The proxy adds the cost of each call to the step in the `ingest_model_costs` table before the sandbox gets the end of the answer. When the write fails, the proxy logs the error `ingestion-v2.model-cost-write-failed`, and the run's `spendUsd` is lower than the span sum by that call. When a step ends, its `costUsd` is the recorded cost of the calls of all its attempts, never the fixed prices of the OpenCode tokens. A model step with tokens and no recorded cost counts 0 and logs `ingestion-v2.model-cost-missing`. When the worker cannot read the recorded cost, it logs the error `ingestion-v2.model-cost-read-failed`, and the step counts 0 and as unknown. Each rejected op and each `partial` reason is a log event with `step` `ingestion-v2.op-rejected`, `ingestion-v2.step-partial`, `ingestion-v2.step-mostly-rejected`, or `ingestion-v2.partial`. `partial` counts the partial events of a Workspace: a publish with withheld files adds 1. `withheld` counts the withheld files. An `ingestion-v2.partial` event has `ingestionRunId`, `workspaceId`, and `reason`. For assemble and publish, it also has `ingestStep`. For a refused assemble or publish, `rules` lists the fixed codes of the cause: validator rules, `admission`, `run_tip`, `merge_paths`, `merge_model`, or `refused` (no code). A publish `reason` is `withheld`, `refused`, `failed`, or `relinked`. `withheld` means that the publish left merged files at the default-branch version, and the event has the file count in `withheld`. For each validator rule and reason of those files, the publish also logs one `ingestion-v2.publish-withheld` event with `rule`, `reason`, and the file count in `files`, with no path (CTX-1099). `relinked` means that the Workspace binding changed before the publish. A push run that waits for its publish turn ends when a newer push run of the same source is active (CTX-1040). Its status is `skipped` with the reason `superseded`, and `ctxpipe.ingest.wait.outcome` is `superseded`. It logs `ingestion-v2.superseded` with `newerRunId`. The `ingestion.step` span names the OpenWorkflow execution with `openworkflow.execution.attempt`. Each step event names it with `executionAttempt`, and names the worker process with `workerBootId`. After a lease loss, two executions of one child write events for the same steps. Use a rule for each step to remove the events of the stale execution. Find the `ingestion-v2.step-attempt-started` events of the same run (`ingestionRunId`), `shard`, and step (`ingestStep`). Drop an event when one of them has a higher `executionAttempt`. Do not keep only the highest `executionAttempt` of the run. Each claim adds one to it: also a wake after a park, a restart, and a retry. Thus a step that an earlier execution completed has only events with a lower value. An event with no `executionAttempt` cannot use this rule, so keep it. This occurs when the worker cannot read the run, or when no step checks the lease. A stale execution stops before its next step attempt and logs `ingestion-v2.execution-lease-lost`. While another execution has the run, a stale execution keeps the scratch folders for it. When the worker cannot read the run, the step logs `ingestion-v2.execution-lease-check-failed` and continues. When OpenWorkflow gives no worker id, the backend logs `openworkflow.worker_id_missing`, and no step checks the lease. At the step checkpoint, a stopped model step logs `ingestion-v2.step-checkpoint` with `ops` and `cursorMoved`; with 0 ops and no move of the cursor, the attempt fails at the time limit. A failed OpenWorkflow heartbeat logs `openworkflow.lease_extend_failed` with `workflowRunId` and the OpenWorkflow worker id (`workerId`). No span or log holds source text. |
| `ctxpipe.ingest.stat.*` | `ingestion.step` span: the counts that a skill script writes in `stats` of `patch.json` (ADR-052, revision 2026-10-29). `dependencies` writes `candidates.<type>`, `resolutions.<kind>`, `skipped.<reason>`, `roots.no_service`, and `gate.no_service` or `gate.no_candidates` when the scan gate starts no model. `apis` writes `gate.no_operations` when its gate starts no model (CTX-1801). `datasources-infra` writes `pairs.unwritten`: the claims that the writer could not write, for example in a full Service file. The host keeps at most 40 counts, each a whole number. A count has no path and no source text. The accepted ops are `ctxpipe.ingest.ops`, not a count here. |

HTTP on logs matches spans: `http.request.method`, `url.path` (no query string), `http.response.status_code`. A call this service made uses `upstream.status_code`. Wide-event `duration` is milliseconds.

A model call span has the model, the tokens and the cost (`gen_ai.request.model`, `gen_ai.usage.*`, `gen_ai.usage.cost` in USD) and keeps its prompt and completion text (`gen_ai.input.messages`, `gen_ai.output.messages`): HyperDX has them for 30 days. An `ingestion.model_call` span keeps no prompt or answer, because the checkout is customer source.

Rows already stored may still use `requestId`, `userId`, or `environment`. New writes use the table above.

## Localhost OTLP

Export stays off until `OTEL_EXPORTER_OTLP_*` is set. `pnpm dev` leaves it unset. Laptop collector and the opt-in shared collector: [USING.md](../../../ops/observability/USING.md#localhost-telemetry).

## Instrument

Add a span for a new I/O boundary, external call, job, or CPU stretch that has no span yet. The Hono server span, the outgoing `fetch` wrapper, and `dbTrace` already cover HTTP and Postgres. One span for a batch; a per-item loop gets a count on that span.

Name attributes from the key table, plus `ctxpipe.*` for a new product id of the same shape. Record `db.system.name`, `db.operation.name`, `db.collection.name`, `db.namespace`, and `db.query.text` (SQL text, capped at 2048 characters). Bound values stay off the span.

Logs go through evlog (`getLogger()` or `log` from `observability/logger.ts`). Wide events carry `step` and the attribution keys, with `traceId` and `spanId` on the top level. Copy attribution from the authenticated context (lesson: telemetry attribution from auth). Codesearch reads inbound baggage because the backend is the only caller. The backend's `tracedOutgoingFetch` forwards baggage only to internal origins. Third-party fetches get `traceparent` only. URLs on spans are `scheme://host/path`.

Metrics: a gauge for a current level, a counter for a cumulative count.

The backend and the worker report the gauge `process.memory.usage` (bytes, unit `By`): the resident memory (RSS) of the process at each metric export. The container memory limit counts this memory, not the V8 heap (`v8js.memory.*`, worker only). Group by `service.instance.id` to see one task.

When the worker process exits, the worker supervisor logs `openworkflow.worker-exited` to stderr with `code`, `signal`, and `workflowRunIds`: the workflow runs that the worker executed at that time, comma-separated. A worker that the kernel killed (out of memory) writes no log of its own, so use this line to find the runs that it held.

The worker (`service.name=openworkflow`) samples the queue depth of its namespace (runs that wait for a worker) once a minute and reports it as the gauge `openworkflow.queue.depth`, for the dashboard. Each worker task reports the same value, so take the maximum over tasks, not the sum. A hosted deployment (`DEPLOYMENT_ENVIRONMENT` set) also writes each sample as a CloudWatch EMF line on stdout (`ctxpipe` / `WorkerQueueDepth`, no dimensions). The worker autoscaling reads that metric.

Export stays off the request and job path. evlog logs go through `createDrainPipeline` (backend and codesearch), spans through the batch processor, metrics through the periodic reader. Never await a collector call in a handler, middleware, or job; a telemetry relay gets a short upstream timeout. Flush only on shutdown or before a script exits (`flushEvlog()`). An export failure never throws and never stops the process, also during the shutdown flush. The backend and the worker log it as `otlp.export-failed` with `signal` (`logs` or `traces and metrics`) and `code` (for example `ECONNREFUSED`), at most once a minute for each signal. `failedExports` is the count of failed exports since the last line. For logs, `droppedEvents` is the count of log events dropped since the last line; the log pipeline tries each batch three times before it drops it. A preview flush that fails goes to the same line.

A deployment name (`DEPLOYMENT_ENVIRONMENT`, else `RAILWAY_ENVIRONMENT_NAME`) that matches `pr-<digits>` uses flush-on-demand and `forceFlushOtel()` after the response or job. Production uses a 60s reader.

Tests sit next to the module. Assert telemetry through the OTel SDK in-memory exporters and outbound calls through msw: attribute names present; params, query strings, emails, and secrets absent. Mocking rules: root AGENTS.md → Testing.

### Workspace chat hang (composer spins, no assistant text)

Do **not** export Better Stack **CSV**. Mixed-service CSV drops HTTP `message`, splits TanStack ANSI across `info` rows, and hides the OpenCode 500 body.

1. Prefer HyperDX (MCP `hyperdx`) JSON/JSONL for `ServiceName=backend`. When the process never exported, use its CloudWatch lines (`service.name=cloudwatch:<log group>`). Better Stack only if you can export **JSON or JSONL**.
2. Filter `step` in (`opencode.chatStream`, `tanstack-workspace-chat`, `attach-chat-sandbox-handle`) plus the conversation `POST /:orgSlug/api/v1/conversations/:conversationId` `request.id`.
3. The conversation `POST` is **200** when the stream opens (~17–18s). That is not a successful turn. The chat-attempt event is a **second** row with `step=opencode.chatStream` after Hono emits the HTTP event.
4. If you see `[evlog] log.set() called after the wide event was emitted` dropping `step, conversationId, workspaceId, status, bodyExcerpt`, that deploy still writes to the sealed request logger — the chat-attempt fields never land.
5. The chat-attempt event must include `conversationId`, `status`, and `bodyExcerpt` (OpenCode/TanStack fatal). Grep `opencode.chatStream`, not `message == ""`.
6. Redact session tokens and emails before pasting. Do not add a second drain or a new env var.

Out of scope unless that body names them: codesearch `POST /search` 503 (Zoekt warmup) and `SANDBOX_PROVIDER=railway` fail-closed.

## Gotchas

- `@opentelemetry/sdk-node` does not patch `Bun.serve` or Bun's `fetch`. The server span is `backendOtelMiddleware`. The client span is `tracedOutgoingFetch`. pg, undici, net, dns, and fs auto-instrumentation is off; Postgres spans come from `dbTrace`.
- A PR flush exports after `span.end()`. An empty preview has no metric series until the next request or job.
- Under Bun there are no `v8js.*` runtime metrics.
- `AttributionUrlSpanProcessor` strips a Drizzle `params:` line from exception messages, stacks, and status text as the span ends. Bound values stay off the exported span when a library calls `recordException` with the original error.
