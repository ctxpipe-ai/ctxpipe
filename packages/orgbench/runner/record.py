"""The recorder of OrgBench (phase 1, CTX-1664): one record for each run.

A record holds the score, the tokens, the cost, the wall time, the turns and
the tool calls of the transcript, the MCP proxy counts, and the MCP server
spans of the run. The recorder reads the spans from HyperDX (production), or
from the span files of the bench stack (the environment `local-bench`),
joined by the conversation id that the MCP proxy sends
(`x-ctxpipe-conversation-id`, the span attribute `ctxpipe.mcp.conversation.id`).
A CTX run is valid only with a span for each tool call that the proxy
forwarded. `analyze.py` reads the records.
"""

import collections
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from rovo_load import vendor_citations

# The provenance of a hit or a file of the MCP tools: `served: {branch, sha}`
# as JSON, or the same keys as indented text.
SERVED = re.compile(r'served"?\s*:\s*\{?\s*"?branch"?\s*:\s*"?([^\s",}]+)"?\s*,?\s*"?sha"?\s*:\s*"?([0-9a-f]{40})')

# The MCP tool error codes (apps/backend/src/mcp/framework/tool-errors.ts)
# that are errors of the arm's own service, not of the agent (ADR-075 decision 7).
OWN_SERVICE_CODES = {"internal", "too_many_requests", "judge_unavailable", "workspace_not_ready"}

# The graders whose reward needs the claims rubric of the judge panel (T3,
# T4), and the spend cap of one judgment (`src/judge-cli.ts`): run.py
# reserves it before the run. The judge reserves $0.25 for each of its
# three calls before it sends it.
PANEL_GRADERS = {"claims", "citations-and-claims"}
PANEL_CAP_USD = 0.8
JUDGE = Path(__file__).resolve().parents[1] / "src" / "judge-cli.ts"
# The span and log files of the bench stack (stack.yaml, the service otel):
# the recorder reads the runs of the environment local-bench (the backend of
# the smoke check) and local-bench-NAME (a build of a generation) from them,
# and the runs of each other environment from HyperDX.
STACK_TELEMETRY = Path.home() / ".cache" / "ctxpipe-bench" / "stack" / "otel"
STACK_ENV = "local-bench"


def direct_key():
    """The direct Anthropic key of the run, or None for a run through OpenRouter.

    Both at a time is an error: a run that must have the BYOK check would
    lose it when the host also has a direct key.
    """
    key = os.environ.get("ANTHROPIC_API_KEY")
    if key and os.environ.get("ANTHROPIC_AUTH_TOKEN"):
        raise SystemExit("set ANTHROPIC_AUTH_TOKEN (an OpenRouter key) or ANTHROPIC_API_KEY (a direct Anthropic key), not both")
    return key or None


def panel_problem():
    """Why the judge panel cannot run on this host, or None.

    The judge sends its calls to OpenRouter with the provider block of
    ADR-070, so it needs an OpenRouter key and the provider allowlist of
    production. With a direct Anthropic key, only its Claude call goes to
    Anthropic.
    """
    if direct_key():
        if not os.environ.get("OPENROUTER_API_KEY"):
            return "the judge panel needs OPENROUTER_API_KEY: two of its three models are not Claude"
    elif "openrouter.ai" not in os.environ.get("ANTHROPIC_BASE_URL", ""):
        return "the judge panel needs an OpenRouter model key (ANTHROPIC_BASE_URL on openrouter.ai)"
    if not os.environ.get("MODEL_PROVIDER_ALLOWLIST"):
        return "the judge panel needs MODEL_PROVIDER_ALLOWLIST (the provider allowlist of production)"
    return None


def panel_judgment(task_dir, facts, cap_usd):
    """The claims rubric of a run: `src/judge-cli.ts` on the host, with the
    answer that the verifier kept (`facts`, from `facts.json`). The judge
    normalizes the citations to source URLs and blinds the arm before the
    panel sees the answer (ADR-075 decision 8). It gets the model keys of the
    run and the allowlist. A failed judgment has no reward, and it costs what
    its calls cost.

    The agent container can write the verifier folder of the trial, so the
    judge reads and writes only a new private folder of the host.
    """
    with tempfile.TemporaryDirectory(prefix="orgbench-judge-") as work:
        answer, out = Path(work) / "answer.md", Path(work) / "panel.json"
        answer.write_text(facts.get("answer", ""))
        direct = direct_key()
        env = {k: os.environ[k] for k in ("PATH", "HOME", "MODEL_PROVIDER_ALLOWLIST") if k in os.environ}
        env.update(
            MODEL_PROVIDER_API_KEY=os.environ["OPENROUTER_API_KEY" if direct else "ANTHROPIC_AUTH_TOKEN"],
            **({"ANTHROPIC_API_KEY": direct} if direct else {}),
            # The secret scrub of each judge call (src/scrub.ts): a package of
            # requirements.txt puts the binary beside the Python of the runner.
            ORGBENCH_SCRUBBER=str(Path(sys.executable).parent / "kingfisher"),
        )
        command = ["node", str(JUDGE)]
        command += ["--task", str(Path(task_dir).resolve()), "--answer", str(answer), "--out", str(out)]
        command += ["--cap-usd", f"{cap_usd:.4f}"]
        done = subprocess.run(command, env=env, capture_output=True, text=True, check=False)
        if done.returncode == 0:
            return read_json(out)
        # A failed judgment writes only its spend. Without it, the spend is not known: the full cap.
        # Exit code 4: a Claude answer of the panel did not use the BYOK key (`src/judge-cli.ts`).
        return {"spentUsd": read_json(out).get("spentUsd", cap_usd), "error": done.stderr[-500:], "notByok": done.returncode == 4}


