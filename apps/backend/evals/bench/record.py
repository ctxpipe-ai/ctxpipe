"""The recorder of OrgBench (phase 1, CTX-1664): one record for each run.

A record holds the score, the tokens, the cost, the wall time, the turns and
the tool calls of the transcript, the MCP proxy counts, and the MCP server
spans of the run. The recorder reads the spans from HyperDX (production), or
from the span files of the bench stack (the environment `local-bench`),
joined by the conversation id that the MCP proxy sends
(`x-ctxpipe-conversation-id`, the span attribute `ctxpipe.mcp.conversation.id`). A CTX run is valid only with
the proof of decision D5: no `knowledge_plane.fallback` log of the bench org
during the run, and a span for each tool call that the proxy forwarded. `analyze.py` reads the records.
"""

import collections
import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile
import time
import tomllib
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

# The provenance of a hit or a file of the MCP tools: `served: {branch, sha}`
# as JSON, or the same keys as indented text.
SERVED = re.compile(r'served"?\s*:\s*\{?\s*"?branch"?\s*:\s*"?([^\s",}]+)"?\s*,?\s*"?sha"?\s*:\s*"?([0-9a-f]{40})')

# The MCP tool error codes (apps/backend/src/mcp/framework/tool-errors.ts)
# that are errors of the arm's own service, not of the agent (ADR-075 decision 7).
OWN_SERVICE_CODES = {"internal", "too_many_requests", "judge_unavailable", "workspace_not_ready"}

# The graders whose reward needs the claims rubric of the judge panel (T3,
# T4), and the spend cap of one judgment (`taskset.ts judge`): run.py
# reserves it before the run. The judge reserves $0.25 for each of its
# three calls before it sends it.
PANEL_GRADERS = {"claims", "citations-and-claims"}
PANEL_CAP_USD = 0.8
BACKEND = Path(__file__).resolve().parents[2]
# The span and log files of the bench stack (stack.yaml, the service otel):
# the recorder reads the runs of the environment local-bench (the backend of
# the smoke check) and local-bench-NAME (a build of a generation) from them,
# and the runs of each other environment from HyperDX.
STACK_TELEMETRY = Path.home() / ".cache" / "ctxpipe-bench" / "stack" / "otel"
STACK_ENV = "local-bench"


def panel_problem():
    """Why the judge panel cannot run on this host, or None.

    The judge sends its calls to OpenRouter with the provider block of
    ADR-070, so it needs the OpenRouter key of the run and the provider
    allowlist of production.
    """
    if "openrouter.ai" not in os.environ.get("ANTHROPIC_BASE_URL", ""):
        return "the judge panel needs an OpenRouter model key (ANTHROPIC_BASE_URL on openrouter.ai)"
    if not os.environ.get("MODEL_PROVIDER_ALLOWLIST"):
        return "the judge panel needs MODEL_PROVIDER_ALLOWLIST (the provider allowlist of production)"
    return None


def panel_judgment(task_dir, facts):
    """The claims rubric of a run: `taskset.ts judge` on the host, with the
    answer that the verifier kept (`facts`, from `facts.json`). The judge
    normalizes the citations to source URLs and blinds the arm before the
    panel sees the answer (ADR-075 decision 8). It gets the model key of the
    run and the allowlist. A failed judgment has no reward, and it costs its
    full cap.

    The agent container can write the verifier folder of the trial, so the
    judge reads and writes only a new private folder of the host.
    """
    with tempfile.TemporaryDirectory(prefix="orgbench-judge-") as work:
        answer, out = Path(work) / "answer.md", Path(work) / "panel.json"
        answer.write_text(facts.get("answer", ""))
        env = {k: os.environ[k] for k in ("PATH", "HOME", "MODEL_PROVIDER_ALLOWLIST") if k in os.environ}
        env.update(
            MODEL_PROVIDER="openrouter",
            MODEL_PROVIDER_URL="https://openrouter.ai/api/v1",
            MODEL_PROVIDER_API_KEY=os.environ["ANTHROPIC_AUTH_TOKEN"],
        )
        command = ["bun", "--no-env-file", "evals/knowledge/cli.ts", "orgbench", "judge"]
        command += ["--task", str(Path(task_dir).resolve()), "--answer", str(answer), "--out", str(out)]
        command += ["--cap-usd", str(PANEL_CAP_USD)]
        done = subprocess.run(command, cwd=BACKEND, env=env, capture_output=True, text=True, check=False)
        if done.returncode == 0:
            return read_json(out)
        # Exit code 4: a Claude answer of the panel did not use the BYOK key (`taskset.ts`).
        return {"spentUsd": PANEL_CAP_USD, "error": done.stderr[-500:], "notByok": done.returncode == 4}