def read_trial_text(path):
    """A file of a trial folder, which the agent container can write, or None:
    only a regular file, never through a link (it could name a file of the
    host) and never a FIFO (its open or read could wait forever)."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        return None
    with os.fdopen(fd, errors="replace") as file:
        return file.read()


def read_trial_json(path):
    """A JSON file of a trial folder (`read_trial_text`), or {}."""
    try:
        value = json.loads(read_trial_text(path) or "")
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
    Claude, and for a run with a direct Anthropic key; else the count of generations, the count read, the failures and
    the ids with no record yet.
    """
    base = os.environ.get("ANTHROPIC_BASE_URL", "").rstrip("/")
    token = token or os.environ.get("ANTHROPIC_AUTH_TOKEN")
    # `api`: a stand-in of the generation API in a test.
    api = api or (f"{base}/v1/generation" if base.startswith("https://openrouter.ai/") else None)
    if not model_id.startswith("anthropic/") or direct_key():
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
    request = urllib.request.Request("https://hyperdx.ctxpipe.dev/api/mcp", json.dumps(body).encode(), headers)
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


def otlp_spans(folder):
    """Each span of the OTLP JSON files of the collector in `folder`, with
    its attributes in `attrs`."""
    for path in sorted(folder.glob("traces*.jsonl")):
        with path.open(errors="replace") as file:
            for line in file:
                try:
                    message = json.loads(line)
                except ValueError:
                    continue  # the line that the collector writes now
                for resource in message.get("resourceSpans", []):
                    for scope in resource.get("scopeSpans", []):
                        for span in scope.get("spans", []):
                            span["attrs"] = {
                                a["key"]: next(iter(a.get("value", {}).values()), None) for a in span.get("attributes", [])
                            }
                            yield span


def stack_telemetry(folder, conversation_id):
    """The counts of `server_spans` from the span files of the bench stack."""
    traces = {
        span["traceId"] for span in otlp_spans(folder)
        if span.get("name", "").startswith("mcp.tool") and span["attrs"].get("ctxpipe.mcp.conversation.id") == conversation_id
    }
    spans = [span for span in otlp_spans(folder) if span.get("traceId") in traces]
    tool_spans = [span for span in spans if span.get("name", "").startswith("mcp.tool")]
    return {
        "toolSpans": len(tool_spans),
        "tools": [span["attrs"].get("ctxpipe.mcp.tool") for span in tool_spans],
        "errors": [span["attrs"]["ctxpipe.mcp.error.code"] for span in tool_spans if span["attrs"].get("ctxpipe.mcp.error.code")],
        "jevCalls": sum(span.get("name") == "jev.decide" for span in spans),
        "clickhouseSpans": sum(span["attrs"].get("db.system.name") == "clickhouse" for span in spans),
        "modelCostUsd": sum(float(span["attrs"].get("gen_ai.usage.cost") or 0) for span in spans),
    }


def server_spans(conversation_id, *, env, started, ended, expected_calls):
    """The MCP server spans of one run, from HyperDX, or from the span files
    of the bench stack for its environment.

    The backend exports spans in batches, so the recorder reads again until
    the spans of each forwarded tool call are there, for at most five minutes.
    """
    # The ids are ours (run.py, arms.json); check them anyway, because they go into SQL.
    for value in (conversation_id, env):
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
    deadline = time.time() + 300
    try:
        while True:
            if folder:
                spans = stack_telemetry(folder, conversation_id)
            else:
                spans = hyperdx_sql(spans_sql, started - 60, max(time.time(), ended) + 60)[0]
            if int(spans["toolSpans"]) >= expected_calls or time.time() > deadline:
                break
            # The collector of the stack writes a batch within seconds.
            time.sleep(5 if folder else 20)
    except (OSError, RuntimeError, KeyError, ValueError) as error:
        return {"error": f"{'the span files of the bench stack' if folder else 'HyperDX'}: {error}"}
    return {
        "toolSpans": int(spans["toolSpans"]),
        "tools": dict(collections.Counter(spans["tools"])),
        "errors": dict(collections.Counter(spans["errors"])),
        "jevCalls": int(spans["jevCalls"]),
        "clickhouseSpans": int(spans["clickhouseSpans"]),
        "modelCostUsd": round(float(spans["modelCostUsd"]), 6),
    }


def result_text(block):
    content = block.get("content")
    return content if isinstance(content, str) else " ".join(c.get("text", "") for c in content or [] if isinstance(c, dict))


def refused_input(text):
    """Whether a tool result refuses the input of the call: the MCP SDK (`-32602`) or Claude Code (`InputValidationError`)."""
    return bool(re.search(r"-32602|Invalid arguments|InputValidationError", text))


def error_code(text):
    """The error code of the text of an MCP error result: the code of a tool error, or `schema` for bad arguments."""
    # The MCP SDK refuses bad arguments before the tool runs: no span, only this text.
    if refused_input(text):
        return "schema"
    # A tool error, as JSON or as indented text (`code: unknown_ref`).
    match = re.search(r'"?\bcode"?\s*:\s*"?([a-z_]+)', text)
    return match.group(1) if match else "other"


# The list of hits of a search or list tool: empty when the tool found nothing.
HIT_LISTS = {"search_code": "files", "search_knowledge": "hits", "list_files": "entries"}


def empty_result(name, block):
    """Whether an MCP result of `search_code`, `search_knowledge` or `list_files` has no hit."""
    key = HIT_LISTS.get(name.split("__")[-1])
    if key is None or block.get("is_error"):
        return False
    try:
        data = json.loads(result_text(block))
    except ValueError:
        return False
    return isinstance(data, dict) and data.get(key) == []


def transcript(stream_path):
    """The result event, the tool call counts, the served snapshots, the calls, the session tools, the empty results and the MCP servers of the session of a Claude Code transcript.

    Each call has its name, its input, its result text and its error flag, in
    the order of the transcript, and its `response`: the number of its
    assistant message (1, 2, …). Parallel calls are blocks of one message, so
    they share the number. A `ToolSearch` call also has the tools that it
    loaded (`loaded`). The MCP servers are the name and the status of each
    server at the start of the session (`mcp_servers` of the init event).
    """
    result, tools, calls, served, init_tools, empty = {}, collections.Counter(), {}, collections.Counter(), [], 0
    init_servers, responses = [], {}
    if not stream_path.is_file():
        return result, tools, served, [], init_tools, None, init_servers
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
            init_servers = [s for s in event.get("mcp_servers") or [] if isinstance(s, dict)]
        response = None
        if event.get("type") == "assistant":
            # Claude Code writes each block of a message as its own event, with the id of the message.
            message_id = event.get("message", {}).get("id") or f"event-{len(responses)}"
            response = responses.setdefault(message_id, len(responses) + 1)
        content = event.get("message", {}).get("content", [])
        for block in content if isinstance(content, list) else []:
            if block.get("type") == "tool_use":
                tools[block["name"]] += 1
                calls[block["id"]] = {"name": block["name"], "input": block.get("input") or {}, "result": "", "error": False, "response": response}
            if block.get("type") == "tool_result" and (call := calls.get(block.get("tool_use_id"))):
                call["result"], call["error"] = result_text(block), bool(block.get("is_error"))
                if call["name"] == "ToolSearch" and isinstance(block.get("content"), list):
                    call["loaded"] = [c.get("tool_name") for c in block["content"] if isinstance(c, dict) and c.get("type") == "tool_reference"]
                if mcp_server(call["name"]):
                    empty += empty_result(call["name"], block)
                    served.update(f"{branch}@{sha}" for branch, sha in SERVED.findall(call["result"]))
    return result, tools, served, list(calls.values()), init_tools, empty, init_servers


def mcp_server(name):
    """The MCP server of a tool name (`mcp__github__issue_read`: `github`), else None."""
    return name.split("__")[1] if isinstance(name, str) and name.startswith("mcp__") else None


def routes(call, requested):
    """The sources that a call reads: the MCP server of an MCP tool, or each source twin service that a Bash request (curl, wget) names.

    A Bash request counts only for a service whose twin answered a request
    in the run (`requested`): a command that only names the host is no use.
    """
    if server := mcp_server(call["name"]):
        return {server}
    command = str(call["input"].get("command", "")) if call["name"] == "Bash" else ""
    if not re.search(r"\b(curl|wget)\b", command):
        return set()
    # The aliases of the source twin of the arm tools, and the service of each.
    hosts = {"github-snapshot": "github", "zulip-snapshot": "zulip", "lists-snapshot": "mail", "atlassian-snapshot": "atlassian"}
    return {service for host, service in hosts.items() if host in command and service in requested}


def provider_facts(calls, proxy, twin, mcp, vendor):
    """The calls and the errors of each source of a run, apart (OrgBench 1.1). The record derives its totals from them.

    Each MCP server has its calls, its error codes, its argument errors and
    its own-service errors. The ctxpipe MCP (`mcp`) also has the 5xx,
    timeouts and connection errors of its proxy, and an entry with no call.
    The hosted Atlassian server of the arm tools-rovo (`vendor`) is the
    vendor's: it has no own-service error. The Zulip API and the list
    archive have the requests of the source twin; the 5xx of the twin are
    `sourceTwin`.
    """
    out = {}
    for call in calls:
        if server := mcp_server(call["name"]):
            entry = out.setdefault(server, {"calls": 0, "errors": collections.Counter()})
            entry["calls"] += 1
            if call["error"]:
                entry["errors"][error_code(call["result"])] += 1
    if mcp:
        out.setdefault("ctxpipe", {"calls": 0, "errors": collections.Counter()})
    for name, entry in out.items():
        codes = entry["errors"]
        entry |= {
            "errors": dict(codes),
            "argErrors": sum(n for code, n in codes.items() if code not in OWN_SERVICE_CODES and code != "other"),
            "ownServiceErrors": 0 if vendor and name == "atlassian" else sum(n for code, n in codes.items() if code in OWN_SERVICE_CODES),
        }
    if mcp:
        statuses = proxy.get("statuses", {})
        out["ctxpipe"]["ownServiceErrors"] += sum(n for code, n in statuses.items() if code.startswith("5")) + proxy.get("timeouts", 0) + proxy.get("connectionErrors", 0)
    for service in ("zulip", "mail"):
        if requests := sum((twin.get(service) or {}).values()):
            out[service] = {"calls": requests}
    if errors := sum(n for code, n in (twin.get("statuses") or {}).items() if code.startswith("5")):
        out["sourceTwin"] = {"ownServiceErrors": errors}
    return out