def read_trial_json(path):
    """A JSON file of a trial folder, which the agent container can write:
    only a regular file, never through a link (it could name a file of the
    host) and never a FIFO (its open or read could wait forever)."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return {}
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        return {}
    with os.fdopen(fd) as file:
        try:
            value = json.load(file)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


def byok_check(generations, model_id, *, unidentified=0, api=None, token=None, wait_seconds=120):
    """The BYOK check of a run: each Claude generation must come from Anthropic with the Anthropic key of the account.

    The CTO requires that each Claude call of OrgBench uses the Anthropic key
    of the account in OpenRouter (BYOK). The model gateway sends each Claude
    request only to Anthropic, and keeps the generation id of each answer
    (`generations` of spend.json). This reads the generation record of each
    id from OpenRouter (`GET /api/v1/generation`): its `provider_name` and
    `is_byok`. A record can come some minutes after the answer. An id with
    no record after `wait_seconds` (also after a 429, a 5xx or a connection
    error) is in `unread`: it is not shown to be BYOK yet, and the next
    invocation reads it again. An answer with no generation id
    (`unidentified`) is not shown to be BYOK, so it fails.
    A Claude answer through a model host that is not OpenRouter has no
    record to read, so it fails too. Returns None for a model that is not
    Claude; else the count of generations, the count read, the failures and
    the ids with no record yet.
    """
    base = os.environ.get("ANTHROPIC_BASE_URL", "").rstrip("/")
    token = token or os.environ.get("ANTHROPIC_AUTH_TOKEN")
    # `api`: a stand-in of the generation API in a test.
    api = api or (f"{base}/v1/generation" if base.startswith("https://openrouter.ai/") else None)
    if not model_id.startswith("anthropic/"):
        return None
    answers = len(generations) + unidentified
    if not token or not api:
        # No generation record to read: a Claude answer is not shown to be BYOK.
        failed = [{"id": None, "provider": None, "byok": None, "reason": f"{answers} Claude answers, and the model key is not an OpenRouter key: no generation record to read"}] if answers else []
        return {"generations": len(generations), "checked": 0, "notByok": failed, "unread": []}
    found, failed, pending = {}, [], [g for g in generations if isinstance(g, str)]
    for g in [g for g in pending if not re.fullmatch(r"gen-[A-Za-z0-9-]{1,80}", g)]:
        failed.append({"id": g[:100], "provider": None, "byok": None, "reason": "not a generation id"})
        pending.remove(g)
    deadline = time.time() + wait_seconds
    while pending:
        for g in list(pending):
            request = urllib.request.Request(f"{api}?id={g}", headers={"Authorization": f"Bearer {token}", "User-Agent": "orgbench-runner/1"})
            try:
                with urllib.request.urlopen(request, timeout=30) as response:
                    data = json.load(response)["data"]
            except urllib.error.HTTPError as error:
                # No record yet (404), or a limit or an error of OpenRouter: try again until the deadline.
                if error.code == 404 or error.code == 429 or error.code >= 500:
                    continue
                raise
            except (urllib.error.URLError, TimeoutError):
                continue
            found[g] = {"provider": data.get("provider_name"), "byok": data.get("is_byok")}
            pending.remove(g)
        if not pending or time.time() > deadline:
            break
        time.sleep(5)
    failed += [{"id": g, **r} for g, r in found.items() if r["provider"] != "Anthropic" or r["byok"] is not True]
    if unidentified:
        failed.append({"id": None, "provider": None, "byok": None, "reason": f"{unidentified} answers with no generation id"})
    return {"generations": len(generations), "checked": len(found), "notByok": failed, "unread": pending}


def hyperdx(tool, arguments):
    """Call a tool of the HyperDX MCP (ops/observability/USING.md, Agent hosts)."""
    headers = {
        "Authorization": f"Bearer {os.environ['HYPERDX_ACCESS_KEY']}",
        "CF-Access-Client-Id": os.environ["HYPERDX_CF_ACCESS_CLIENT_ID"],
        "CF-Access-Client-Secret": os.environ["HYPERDX_CF_ACCESS_CLIENT_SECRET"],
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        # Cloudflare refuses the default Python user agent.
        "User-Agent": "orgbench-recorder/1",
    }
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": arguments}}
    # HYPERDX_MCP_URL: another endpoint of the same MCP (a stand-in in a test).
    url = os.environ.get("HYPERDX_MCP_URL", "https://hyperdx.ctxpipe.dev/api/mcp")
    request = urllib.request.Request(url, json.dumps(body).encode(), headers)
    with urllib.request.urlopen(request, timeout=120) as response:
        text = response.read().decode()
    data = mcp_reply(text)
    content = data["result"]["content"][0]["text"]
    if data["result"].get("isError"):
        raise RuntimeError(content)
    return json.loads(content)


def hyperdx_sql(sql, started, ended):
    connection = hyperdx("clickstack_list_sources", {})["connections"][0]["id"]
    iso = lambda t: datetime.fromtimestamp(t, timezone.utc).isoformat()
    result = hyperdx("clickstack_sql", {"connectionId": connection, "sql": sql, "startTime": iso(started), "endTime": iso(ended)})
    return result["result"]["data"]


def otlp_records(folder, signal):
    """Each span (`traces`) or log record (`logs`) of the OTLP JSON files of
    the collector in `folder`, with its attributes in `attrs` and the
    `service.name` of its resource in `service`."""
    resources, scopes, records = {"traces": ("resourceSpans", "scopeSpans", "spans"), "logs": ("resourceLogs", "scopeLogs", "logRecords")}[signal]
    for path in sorted(folder.glob(f"{signal}*.jsonl")):
        with path.open(errors="replace") as file:
            for line in file:
                try:
                    message = json.loads(line)
                except ValueError:
                    continue  # the line that the collector writes now
                for resource in message.get(resources, []):
                    attributes = {a.get("key"): a.get("value", {}).get("stringValue") for a in resource.get("resource", {}).get("attributes", [])}
                    service, env = attributes.get("service.name"), attributes.get("deployment.environment")
                    for scope in resource.get(scopes, []):
                        for record in scope.get(records, []):
                            record["attrs"] = {
                                a["key"]: next(iter(a.get("value", {}).values()), None) for a in record.get("attributes", [])
                            }
                            record["service"] = service
                            record["env"] = env
                            yield record


def stack_telemetry(folder, conversation_id, org_slug, started, ended, env=STACK_ENV):
    """The counts of `server_spans` from the span and log files of the bench stack, for the backend of `env`.

    The builds of a generation write to the same files at the same time, each
    with its own environment, so only the records of `env` count.
    """
    traces = {
        span["traceId"] for span in otlp_records(folder, "traces")
        if span.get("name", "").startswith("mcp.tool") and span["attrs"].get("ctxpipe.mcp.conversation.id") == conversation_id
    }
    spans = [span for span in otlp_records(folder, "traces") if span.get("traceId") in traces]
    tool_spans = [span for span in spans if span.get("name", "").startswith("mcp.tool")]
    # As in HyperDX: the fallbacks during the run.
    window = (int(started * 1e9), int(ended * 1e9))
    fallbacks, logs_through = 0, 0
    for record in otlp_records(folder, "logs"):
        # Only the backend of `env` counts: a fallback of another build is
        # not a fallback of this run.
        if record["env"] != env:
            continue
        at = int(record.get("timeUnixNano") or record.get("observedTimeUnixNano") or 0)
        # Only the backend logs a fallback: a later log of codesearch does
        # not show that the logs of the backend are in the files.
        if record["service"] == "backend":
            logs_through = max(logs_through, at)
        fallbacks += (
            record["attrs"].get("step") == "knowledge_plane.fallback"
            and (record["attrs"].get("ctxpipe.org.slug") == org_slug or record.get("traceId") in traces)
            and window[0] <= at <= window[1]
        )
    return {
        "toolSpans": len(tool_spans),
        "tools": [span["attrs"].get("ctxpipe.mcp.tool") for span in tool_spans],
        "errors": [span["attrs"]["ctxpipe.mcp.error.code"] for span in tool_spans if span["attrs"].get("ctxpipe.mcp.error.code")],
        "jevCalls": sum(span.get("name") == "jev.decide" for span in spans),
        "clickhouseSpans": sum(span["attrs"].get("db.system.name") == "clickhouse" for span in spans),
        "modelCostUsd": sum(float(span["attrs"].get("gen_ai.usage.cost") or 0) for span in spans),
        "fallbackLogs": fallbacks,
        # The time of the newest log record of the backend: the logs of the run are in the
        # files when a record after its end is (run.py reads the Workspace
        # snapshot after each run, and the backend logs that request).
        "logsThrough": logs_through / 1e9,
    }


def server_spans(conversation_id, *, env, org_slug, started, ended, expected_calls):
    """The MCP server spans of one run and the D5 proof, from HyperDX, or
    from the span files of the bench stack for its environment.

    The backend exports spans in batches, so the recorder reads again until
    the spans of each forwarded tool call are there, for at most five minutes.
    """
    # The ids are ours (run.py, arms.json); check them anyway, because they go into SQL.
    for value in (conversation_id, env, org_slug):
        if not re.fullmatch(r"[A-Za-z0-9._-]+", value):
            raise ValueError(f"unsafe value for SQL: {value!r}")
    folder = STACK_TELEMETRY if env == STACK_ENV or env.startswith(f"{STACK_ENV}-") else None
    traces = (
        "SELECT DISTINCT TraceId FROM otel.otel_traces WHERE $__timeFilter(Timestamp)"
        f" AND DeploymentEnvironment = '{env}' AND SpanName LIKE 'mcp.tool%'"
        f" AND SpanAttributes['ctxpipe.mcp.conversation.id'] = '{conversation_id}'"
    )
    spans_sql = (
        "SELECT countIf(SpanName LIKE 'mcp.tool%') AS toolSpans,"
        " groupArrayIf(SpanAttributes['ctxpipe.mcp.tool'], SpanName LIKE 'mcp.tool%') AS tools,"
        " groupArrayIf(SpanAttributes['ctxpipe.mcp.error.code'], SpanName LIKE 'mcp.tool%' AND SpanAttributes['ctxpipe.mcp.error.code'] != '') AS errors,"
        " countIf(SpanName = 'jev.decide') AS jevCalls,"
        " countIf(SpanAttributes['db.system.name'] = 'clickhouse') AS clickhouseSpans,"
        " sum(toFloat64OrZero(SpanAttributes['gen_ai.usage.cost'])) AS modelCostUsd"
        f" FROM otel.otel_traces WHERE $__timeFilter(Timestamp) AND DeploymentEnvironment = '{env}' AND TraceId IN ({traces})"
    )
    # Each fallback of the bench org during the run counts, also one with no trace of the run.
    logs_sql = (
        "SELECT count() AS fallbackLogs FROM otel.otel_logs WHERE $__timeFilter(Timestamp)"
        f" AND DeploymentEnvironment = '{env}' AND LogAttributes['step'] = 'knowledge_plane.fallback'"
        f" AND (LogAttributes['ctxpipe.org.slug'] = '{org_slug}' OR TraceId IN ({traces}))"
    )
    deadline = time.time() + 300
    try:
        while True:
            if folder:
                spans = logs = stack_telemetry(folder, conversation_id, org_slug, started, ended, env)
            else:
                spans = hyperdx_sql(spans_sql, started - 60, max(time.time(), ended) + 60)[0]
            logged = not folder or spans["logsThrough"] >= ended
            if (int(spans["toolSpans"]) >= expected_calls and logged) or time.time() > deadline:
                break
            # The collector of the stack writes a batch within seconds.
            time.sleep(5 if folder else 20)
        if folder and not logged:
            raise ValueError("no log record after the end of the run, so a fallback log can be missing")
        if not folder:
            logs = hyperdx_sql(logs_sql, started, ended)[0]
    except (OSError, RuntimeError, KeyError, ValueError) as error:
        return {"error": f"{'the span files of the bench stack' if folder else 'HyperDX'}: {error}"}
    return {
        "toolSpans": int(spans["toolSpans"]),
        "tools": dict(collections.Counter(spans["tools"])),
        "errors": dict(collections.Counter(spans["errors"])),
        "jevCalls": int(spans["jevCalls"]),
        "clickhouseSpans": int(spans["clickhouseSpans"]),
        "planeFallbackLogs": int(logs["fallbackLogs"]),
        "modelCostUsd": round(float(spans["modelCostUsd"]), 6),
    }


def result_text(block):
    content = block.get("content")
    return content if isinstance(content, str) else " ".join(c.get("text", "") for c in content or [] if isinstance(c, dict))


def result_code(block):
    """The error code of an MCP error result: the code of a tool error, or `schema` for bad arguments."""
    text = result_text(block)
    # The MCP SDK refuses bad arguments before the tool runs: no span, only this text.
    if "-32602" in text or "Invalid arguments" in text:
        return "schema"
    # A tool error, as JSON or as indented text (`code: unknown_ref`).
    match = re.search(r'"?\bcode"?\s*:\s*"?([a-z_]+)', text)
    return match.group(1) if match else "other"


def transcript(stream_path):
    """The result event, the tool calls, the MCP error codes, the served snapshots, the tool text and the session tools of a Claude Code transcript."""
    result, tools, names, errors, text, served, init_tools = {}, collections.Counter(), {}, [], [], collections.Counter(), []
    if not stream_path.is_file():
        return result, tools, errors, served, "", init_tools
    for line in stream_path.read_text(errors="replace").splitlines():
        if not line.startswith("{"):
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if event.get("type") == "result":
            result = event
        if event.get("type") == "system" and event.get("subtype") == "init" and isinstance(event.get("tools"), list):
            init_tools = event["tools"]
        content = event.get("message", {}).get("content", [])
        for block in content if isinstance(content, list) else []:
            if block.get("type") == "tool_use":
                tools[block["name"]] += 1
                names[block["id"]] = block["name"]
                text.append(json.dumps(block.get("input")))
            if block.get("type") == "tool_result":
                text.append(json.dumps(block.get("content")))
                if names.get(block.get("tool_use_id"), "").startswith("mcp__"):
                    if block.get("is_error"):
                        errors.append(result_code(block))
                    served.update(f"{branch}@{sha}" for branch, sha in SERVED.findall(result_text(block)))
    return result, tools, errors, served, "\n".join(text), init_tools


def tree_hash(folder):
    """The hash of each path and its bytes below `folder`: a task folder in a cache key."""
    digest = hashlib.sha256()
    for path in sorted(p for p in folder.rglob("*") if p.is_file()):
        digest.update(str(path.relative_to(folder)).encode() + b"\0" + path.read_bytes() + b"\0")
    return digest.hexdigest()


def task_config(task_dir):
    """The task.toml of a task; run.py and analyze.py read its `[metadata]` (README.md)."""
    path = task_dir / "task.toml"
    return tomllib.loads(path.read_text()) if path.is_file() else {}


def run_key(run):
    """The identity of a run in a run folder: a new attempt of the same key replaces the record."""
    return (run["model"], run["arm"], run["task"], run["trial"], run["repos"])


def mcp_reply(text):
    """The JSON-RPC message of an MCP reply: server-sent events or plain JSON."""
    return json.loads(next(line[5:] for line in text.splitlines() if line.startswith("data:")) if "data:" in text else text)


def workspace_snapshot(mcp_url, key, org, workspace):
    """The `branch@sha` that the Workspace serves now: `list_files` of the root names it (`served`)."""
    # The MCP proxy of a trial reaches a backend on the host as
    # host.docker.internal; run.py, on the host, reaches it as 127.0.0.1.
    mcp_url = mcp_url.replace("://host.docker.internal:", "://127.0.0.1:", 1)
    headers = {"x-api-key": key, "Content-Type": "application/json", "Accept": "application/json, text/event-stream", "User-Agent": "orgbench-runner/1"}
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "list_files", "arguments": {"org": org, "workspace": workspace, "path": "", "excludeRepositories": []}}}
    try:
        with urllib.request.urlopen(urllib.request.Request(mcp_url, json.dumps(body).encode(), headers), timeout=60) as response:
            text = response.read().decode()
        data = mcp_reply(text)
        match = SERVED.search(" ".join(c.get("text", "") for c in data["result"]["content"]))
    except (OSError, ValueError, KeyError, StopIteration) as error:
        return f"error: {error}"
    return f"{match.group(1)}@{match.group(2)}" if match else "error: no served field"


def gold_seen(task_dir, tool_text):
    """The gold files that a tool call named or returned (the path, or the path in its repository)."""
    meta = task_config(task_dir).get("metadata", {})
    seen = []
    for ref in meta.get("gold_context", []):
        path = ref.split("#")[0]
        inner = path.split("/", 2)[2] if path.startswith("repos/") else path
        if inner in tool_text:
            seen.append(ref)
    return seen, len(meta.get("gold_context", []))


def read_json(path):
    return json.loads(path.read_text()) if path.is_file() else {}


def record_run(*, out, run_id, model, arm, task, trial, attempt, repos, cap_usd, mcp, started, ended, telemetry_env, org_slug, task_dir, snapshot):
    trials = sorted((out / "jobs" / run_id).glob("*/agent"))
    trial_dir = trials[0].parent if trials else out / "jobs" / run_id
    result, tools, mcp_errors, served, tool_text, init_tools = transcript(trial_dir / "agent" / "claude-code.txt")
    usage = result.get("usage", {})
    reward_path = trial_dir / "verifier" / "reward.txt"
    exception = (read_json(trial_dir / "result.json").get("exception_info") or {}).get("exception_type")
    gateway = read_json(out / "gateway" / run_id / "spend.json")
    proxy = read_json(out / "mcp" / run_id / "calls.json") if mcp else {}
    # Each tool call that the server answered has a span, except a call with
    # bad arguments: the MCP SDK refuses it before the tool runs.
    expected_spans = proxy.get("toolCallsAnswered", 0) - mcp_errors.count("schema")
    server = {}
    if mcp:
        server = server_spans(run_id, env=telemetry_env, org_slug=org_slug, started=started, ended=ended, expected_calls=expected_spans)
    statuses = proxy.get("statuses", {})
    own_service = (
        sum(n for code, n in statuses.items() if code == "429" or code.startswith("5"))
        + proxy.get("timeouts", 0) + proxy.get("connectionErrors", 0)
        + sum(code in OWN_SERVICE_CODES for code in mcp_errors)
    )
    error = exception or (None if result else "no result event") or (None if reward_path.is_file() else "no reward")
    # The arm's own service errors count as failures; model API errors and
    # harness crashes are infrastructure and run again (ADR-075 decision 7).
    # An agent that stops at its turn, dollar or time limit fails the task
    # (Claude Code then exits with an error, and Harbor can raise).
    limit = (
        str(result.get("subtype", "")).startswith("error_max")
        or gateway.get("refused")
        or exception == "AgentTimeoutError"
    )
    if own_service:
        error_class = "own-service"
    elif limit:
        error_class = None
    elif error or (result.get("is_error") and "API Error" in str(result.get("result"))):
        error_class = "infra"
    else:
        error_class = None
    raw = float(reward_path.read_text()) if reward_path.is_file() else None
    panel = None
    facts = read_trial_json(trial_dir / "verifier" / "facts.json")
    # An own-service error fails the run whatever the answer says, so it needs
    # no judgment.
    if raw is not None and error_class != "own-service" and facts.get("needsPanel"):
        panel = panel_judgment(task_dir, facts)
        if panel.get("reward") is None:
            # The judge is no part of the arm: a failed judgment runs again.
            error, error_class, raw = "panel judge failed", "infra", None
        else:
            raw = panel["reward"]
    invalid = []
    if mcp:
        if "error" in server:
            invalid.append(server["error"])
        else:
            if server["planeFallbackLogs"]:
                invalid.append(f"{server['planeFallbackLogs']} knowledge_plane.fallback logs")
            if server["toolSpans"] < expected_spans:
                invalid.append(f"{server['toolSpans']} tool spans for {expected_spans} answered calls with valid arguments")
    seen, gold_count = gold_seen(task_dir, tool_text)
    return {
        "runId": run_id,
        "model": model,
        "arm": arm,
        "task": task,
        "trial": trial,
        "attempt": attempt,
        "repos": repos,
        # An own-service error fails the run whatever the grader says, and a
        # run with no reward that is not infrastructure fails the task.
        "score": 0.0 if error_class == "own-service" or (raw is None and error_class is None) else raw,
        "rawScore": raw,
        "facts": facts.get("facts"),
        # The claims rubric of the judge panel (T3, T4): the score of each
        # claim, and the spend of the judgment.
        "panel": panel and {"claims": panel.get("claims"), "citation": panel.get("citation"), "error": panel.get("error"), "notByok": panel.get("notByok", False)},
        "panelCostUsd": panel and panel.get("spentUsd", 0),
        "tokens": {
            "input": usage.get("input_tokens", 0),
            "output": usage.get("output_tokens", 0),
            "cacheRead": usage.get("cache_read_input_tokens", 0),
            "cacheWrite": usage.get("cache_creation_input_tokens", 0),
        },
        "claudeCodeCostUsd": result.get("total_cost_usd"),
        "gatewayCostUsd": gateway.get("usd"),
        "gatewayRequests": gateway.get("requests"),
        "gatewayRefused": gateway.get("refused"),
        # The OpenRouter generation of each answer (the BYOK check of run.py).
        "generations": gateway.get("generations", []),
        "unidentifiedAnswers": gateway.get("unidentified", 0),
        # Claude Code tool search: the tool `ToolSearch` is in the tools of the
        # session (the init event), and the MCP tools are deferred.
        "toolSearch": "ToolSearch" in init_tools,
        "runCapUsd": cap_usd,
        "turns": result.get("num_turns"),
        "agentSeconds": round(result.get("duration_ms", 0) / 1000, 1),
        "wallSeconds": round(ended - started, 1),
        "stopReason": result.get("subtype"),
        "toolCalls": dict(tools),
        "mcpCalls": sum(n for name, n in tools.items() if name.startswith("mcp__")),
        "mcpErrors": dict(collections.Counter(mcp_errors)),
        "argErrors": sum(code not in OWN_SERVICE_CODES and code != "other" for code in mcp_errors),
        "ownServiceErrors": own_service,
        "goldSeen": seen,
        "goldCount": gold_count,
        # The snapshot that the CTX arm read: `branch@sha` of each served hit
        # or file (the Workspace branch, or the pinned commit of a repository).
        "served": dict(served),
        # The Workspace snapshot before and after the run (`list_files`), also
        # for a run whose results name no snapshot.
        "snapshot": snapshot,
        "proxy": proxy,
        "server": server,
        "valid": not invalid,
        "invalidReasons": invalid,
        "error": error,
        "errorClass": error_class,
        "trialDir": str(trial_dir),
    }


def run_cost(run):
    """The spend of a run: the agent, the model calls of the server, and the judge panel.

    The agent spend is the total of the model gateway, which also counts the
    model requests that did not come from Claude Code. A run with no gateway
    total uses the Claude Code cost, and a run with neither counts as its full cap.
    """
    agent = run.get("gatewayCostUsd")
    if agent is None:
        agent = run["claudeCodeCostUsd"]
    return (run["runCapUsd"] if agent is None else agent) + run["server"].get("modelCostUsd", 0) + (run.get("panelCostUsd") or 0)