def server_states(required, init_servers, init_tools, calls, proxy):
    """The state of each MCP server of the arm in a run.

    - `connected`: connected at the start of the session.
    - `late`: pending at the start, and then seen: a call of it, a tool of it
      that `ToolSearch` loaded, or (ctxpipe) a 2xx answer of its proxy.
    - `recovered`: failed or absent at the start, and then called, or loaded
      by `ToolSearch`. For ctxpipe, a 2xx of the proxy counts only for a tool
      call: the proxy also answers the `initialize` of a client that gave up.
    - `unconfirmed`: pending at the start, and never seen. Claude Code
      connects a server after the start, and an agent that does not need a
      server never shows it, so the run stays valid.
    - `missing`: failed or absent at the start, and never seen: the run did
      not have that server.
    """
    status = {s.get("name"): s.get("status") for s in init_servers}
    seen = {mcp_server(name) for name in init_tools} | {mcp_server(c["name"]) for c in calls}
    seen |= {mcp_server(name) for c in calls for name in c.get("loaded") or []}
    if proxy.get("toolCallsAnswered", 0):
        seen.add("ctxpipe")
    handshake = any(code.startswith("2") for code in proxy.get("statuses", {}))
    states = {}
    for name in required:
        if status.get(name) == "connected":
            states[name] = "connected"
        elif status.get(name) == "pending":
            states[name] = "late" if name in seen or (name == "ctxpipe" and handshake) else "unconfirmed"
        else:
            states[name] = "recovered" if name in seen else "missing"
    return states, status


def choice(calls, states, twin):
    """The choice of the agent between the routes of a run of an arm of OrgBench 1.1 (tools-neutral, tools+ctx).

    - `selected`: for each MCP server, the tools that `ToolSearch` loaded
      (the agent picked the tool, and did not call it yet).
    - `firstSelection`, `firstUse`: the first assistant message (`response`)
      that loaded a tool, or that called a source, with each source of that
      message: parallel calls are one message.
    - `firstCtxpipeUse`: the first message that called ctxpipe, or None.
    """
    requested = {service for service, routes_of in twin.items() if service != "statuses" and isinstance(routes_of, dict) and sum(routes_of.values())}
    selected, picks, uses = collections.Counter(), collections.defaultdict(set), collections.defaultdict(set)
    for call in calls:
        if call["name"] == "ToolSearch":
            loaded = [server for name in call.get("loaded") or [] if (server := mcp_server(name))]
            selected.update(loaded)
            picks[call["response"]] |= set(loaded)
        uses[call["response"]] |= routes(call, requested)
    first = lambda groups: next(({"response": r, "providers": sorted(p)} for r, p in sorted(groups.items()) if p), None)
    return {
        "servers": states,
        "selected": dict(selected),
        "firstSelection": first(picks),
        "firstUse": first(uses),
        "firstCtxpipeUse": next((r for r, p in sorted(uses.items()) if "ctxpipe" in p), None),
    }


# The roots of the records arms that the report names; each other root is a repository.
RECORDS_ROOTS = ("PR", "chat", "workspace")


def records_facts(calls):
    """The facts of a run of a records arm (RUNNER.md, "The records arms") that the record has nowhere else.

    - `roots`: the calls of `records` by the root of their path: `all` (a
      search or a list with no path), `PR`, `chat`, `workspace`, or `repo`.
      A call that the server refused (a path out of the roots of the arm)
      reads no root.
    - `trackerFailures`: the answers `Tracker read failed:`, an error of the bench.

    The calls of each tool are in `toolCalls`, the calls of each server in
    `providers`, and the turn limit in `stopReason`.
    """
    roots = collections.Counter()
    for call in calls:
        if call["name"].startswith("mcp__records__") and not call["result"].startswith("Invalid path or query."):
            path = str(call["input"].get("path") or "").strip().strip("/")
            root = path.split("/")[0]
            roots["all" if not path else root if root in RECORDS_ROOTS else "repo"] += 1
    return {
        "roots": dict(roots),
        "trackerFailures": sum(c["name"].startswith("mcp__tracker__") and c["result"].startswith("Tracker read failed:") for c in calls),
    }


# A pull request that an answer of a records arm cites by its records path:
# `PR/<repo>/<number>.md`, also after `records/` or `/`, and with a line.
RECORDS_PULL = re.compile(r"(?<![\w./-])(?:records/|/)?PR/([\w.-]+)/(\d+)\.md(?:(?::|#L)\d+(?:-L?\d+)?)?")


def records_citations(text, owner):
    """An answer of a records arm with each `PR/` path as the URL of its pull request.

    The grader and the judge count a pull request by its URL or its mirror
    path, and the judge must not see the arm. The arms with ctxpipe cite a
    pull request by its mirror path, which counts; so a records path counts
    too. A bare `<repo>#<n>` stays: no arm gets a point for it.
    """
    return RECORDS_PULL.sub(lambda m: f"https://github.com/{owner}/{m.group(1)}/pull/{m.group(2)}", text)


def tree_hash(folder):
    """The hash of each path and its bytes below `folder`: a task folder in a cache key."""
    digest = hashlib.sha256()
    for path in sorted(p for p in folder.rglob("*") if p.is_file()):
        digest.update(str(path.relative_to(folder)).encode() + b"\0" + path.read_bytes() + b"\0")
    return digest.hexdigest()


def task_config(task_dir):
    """The task.toml of a task; run.py and analyze.py read its `[metadata]` (RUNNER.md)."""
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


def gold_items(task_dir):
    """The gold sources of a task, each with the patterns that name it in a tool call or a tool result.

    A file of a repository (`repos/<repo>/<path>`) is named by its path in the
    repository. An issue, a pull request or a chat topic of the context repo
    is named by its path in the mirror (`github/issues/zulip/zulip/24044`), by
    its GitHub URL (`gold_urls`), or, for a topic, by the id of its first
    message (the id that the Zulip API of the source twin gives it).
    """
    meta = task_config(task_dir).get("metadata", {})
    urls = dict(zip(meta.get("gold_context", []), meta.get("gold_urls", [])))
    items = []
    for ref in meta.get("gold_context", []):
        path = ref.split("#")[0]
        item = {"ref": ref, "github": None}
        if path.startswith("repos/"):
            _, repo, inner = path.split("/", 2)
            item["patterns"] = [re.compile(rf"(?<![\w.-]){re.escape(inner)}(?![\w.-])")]
            item["github"] = (next((full for full in meta.get("repos", []) if full.split("/")[1] == repo), repo), None, inner)
        else:
            key = re.sub(r"(--\d+)?\.md$", "", path)
            item["patterns"] = [re.compile(rf"{re.escape(key)}(?![\d])")]
            if match := re.fullmatch(r"chat/zulip/\d+/(\d+)\.md", path):
                item["patterns"].append(re.compile(rf"(?<!\d){match.group(1)}(?!\d)"))
            # A pull request is also the file of the records arms (`PR/<repo>/<number>.md`).
            if match := re.fullmatch(r"github/pulls/[\w.-]+/([\w.-]+)/(\d+)(?:--\d+)?\.md", path):
                item["patterns"].append(re.compile(rf"(?<![\w.-])PR/{re.escape(match.group(1))}/{match.group(2)}\.md"))
            if match := GITHUB_RECORD.fullmatch(urls.get(ref, "")):
                item["patterns"].append(re.compile(rf"github\.com/{re.escape(match.group(1))}/(?:issues|pull)/{match.group(2)}(?!\d)"))
                item["github"] = (match.group(1), int(match.group(2)), None)
        items.append(item)
    return items


# The URL of a GitHub issue or pull request.
GITHUB_RECORD = re.compile(r"https://github\.com/([\w.-]+/[\w.-]+)/(?:issues|pull)/(\d+)")


def named(item, text):
    return any(p.search(text) for p in item["patterns"])


# The GitHub MCP tools that read one issue, pull request or file.
GITHUB_READ = re.compile(r"mcp__github__(issue_read|pull_request_read|get_issue|get_pull_request|get_file_contents)$")
FOLLOW_TOOLS = ("follow_links", "get_related")


def github_target(arguments):
    """The `owner/repo`, the number and the path that a GitHub MCP read names."""
    number = next((arguments[k] for k in ("issue_number", "pullNumber", "pull_number", "number") if k in arguments), None)
    repo = f"{arguments.get('owner', '')}/{arguments.get('repo', '')}"
    return repo, int(number) if str(number or "").isdigit() else None, arguments.get("path")


def read_content(call):
    """The text that names what a call read, when the call returned content; else None.

    `Read` and `read_file` name it in their input, and a Bash command that
    prints a file (`cat`, `sed`, `grep` with no `-l`, ...) or fetches a GitHub
    API record in its command. A failed call, an empty result or a result
    with an error code read nothing.
    """
    name, arguments, result = call["name"], call["input"], call["result"]
    if call["error"] or not result.strip() or re.match(r'\s*\{\s*"code"\s*:|File does not exist|Invalid path or query\.|Select a text file under|End\.$', result):
        return None
    if name in ("Read", "mcp__records__read") or name.endswith("__read_file"):
        return json.dumps(arguments)
    if name == "Bash":
        command = str(arguments.get("command", ""))
        prints = re.search(r"(^|[|;&(]\s*)(cat|sed|head|tail|less|more|awk|nl|bat|grep(?![^|;&]*\s-\w*[lLc]))\b", command)
        return command if prints or re.search(r"/repos/[\w.-]+/[\w.-]+/(issues|pulls)/\d+", command) else None
    return None


def opens(item, call):
    """Whether a tool call read the content of the gold `item`, not a list that names it."""
    name, arguments, result = call["name"], call["input"], call["result"]
    if call["error"]:
        return False
    # A Zulip messages request reads a thread when its answer holds the first message.
    if name == "Bash" and "/api/v1/messages" in str(arguments.get("command", "")) and item["ref"].startswith("chat/"):
        return named(item, result)
    if (text := read_content(call)) is not None:
        return named(item, text)
    # The tracker of the records arms names the issue that it read by its URL.
    if name in ("mcp__tracker__issue_read", "mcp__tracker__issue_comments") and item["github"]:
        found = GITHUB_RECORD.search(result)
        return bool(found) and (found.group(1), int(found.group(2))) == item["github"][:2]
    if GITHUB_READ.search(name) and item["github"] and result.strip():
        repo, number, path = github_target(arguments)
        want_repo, want_number, want_path = item["github"]
        return repo == want_repo and (number == want_number if want_number is not None else path == want_path)
    return False


def result_refs(text, key):
    """The refs of the entries of the list `key` of a JSON tool result (the hits of a search), and the refs of their linked items."""
    try:
        data = json.loads(text)
    except ValueError:
        return set(), set()
    if not isinstance(data, dict):
        return set(), set()
    entries = (data.get(key) or []) if key else []
    refs = {e.get("ref") or e.get("path") for e in entries if isinstance(e, dict)} - {None}
    linked = {
        link.get("ref")
        for holder in [data, *[e for e in entries if isinstance(e, dict)]]
        for link in holder.get("linked") or []
        if isinstance(link, dict)
    } - {None}
    return refs, linked


def process_facts(calls, task_dir):
    """The process facts of a run, from the calls of its transcript ([CTX-1901](https://linear.app/ctxpipe/issue/CTX-1901)).

    - `goldOpened`: the gold sources whose content a read returned (see
      `opens`); a failed read or a file list does not count.
    - `goldListed`: the gold sources that a tool result named (a search hit,
      a list, a link in a record), or that the run opened.
    - `searches`: for each search (ctxpipe; GitHub search), its tool, the
      distinct refs that it returned, and those of them that the run read
      after it (`read_file`, a GitHub MCP read, `Read` or a Bash read that
      names the ref). Each read counts only when it returned content.
    - `linkedOpened`: the refs that the run read after a result gave them as
      a linked item (`linked`, or a result of `follow_links` or `get_related`).
    - `followLinksCalls`, `toolSearchCalls`, `inputErrors` (a tool input that
      the tool or the MCP server refused as invalid).
    """
    items = gold_items(task_dir)
    opened = [i["ref"] for i in items if any(opens(i, c) for c in calls)]
    listed = [i["ref"] for i in items if i["ref"] in opened or any(not c["error"] and named(i, c["result"]) for c in calls)]
    searches, linked, reads, texts = [], {}, {}, []
    for index, call in enumerate(calls):
        short = call["name"].split("__")[-1]
        if call["error"]:
            continue
        content = read_content(call)
        if content is not None:
            texts.append((index, content))
        if short in FOLLOW_TOOLS:
            for ref in result_refs(call["result"], "items")[0]:
                linked.setdefault(ref, index)
        elif short in HIT_LISTS and call["name"].startswith("mcp__ctxpipe__"):
            refs, more = result_refs(call["result"], HIT_LISTS[short])
            searches.append((index, short, refs))
            for ref in more:
                linked.setdefault(ref, index)
        elif short == "read_file" and content is not None:
            for ref in result_refs(call["result"], None)[1]:
                linked.setdefault(ref, index)
            arguments = call["input"]
            for ref in [arguments.get("ref"), arguments.get("path"), *(arguments.get("refs") or [])]:
                if isinstance(ref, str):
                    reads.setdefault(ref, []).append(index)
        elif re.search(r"mcp__github__(search_issues|search_pull_requests|list_issues|list_pull_requests)$", call["name"]):
            found = {f"{repo}#{n}" for repo, n in GITHUB_RECORD.findall(call["result"])}
            searches.append((index, short, found))
        elif GITHUB_READ.search(call["name"]) and call["result"].strip():
            repo, number, _ = github_target(call["input"])
            if number is not None:
                reads.setdefault(f"{repo}#{number}", []).append(index)

    def read_after(ref, index):
        if any(i > index for i in reads.get(ref, [])):
            return True
        # A GitHub record as `owner/repo#n` is in a path or URL as `owner/repo/issues/n`.
        pattern = re.escape(ref).replace("\\#", r"/(?:issues|pulls?)/") + r"(?![\w.-])" if "#" in ref else re.escape(ref)
        return any(i > index and re.search(pattern, text) for i, text in texts)

    return {
        "goldListed": listed,
        "goldOpened": opened,
        "goldCount": len(items),
        "searches": [{"tool": tool, "refs": sorted(refs), "opened": sorted(ref for ref in refs if read_after(ref, index))} for index, tool, refs in searches],
        "linkedOpened": sum(read_after(ref, index) for ref, index in linked.items()),
        "followLinksCalls": sum(c["name"].split("__")[-1] in FOLLOW_TOOLS for c in calls),
        "toolSearchCalls": sum(c["name"] == "ToolSearch" for c in calls),
        "inputErrors": sum(c["error"] and refused_input(c["result"]) for c in calls),
    }


def read_json(path):
    return json.loads(path.read_text()) if path.is_file() else {}


def server_refusal(proxy, mcp_calls, vendor=False):
    """Why the MCP server refused the run, or None: the bench key, not the build, failed the run.

    The proxy counts the HTTP status of each upstream answer. A 401, 403 or
    429 of the server refuses the key (an invalid key, or the rate limit of
    the key), and its tools then go away. A proxy that could not reach the
    server, with no 2xx answer and no MCP call, gave the agent no tool. Such
    a run measures no build: it is invalid (RUNNER.md). A 5xx, or a timeout
    after the session started, is an error of the build (own-service).
    """
    statuses = proxy.get("statuses", {})
    refused = {code: n for code, n in sorted(statuses.items()) if code in ("401", "403", "429")}
    if refused:
        codes = ", ".join(f"HTTP {code}: {n}" for code, n in refused.items())
        return f"the MCP server refused {sum(refused.values())} requests ({codes}), so the bench key is rate limited or not accepted; the agent made {mcp_calls} MCP calls"
    unreached = proxy.get("connectionErrors", 0), proxy.get("timeouts", 0)
    answered = any(code.startswith("2") for code in statuses)
    if mcp_calls == 0 and any(unreached) and not answered:
        return f"the MCP proxy could not reach the MCP server ({unreached[0]} connection errors, {unreached[1]} timeouts), so the agent made no MCP call"
    # The hosted server of a vendor (the arm tools-rovo): a run in which it
    # gave no 2xx answer, whatever the status, had no Jira and no Confluence.
    # A run in which the proxy saw no request (a crash of the harness) is
    # not the server's.
    if vendor and mcp_calls == 0 and statuses and not answered:
        return f"the hosted MCP server gave no 2xx answer (HTTP {dict(statuses)}), so the agent made no call of it"
    return None


def record_run(*, out, run_id, model, arm, task, trial, attempt, repos, cap_usd, mcp, started, ended, telemetry_env, task_dir, snapshot, sources=False, rovo=None, panel_and_agent_usd=None, servers=None, session_tools=None, optional_tools=(), records_owner=None):
    """The record of one run. `rovo` is the site of the arm tools-rovo (site.json of rovo_load.py), else None.

    `session_tools`: the tools that the session of a records arm must list (its init
    event); a session with another set is an infrastructure error, so the
    attempt runs again. `optional_tools`: the tools that it can also list (a
    newer build has them). `records_owner`: the GitHub owner of the `PR/`
    citations of a records arm (`records_citations`).

    `panel_and_agent_usd`: the judges get at most what the agent left of it (--run-total-usd of run.py).
    `servers`: the MCP servers of the arm tools+ctx. The record then has the
    state of each server and the choice of the agent (`choice`), and a run
    with a missing server is not valid.
    """
    trials = sorted((out / "jobs" / run_id).glob("*/agent"))
    trial_dir = trials[0].parent if trials else out / "jobs" / run_id
    result, tools, served, calls, init_tools, empty, init_servers = transcript(trial_dir / "agent" / "claude-code.txt")
    usage = result.get("usage", {})
    reward_path = trial_dir / "verifier" / "reward.txt"
    exception = (read_json(trial_dir / "result.json").get("exception_info") or {}).get("exception_type")
    # The gateway writes this file before it takes a request, and only the
    # gateway has the model key: a run with no file made no model call.
    spend_file = out / "gateway" / run_id / "spend.json"
    gateway = read_json(spend_file) if spend_file.exists() else {"usd": 0.0, "requests": 0}
    # The arm tools-rovo reads the hosted server of a vendor; it and the CTX
    # arm reach their server through the MCP proxy.
    vendor = rovo is not None
    proxied = mcp or vendor
    proxy = read_json(out / "mcp" / run_id / "calls.json") if proxied else {}
    # The arm tools: the requests that the source twin answered (source_twin.py).
    twin = read_json(out / "sources" / run_id / "calls.json") if sources else {}
    providers = provider_facts(calls, proxy, twin, mcp, vendor)
    # Each ctxpipe tool call that the server answered has a span, except a
    # call with bad arguments: the MCP SDK refuses it before the tool runs. A
    # call of another MCP server of the run has no ctxpipe span.
    expected_spans = proxy.get("toolCallsAnswered", 0) - providers.get("ctxpipe", {}).get("errors", {}).get("schema", 0)
    server = {}
    if mcp:
        server = server_spans(run_id, env=telemetry_env, started=started, ended=ended, expected_calls=expected_spans)
    mcp_calls = sum(n for name, n in tools.items() if name.startswith("mcp__"))
    # The proxy serves one server: the Atlassian tools in the arm tools-rovo,
    # else ctxpipe. A call of the GitHub twin is no call of that server.
    server_calls = sum(n for name, n in tools.items() if name.startswith("mcp__atlassian__" if vendor else "mcp__ctxpipe__"))
    refusal = server_refusal(proxy, server_calls, vendor) if proxied else None
    # The errors of the arm's own service (ADR-075 decision 7): of each source, apart.
    own_service = sum(entry.get("ownServiceErrors", 0) for entry in providers.values())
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
    if refusal:
        error_class = "refused"
    elif own_service:
        error_class = "own-service"
    elif limit:
        error_class = None
    elif error or (result.get("is_error") and "API Error" in str(result.get("result"))):
        error_class = "infra"
    else:
        error_class = None
    # The records arms: the harness that they copy refused an attempt whose
    # session had another tool set. A run that the server refused, or with an
    # error of the own service, keeps its class: its tools can be absent for
    # that reason.
    if session_tools is not None and error_class not in ("refused", "own-service") and sorted(init_tools) != sorted([*session_tools, *(set(optional_tools) & set(init_tools))]):
        missing, extra = sorted(set(session_tools) - set(init_tools)), sorted(set(init_tools) - set(session_tools) - set(optional_tools))
        error, error_class = error or f"the session did not have the tools of the arm (missing {missing}, extra {extra})", "infra"
    raw = float(reward_path.read_text()) if reward_path.is_file() else None
    panel = None
    facts = read_trial_json(trial_dir / "verifier" / "facts.json")
    # An own-service error fails the run whatever the answer says, a refused
    # run counts in no report, and an infrastructure error runs again, so
    # none of them needs a judgment.
    if raw is not None and error_class not in ("own-service", "refused", "infra") and facts.get("needsPanel"):
        if records_owner:
            facts = {**facts, "answer": records_citations(facts.get("answer", ""), records_owner)}
        if rovo:
            # The Cloud site gives new page ids: the grader and the judge read
            # the answer with the Apache forms of each record (rovo_load.py).
            facts = {**facts, "answer": vendor_citations(facts.get("answer", ""), rovo)}
        left = PANEL_CAP_USD if panel_and_agent_usd is None else panel_and_agent_usd - gateway.get("usd", panel_and_agent_usd)
        panel = panel_judgment(task_dir, facts, max(0, min(PANEL_CAP_USD, left)))
        if panel.get("reward") is None:
            # The judge is no part of the arm: a failed judgment runs again.
            error, error_class, raw = "panel judge failed", "infra", None
        else:
            raw = panel["reward"]
    invalid = [refusal] if refusal else []
    if mcp:
        if "error" in server:
            invalid.append(server["error"])
        else:
            if server["toolSpans"] < expected_spans:
                invalid.append(f"{server['toolSpans']} tool spans for {expected_spans} answered calls with valid arguments")
    states, status = server_states(servers or [], init_servers, init_tools, calls, proxy)
    invalid += [f"the MCP server {name} of the arm was not available ({status.get(name) or 'absent'})" for name, state in states.items() if state == "missing"]
    records = records_facts(calls) if session_tools is not None else None
    if records and records["trackerFailures"]:
        invalid.append(f"the tracker of the arm failed {records['trackerFailures']} reads (an error of the bench)")
    # With no transcript, the run has no process facts (not zero).
    stream = trial_dir / "agent" / "claude-code.txt"
    facts_of_process = process_facts(calls, task_dir) if stream.is_file() else dict.fromkeys(("goldListed", "goldOpened", "goldCount", "searches", "linkedOpened", "followLinksCalls", "toolSearchCalls", "inputErrors"))
    return {
        "runId": run_id,
        "model": model,
        "arm": arm,
        "task": task,
        "trial": trial,
        "attempt": attempt,
        "repos": repos,
        # An own-service error fails the run whatever the grader says, and a
        # run with no reward that is not infrastructure fails the task. A
        # refused run has no score: it measured no build.
        "score": None if refusal else 0.0 if error_class == "own-service" or (raw is None and error_class is None) else raw,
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
        "modelHost": "anthropic" if direct_key() else "openrouter",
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
        # The hosted server runs its other tools by name through
        # `executeRead` (and the write forms): the count of each inner name.
        **({"innerToolCalls": dict(collections.Counter(c["input"].get("name") for c in calls if c["name"].startswith("mcp__atlassian__execute")))} if vendor else {}),
        "mcpCalls": mcp_calls,
        "mcpErrors": dict(sum((collections.Counter(entry.get("errors", {})) for entry in providers.values()), collections.Counter())),
        "argErrors": sum(entry.get("argErrors", 0) for entry in providers.values()),
        "ownServiceErrors": own_service,
        # The calls and the errors of each MCP server and source twin service, apart.
        "providers": providers,
        # The arm tools+ctx: the state of each server, and the route that the agent picked and used first.
        **({"choice": choice(calls, states, twin)} if servers else {}),
        # The records arms: the calls of each root, and the failed tracker reads.
        **({"records": records} if records else {}),
        # The MCP searches and lists that returned no hit.
        "emptyResults": empty,
        # The gold sources that the run listed and opened, and the other
        # process facts of its transcript (process_facts).
        **facts_of_process,
        # The snapshot that the CTX arm read: `branch@sha` of each served hit
        # or file (the Workspace branch, or the pinned commit of a repository).
        "served": dict(served),
        # The Workspace snapshot before and after the run (`list_files`), also
        # for a run whose results name no snapshot.
        "snapshot": snapshot,
        "proxy": proxy,
        # The arm tools: the GitHub and Zulip requests of the source twin, by route.
        "sources": twin and {service: twin.get(service, {}) for service in ("github", "zulip", "jira", "confluence", "mail", "statuses", "unknown") if service in twin},
        "server": server,
        # An infrastructure error measured nothing, so it is not valid; its
        # reason is `error`, not one of `invalidReasons`.
        "valid": not invalid and error_class != "infra",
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
