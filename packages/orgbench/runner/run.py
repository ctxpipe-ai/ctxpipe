"""Run OrgBench (phases 1 and 2, CTX-1664, CTX-1665): each task x arm x model x trial, through Harbor.

Each run is one Harbor job with the stock `claude-code` agent. The model
requests of a run go through the model gateway of the run (model-gateway.yaml),
which holds the model key and stops the run at its budget. The MCP requests of
a CTX run go through the MCP proxy of the run (mcp-proxy.yaml), which holds the
bench key. The script admits a run only when the spend so far, the budget of
the run and the server reserve of the arm are not more than --cap-usd. It
records each run (record.py), and resumes from runs.jsonl in --out. A baseline
arm (no MCP) reuses a cached record of the same task, snapshot, harness,
model, trial and arm config. `--tier` takes the tasks of a split, with the
arms, models, trials and caps of tiers.json. `--candidate REF` (once for each
candidate) runs a generation: each candidate build and the kept build, each a
backend of the bench stack, interleaved on the same tasks, with a B1+
sentinel, four agents at a time by default. After each run, it checks that each
Claude generation of the run used Anthropic with the Anthropic key of the
account (BYOK), and stops the batch when one did not. With a direct Anthropic
key (ANTHROPIC_API_KEY) there is no such record to check. Then `analyze.py`
writes report.{json,md}, with the keep rule of each candidate. See RUNNER.md.

Environment (run.py gives Harbor only PATH, HOME, the DOCKER_* values below
and the values of the two sidecars):
  ANTHROPIC_AUTH_TOKEN  the model key of `factory eval`: an OpenRouter key. Only the model gateway and the judge get it.
  ANTHROPIC_BASE_URL    the Anthropic-compatible endpoint of that key
  ANTHROPIC_API_KEY     in place of those two: a direct Anthropic key. Only the model gateway and the Claude judge get it.
  OPENROUTER_API_KEY    with ANTHROPIC_API_KEY: the key of the two judges that are not Claude
  CTXPIPE_API_KEY       the read-scope key of the bench org (CTX arm), or with --candidate or --kept the org
                        key of the bench stack (the keychain item orgbench-local-api-key, or orgbench-local-api-key-<ctxOrg> for a twin
                        of another org). Only the MCP proxy gets it.
                        A comma-separated list gives each agent at a time its own key, for example the
                        personal keys orgbench-local-user-key-1 to -8 of the stack: more than four agents need it.
  DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG
                        the Docker of Harbor, and the folder that holds its Compose plugin
  The arm tools-rovo reads its Atlassian token from --rovo-env (a file, not the
  environment): only the MCP proxy of the run gets it.
  HYPERDX_ACCESS_KEY, HYPERDX_CF_ACCESS_CLIENT_ID, HYPERDX_CF_ACCESS_CLIENT_SECRET
                        the recorder reads the server spans of the CTX arm from HyperDX;
                        not needed for the bench stack (--telemetry-env local-bench),
                        whose spans are files on this host
"""

import argparse
import concurrent.futures
import hashlib
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
from importlib.metadata import version
from pathlib import Path

import corpus
import host_relay
import rovo_load
import tiers
from analyze import KEPT, NO_TOOL_SEARCH, analyze, build_of, write_report
from record import (
    PANEL_CAP_USD,
    PANEL_GRADERS,
    byok_check,
    direct_key,
    panel_problem,
    read_json,
    record_run,
    run_cost,
    run_key,
    task_config,
    tree_hash,
    workspace_snapshot,
)

BENCH = Path(__file__).resolve().parent
# The bench stack imports the backend, so it stays there (its RUNNER.md).
STACK = BENCH.parents[2] / "apps/backend/evals/bench/stack.sh"
CACHE = Path.home() / ".cache" / "ctxpipe-bench" / "cache"
# The agents of one invocation at a time: the bench stack is like
# production, and more agents overload it. More than AGENTS_PER_KEY agents
# need one key for each agent (`agent_keys`); stack.sh up mints MAX_AGENTS
# personal keys.
MAX_AGENTS = 8
# The agents that can share one key: the MCP server allows 8 calls in flight
# for each principal, and an agent has up to 3 in flight (Step 21).
AGENTS_PER_KEY = 4


# Harbor gives the instruction to the agent as one environment value, and
# Linux allows at most 128 KiB in one value: the gold context stays below.
GOLD_CONTEXT_BYTES = 120_000


def gold_context(task_dir, corpus_dir):
    """The gold context of a task for the ORACLE arm: each file of `gold_context`, or its lines (`#L10-80`, `#L42`).

    When the files are longer than GOLD_CONTEXT_BYTES in all, the smaller
    files stay whole, each longer file keeps its first lines up to an equal
    share of the rest, and a line says how many lines are cut. The path of
    each file stays.
    """
    root = corpus_dir.resolve()
    files = []
    refs = task_config(task_dir)["metadata"]["gold_context"]
    for ref in refs:
        path, _, lines = ref.partition("#")
        # The text goes to the model host: refuse a path (or a link) out of the corpus.
        file = (root / path).resolve()
        if not file.is_relative_to(root):
            raise SystemExit(f"{task_dir.name}: the gold file {ref} is not in the corpus")
        text = file.read_text(errors="replace").splitlines()
        if lines:
            start, _, end = lines.replace("L", "").partition("-")
            text = text[int(start) - 1 : int(end or start)]
        files.append((ref, text))
    # Each file gets its size, or an equal share of the space that the
    # smaller files leave (each file has 100 bytes for its tags).
    sizes = [sum(len(line.encode()) + 1 for line in text) for _, text in files]
    shares, left, open_files = {}, GOLD_CONTEXT_BYTES - 100 * len(files), sorted(range(len(files)), key=lambda i: sizes[i])
    while open_files:
        share = left // len(open_files)
        index = open_files.pop(0)
        shares[index] = min(sizes[index], share)
        left -= shares[index]
    parts = []
    for index, (ref, text) in enumerate(files):
        kept, size = [], 0
        for line in text:
            size += len(line.encode()) + 1
            if size > shares[index]:
                break
            kept.append(line)
        if len(kept) < len(text):
            kept.append(f"[{len(text) - len(kept)} more lines cut]")
        parts.append(f'<file path="{ref}">\n' + "\n".join(kept) + "\n</file>")
    return "\n\n".join(parts)


def check_task(task_dir):
    """A task must give the agent and the verifier no egress: run.py adds only the sidecars to the agent (RUNNER.md)."""
    config = task_config(task_dir)
    agent, verifier = config.get("agent", {}), config.get("verifier", {})
    if agent.get("network_mode") != "allowlist" or agent.get("allowed_hosts") or verifier.get("network_mode") != "no-network":
        raise SystemExit(f'{task_dir.name}: task.toml must set [agent] network_mode = "allowlist", allowed_hosts = [] and [verifier] network_mode = "no-network"')


def task_repos(task_dir):
    """The repositories of a question (`repos` of task.toml), each as (`owner/name`, the folder of its checkout)."""
    return [(repo, repo.split("/")[1]) for repo in task_config(task_dir)["metadata"]["repos"]]


def checkout(repos, twin):
    """The sentence that names the checkout of each repository of the question, with its git remote:
    the URL that the Workspace links (excludeRepositories matches it), gitlab.com for the GitLab twin."""
    urls = corpus.clone_urls(twin)
    places = ", ".join(f"{urls.get(repo, f'https://github.com/{repo}')} in /app/org/repos/{name}" for repo, name in repos)
    return f"The repositories of the question are checked out at the snapshot commit: {places}."


def sources_text(config, twin, arm, base):
    """The sources sentence of an arm, with `{checkout}` in front: the one of the twin (`where` of the twin), else the one of the arm.

    An arm that `combines` arms (OrgBench 1.1: `tools-neutral`, `tools+ctx`)
    and has no text of its own in the twin gets the sentences of its arms
    after one `{checkout}`, each with its scope, ids and API details. A
    sentence of the arm tools tells the agent to use a tool (": use the
    GitHub MCP tools"); here it says that the source is "available through"
    that tool, as the sentence of the arm ctx does. So no word tells the
    agent which route to take, and `tools-neutral` and `tools+ctx` have the
    same sentence of the vendor tools. A sentence that still tells the agent
    to use a tool stops the run: give the twin a neutral `where` of the arm.
    """
    if base in twin.get("where", {}) or not arm.get("combines"):
        return twin.get("where", {}).get(base, arm.get("where"))
    texts = [sources_text(config, twin, config["arms"][part], part).removeprefix("{checkout}").strip().replace(": use ", ", available through ") for part in arm["combines"]]
    text = " ".join(["{checkout}", *texts])
    if re.search(r"\buse\b", text, re.IGNORECASE):
        raise SystemExit(f"the sources text of the arm {base} tells the agent to use one route: give the twin a neutral `where` of the arm {base}")
    return text


def records_prompt(config, twin, arm):
    """The system prompt of a records arm: the text of the harness that it copies, with the roots of the twin and the parts of the arm (RUNNER.md, "The records arms")."""
    prompt, records = config["records"], twin.get("records")
    if not records:
        raise SystemExit("the records arms need the roots of the twin: `records` of the twin in arms.json")
    if list(records["repos"]) != plan_names(twin):
        raise SystemExit("the records notes of the twin must name each repository of the plan, in its order")
    text = prompt["text"] + (prompt["ws"] if "workspace" in arm["recordsRoots"] else "") + (prompt["ctx"] if arm["mcp"] else "")
    roots = ", ".join(f"{name} ({note})" for name, note in records["repos"].items())
    return text.format(Org=twin["taskset"]["org"], repoRoots=roots, chatNote=records["chat"], ctxOrg=twin["ctxOrg"], ctxWorkspace=twin["ctxWorkspace"])


def plan_names(twin):
    """The folder name of each repository of the twin plan, in its order."""
    return [r["source"].split("/")[1] for r in corpus.plan_repositories(twin)]


def github_owner(twin):
    """The GitHub owner of the repositories, issues and pull requests of the twin plan."""
    owners = {r["source"].split("/")[0] for r in corpus.plan_repositories(twin)}
    if len(owners) != 1:
        raise SystemExit(f"the records arms need one GitHub owner for the repositories of the plan, not {sorted(owners)}")
    return owners.pop()


def records_servers(arm):
    """The MCP servers of a records arm, in the order of the config of Claude Code."""
    servers = {"records": {"type": "http", "url": "http://records-snapshot/records"}, "tracker": {"type": "http", "url": "http://records-snapshot/tracker"}}
    if arm["mcp"]:
        servers["ctxpipe"] = {"type": "http", "url": "http://ctxpipe-mcp-proxy/mcp"}
    return servers


def expected_tools(config, arm):
    """The tools that a session of a records arm must list in its init event, else None: the run refuses an attempt with another set (`optional_tools` can be absent)."""
    if not arm.get("recordsRoots"):
        return None
    tools = [f"mcp__records__{name}" for name in ("search", "files", "read")] + [f"mcp__tracker__{name}" for name in ("issue_search", "issue_read", "issue_comments")]
    return tools + [f"mcp__ctxpipe__{name}" for name in config["records"]["mcpTools"]] if arm["mcp"] else tools


def optional_tools(config, arm):
    """The ctxpipe tools that only a newer build has: a session of `arm` can list them or not, so the builds of a generation can differ."""
    return [f"mcp__ctxpipe__{name}" for name in config["optionalMcpTools"]] if arm["mcp"] else []


def records_job(args, config, twin, arm, model, task_dir, run_id):
    """The Harbor job of a records arm: Claude Code in print mode with the settings of the harness that it copies (RUNNER.md, "The records arms").

    The system prompt replaces the one of Claude Code, the session has no
    built-in tool and only the MCP servers of the arm (records-tools.yaml,
    and the MCP proxy for ctxpipe), tool search is off, and the question is
    the user message (no extra instruction). The verifier reads the answer
    from the last message (`result`), as that harness did. No checkout:
    the code is only in `records`.
    """
    files = ["model-gateway.yaml", "egress-sidecar.yaml", *(["mcp-proxy.yaml"] if arm["mcp"] else []), "records-tools.yaml"]
    hosts = ["ctxpipe-model-gateway", *(["ctxpipe-mcp-proxy"] if arm["mcp"] else []), "records-snapshot"]
    shared = config["records"]
    agent = {
        "import_path": "records_claude_code:RecordsClaudeCode",
        "model_name": model["id"],
        "kwargs": {
            "version": config["claudeCodeVersion"],
            # No --max-budget-usd: Claude Code would show the budget to the
            # model, and that harness did not. The model gateway keeps the cap.
            "max_turns": shared["maxTurns"],
            "reasoning_effort": shared["effort"],
            "system_prompt": records_prompt(config, twin, arm),
            "tools": "",
            "mcp_config": json.dumps({"mcpServers": records_servers(arm)}),
            "strict_mcp_config": True,
            "config": {"disableAllHooks": True, "autoMemoryEnabled": False},
        },
        "env": {"ENABLE_TOOL_SEARCH": "false"},
        "extra_allowed_hosts": hosts,
        "base_url": "http://ctxpipe-model-gateway",
    }
    return {
        "job_name": run_id,
        "jobs_dir": str(args.out / "jobs"),
        "n_attempts": 1,
        "n_concurrent_trials": 1,
        "environment": {"type": "docker", "extra_docker_compose": [str(BENCH / name) for name in files]},
        "agents": [agent],
        "tasks": [{"path": str(task_dir)}],
        "extra_instructions": [],
    }


def preamble(config, twin, arm, arm_name, repos):
    if arm.get("recordsRoots"):
        return records_prompt(config, twin, arm)
    # A build of a generation (`ctx:kept`, `tools+ctx:c1`) is its arm (`ctx`, `tools+ctx`).
    where = sources_text(config, twin, arm, arm_name.split(":")[0])
    where = where.format(ctxOrg=twin["ctxOrg"], ctxWorkspace=twin["ctxWorkspace"], checkout=checkout(repos, twin))
    return config["preamble"].format(about=twin["about"], where=where)


def job_config(args, config, twin, arm_name, arm, model, task_dir, run_id, corpus_dir):
    if arm.get("recordsRoots"):
        return records_job(args, config, twin, arm, model, task_dir, run_id)
    # The tasks allow no egress in the agent phase (task.toml); the agent
    # reaches only the model gateway, the MCP proxy in the CTX arm, and the
    # source twin in the arm tools. The arm tools+ctx reaches both.
    hosts = ["ctxpipe-model-gateway"]
    servers = []
    agent = {
        "name": "claude-code",
        "model_name": model["id"],
        "kwargs": {
            "version": config["claudeCodeVersion"],
            "max_turns": config["maxTurns"],
            # No --max-budget-usd: a pinned Claude Code does not know the price
            # of a newer model, so its own count stopped a run at a third of
            # the cap. The model gateway keeps the cap with the real prices.
            "disallowed_tools": ",".join(arm["disallowedTools"]),
        },
        "extra_allowed_hosts": hosts,
        "base_url": "http://ctxpipe-model-gateway",
    }
    if arm_name == NO_TOOL_SEARCH:
        # The diagnostic arm: Claude Code sends each MCP tool in each request,
        # with no ToolSearch tool and no deferred MCP tool (tool search).
        agent["env"] = {"ENABLE_TOOL_SEARCH": "false"}
    # Each trial: the model gateway, and the read timeout of the egress
    # sidecar of Harbor (egress-sidecar.yaml, CTX-1917).
    environment = {"type": "docker", "extra_docker_compose": [str(BENCH / "model-gateway.yaml"), str(BENCH / "egress-sidecar.yaml")]}
    if arm["mcp"]:
        # The proxy adds the bench key and the conversation id of the run
        # (mcp-proxy.yaml): the agent container has no key.
        environment["extra_docker_compose"].append(str(BENCH / "mcp-proxy.yaml"))
        hosts.append("ctxpipe-mcp-proxy")
    if arm["mountCorpus"]:
        environment["mounts"] = [{"type": "bind", "source": str(corpus_dir), "target": "/app/org", "read_only": True}]
    if arm.get("mountRepos"):
        # The checkout of each repository of the question: no other
        # repository, and no file of the context repo.
        environment["mounts"] = [
            {"type": "bind", "source": str(corpus_dir / "repos" / name), "target": f"/app/org/repos/{name}", "read_only": True}
            for _, name in task_repos(task_dir)
        ]
    if arm.get("sourceTools") and twin.get("store"):
        # The store twin with the GitHub and Atlassian MCP servers
        # (store-tools.yaml): the agent reaches no real host of the org.
        environment["extra_docker_compose"].append(str(BENCH / "store-tools.yaml"))
        hosts += ["github-snapshot", "lists-snapshot"]
        github = {
            "name": "github",
            "transport": "streamable-http",
            "url": "http://github-snapshot:8082/",
            # The server takes a token of each request; the twin needs none, so this one is not a credential.
            "headers": {"Authorization": "Bearer ${GITHUB_SNAPSHOT_TOKEN}"},
        }
        atlassian = {"name": "atlassian", "transport": "streamable-http", "url": "http://atlassian-snapshot:8083/mcp"}
        if arm.get("rovo"):
            # The arm tools-rovo: Jira and Confluence are the Cloud site of the
            # twin, through Atlassian's hosted MCP server. The MCP proxy holds
            # the token and reaches only that server; the twin serves no Jira
            # or Confluence, and the open-source server does not run
            # (rovo-tools.yaml). The agent reaches no Atlassian host itself.
            environment["extra_docker_compose"] += [str(BENCH / "mcp-proxy.yaml"), str(BENCH / "rovo-tools.yaml")]
            hosts.append("ctxpipe-mcp-proxy")
            atlassian["url"] = "http://ctxpipe-mcp-proxy/mcp"
        elif has_atlassian(twin):
            hosts.append("atlassian-snapshot")
        else:
            # An org with GitHub only: a server with no data would be noise for the baseline.
            environment["extra_docker_compose"].append(str(BENCH / "rovo-tools.yaml"))
            atlassian = None
        servers += [github, *([atlassian] if atlassian else [])]
    elif arm.get("sourceTools"):
        # The GitHub MCP server and the Zulip API of the source twin
        # (source-tools.yaml): the twin serves the snapshot, so the agent
        # reaches no real GitHub or Zulip host.
        environment["extra_docker_compose"].append(str(BENCH / "source-tools.yaml"))
        hosts += ["github-snapshot", "zulip-snapshot"]
        servers.append({
            "name": "github",
            "transport": "streamable-http",
            "url": "http://github-snapshot:8082/",
            # The server takes a token of each request; the twin needs none, so this one is not a credential.
            "headers": {"Authorization": "Bearer ${GITHUB_SNAPSHOT_TOKEN}"},
        })
    if arm["mcp"]:
        # The ctxpipe MCP, after the source tools in the arm tools+ctx: each server of the arm.
        servers.append({"name": "ctxpipe", "transport": "streamable-http", "url": "http://ctxpipe-mcp-proxy/mcp"})
    if servers:
        agent["mcp_servers"] = servers
    instructions = [preamble(config, twin, arm, arm_name, task_repos(task_dir))]
    if arm["goldContext"]:
        instructions.append(gold_context(task_dir, corpus_dir))
    return {
        "job_name": run_id,
        "jobs_dir": str(args.out / "jobs"),
        "n_attempts": 1,
        "n_concurrent_trials": 1,
        "environment": environment,
        "agents": [agent],
        "tasks": [{"path": str(task_dir)}],
        "extra_instructions": instructions,
    }


def has_atlassian(twin):
    """The store of the twin has Jira issues or Confluence pages."""
    store = Path(twin["store"]).expanduser()
    return (store / "jira").is_dir() or (store / "confluence").is_dir()


# The token that the GitHub MCP server needs in each request, and that the
# Atlassian MCP server sends. The twin needs no token, so it is no
# credential; the GitHub server checks only its prefix.
SNAPSHOT_TOKEN = "ghp_orgbench-snapshot"


def source_tools_hash(twin):
    """The hash of the source twin and its Compose file (and the manifest of a store): a part of the cache key of an arm with source tools."""
    digest = hashlib.sha256()
    names = ("source_twin.py", "store_twin.py", "store-tools.yaml") if twin.get("store") else ("source_twin.py", "source-tools.yaml", "twin-frontmatter.ts")
    for name in names:
        digest.update(name.encode() + b"\0" + (BENCH / name).read_bytes() + b"\0")
    if twin.get("store"):
        digest.update((Path(twin["store"]).expanduser() / "manifest.json").read_bytes())
    return digest.hexdigest()


def agent_keys(value, concurrency):
    """The bench keys of the agents at a time, from CTXPIPE_API_KEY: one key for each agent.

    One key is the key of each agent. The MCP server limits the calls in
    flight of each principal, so more than AGENTS_PER_KEY agents need a list,
    with at least one key for each agent.
    """
    keys = [key for key in (value or "").split(",") if key]
    if not keys:
        raise SystemExit("CTXPIPE_API_KEY is not set: an MCP arm needs the bench key")
    if len(keys) > 1:
        if len(keys) < concurrency:
            raise SystemExit(f"CTXPIPE_API_KEY has {len(keys)} keys for {concurrency} agents at a time: give one key for each agent")
        return keys
    if concurrency > AGENTS_PER_KEY:
        raise SystemExit(f"{concurrency} agents at a time need one key for each agent in CTXPIPE_API_KEY (comma-separated): with one key, they share the in-flight limit of one principal")
    return keys * concurrency


def host_env():
    """The values of the host that Harbor and its Docker get."""
    return {k: os.environ[k] for k in ("PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG") if k in os.environ}


def check_compose():
    """Stop when Harbor could not start a container: `docker compose` must work in the environment of Harbor."""
    try:
        done = subprocess.run(["docker", "compose", "version"], check=False, env=host_env(), capture_output=True, text=True)
        problem = None if done.returncode == 0 else (done.stderr or done.stdout).strip().split("\n")[0]
    except OSError as error:
        problem = str(error)
    if problem is not None:
        raise SystemExit(
            f"`docker compose version` does not work ({problem}). Install Docker with the Compose plugin. "
            "When the plugin is in the .docker folder of another home, set DOCKER_CONFIG to that folder."
        )


def harbor_env(args, config, twin, arm, model, run_id, endpoint, corpus_dir=None, key=None):
    """The environment of Harbor: a small allowlist, not a copy of the host environment.

    The model key goes only to the model gateway, and the bench key only to
    the MCP proxy (Compose gives each value to its own service). Claude Code
    gets a dummy token.
    """
    direct = direct_key()
    env = host_env()
    env.update(
        HARBOR_TELEMETRY="0",
        # litellm (a dependency of Harbor) loads the first .env above the
        # working folder at import; this keeps that file out of Harbor too.
        PYTHON_DOTENV_DISABLED="1",
        ANTHROPIC_AUTH_TOKEN="model-gateway",
        MODEL_GATEWAY_UPSTREAM="https://api.anthropic.com" if direct else os.environ["ANTHROPIC_BASE_URL"],
        MODEL_GATEWAY_KEY=direct or os.environ["ANTHROPIC_AUTH_TOKEN"],
        MODEL_GATEWAY_AUTH_HEADER="x-api-key" if direct else "Authorization",
        # Only OpenRouter has the provider in the model id.
        MODEL_GATEWAY_MODEL=model["id"].removeprefix("anthropic/") if direct else model["id"],
        MODEL_GATEWAY_PRICES=json.dumps(model["pricesUsdPerMTok"]),
        MODEL_GATEWAY_BUDGET_USD=str(model["runCapUsd"]),
        MODEL_GATEWAY_OUT=str(args.out / "gateway" / run_id),
    )
    if arm.get("sourceTools") and twin.get("store"):
        env.update(
            GITHUB_SNAPSHOT_TOKEN=SNAPSHOT_TOKEN,
            ATLASSIAN_SNAPSHOT_TOKEN=SNAPSHOT_TOKEN,
            STORE_TWIN_SCRIPT=str(BENCH / "store_twin.py"),
            SOURCE_TWIN_SCRIPT=str(BENCH / "source_twin.py"),
            # The arm tools-rovo mounts the view of the store with no Jira and
            # no Confluence (`store_view`, built once in `main`).
            STORE_TWIN_STORE=str(args.rovo["view"] if arm.get("rovo") else Path(twin["store"]).expanduser()),
            SOURCE_TWIN_OUT=str(args.out / "sources" / run_id),
            **{f"STORE_TWIN_{name.upper()}_URL": f"http://localhost/{name}" if (Path(twin["store"]).expanduser() / name).is_dir() else "" for name in ("jira", "confluence")},
        )
    elif has_twin(arm):
        env.update(
            SOURCE_TWIN_SCRIPT=str(BENCH / "source_twin.py"),
            SOURCE_TWIN_GITHUB=str(corpus_dir / "github"),
            SOURCE_TWIN_CHAT=str(corpus_dir / "chat"),
            SOURCE_TWIN_FRONTMATTER=str(corpus.twin_frontmatter(corpus_dir, build=False)),
            SOURCE_TWIN_OUT=str(args.out / "sources" / run_id),
        )
    if arm.get("sourceTools") and not twin.get("store"):
        env["GITHUB_SNAPSHOT_TOKEN"] = SNAPSHOT_TOKEN
    if arm.get("recordsRoots"):
        # The records server (records-tools.yaml): the roots of the arm, the
        # GitHub owner of the tracker, and Harbor imports the agent of the arm.
        env.update(
            PYTHONPATH=str(BENCH / "harbor_agents"),
            RECORDS_SCRIPT=str(BENCH / "records_server.py"),
            RECORDS_VIEW=str(corpus.records_view(twin, corpus_dir, build=False)),
            RECORDS_ROOTS=",".join(plan_names(twin) + arm["recordsRoots"]),
            RECORDS_ORG=github_owner(twin),
            RECORDS_REPOS=",".join(plan_names(twin)),
        )
    if proxied(arm):
        # The arm tools-rovo: the hosted server, with the scoped token as
        # Authorization, and each tool of the server. The CTX arm: the stack
        # under test, with the bench key as x-api-key, and the tools of
        # `mcpTools` of the arm ctx (also for the arm tools+ctx), or of the
        # records arms, and the tools that only a newer build has.
        rovo = arm.get("rovo")
        env.update(
            MCP_PROXY_UPSTREAM=(args.rovo_url or rovo) if rovo else endpoint["url"],
            MCP_PROXY_KEY=args.rovo["auth"] if rovo else key,
            MCP_PROXY_AUTH_HEADER="Authorization" if rovo else "x-api-key",
            MCP_PROXY_CONVERSATION_ID=run_id,
            MCP_PROXY_TOOLS="*" if rovo else ",".join((config["records"] if arm.get("recordsRoots") else config["arms"]["ctx"])["mcpTools"] + config["optionalMcpTools"]),
            MCP_PROXY_MAX_TOOL_CALLS=str(config["maxToolCalls"]),
            MCP_PROXY_OUT=str(args.out / "mcp" / run_id),
        )
        if rovo:
            # The proxy keeps each tool call on the bench site (mcp-proxy.yaml),
            # a second layer: the token reaches that site alone (rovo_site).
            env["MCP_PROXY_SITES"] = f"{args.rovo['site']['cloudId']},{args.rovo['site']['site']}"
            # The write tools of the server, and the tool that names the
            # account of the token: the agent sees them, and the proxy refuses
            # each call (the token has read scopes only, too).
            env["MCP_PROXY_DENY"] = ",".join(arm["rovoDenyTools"])
            # The people of the site, and the email of the token: no tool
            # answer gives them to the agent.
            env["MCP_PROXY_REDACT"] = args.rovo["redact"]
    return env


def checked_servers(arm, job):
    """The MCP servers that a run of an arm of OrgBench 1.1 (`combines`: tools-neutral, tools+ctx) must show (record.py), else None.

    Both arms of the pair get the check, so a missing vendor server cannot
    bias one side. The earlier arms keep their records as they are.
    """
    if arm.get("recordsRoots"):
        return list(records_servers(arm))
    return [s["name"] for s in job["agents"][0].get("mcp_servers", [])] if arm.get("combines") else None


def run_id_of(model_name, arm_name, task, trial):
    """The id of a run: the Harbor job name and the conversation id of the MCP proxy, so only `[A-Za-z0-9._-]`.

    An arm name can hold `:` (a build) and `+` (tools+ctx): each becomes `-`.
    """
    arm = arm_name.replace(":", "-").replace("+", "-")
    return f"bench-{model_name}-{arm}-{task}-t{trial}-{int(time.time())}"


def has_twin(arm):
    """The arm has a source twin of the trial: the source tools of the arm tools, or the tracker of a records arm."""
    return bool(arm.get("sourceTools") or arm.get("recordsRoots"))


def proxied(arm):
    """The arm has the MCP proxy of the trial (`mcp-proxy.yaml`): the CTX arm, and the arm tools-rovo."""
    return bool(arm["mcp"] or arm.get("rovo"))


def store_view(store):
    """The store with only GitHub and the list archive, as hard links: the twin of the arm tools-rovo then serves no Jira and no Confluence.

    The view is built again when the store has a new manifest (a new freeze).
    """
    view = store.parent / "store-views" / "github-mail"
    if not ((view / "manifest.json").is_file() and (view / "manifest.json").samefile(store / "manifest.json")):
        shutil.rmtree(view, ignore_errors=True)
        view.mkdir(parents=True)
        for name in ("github", "mail"):
            corpus.link_tree(store / name, view / name)
        # The manifest comes last: a build that stopped before it is built again.
        os.link(store / "manifest.json", view / "manifest.json")
    return view


def rovo_site(args, twin, url):
    """The arm tools-rovo: the Basic header of the scoped token (from the env file, never the environment) and the state of the loaded site (rovo_load.py).

    The arm runs only with the token and the server `url` that the probe
    proved: the server refused their writes (`writeRefused` in site.json).
    The token must reach that site alone (`tokenSites`), and the MCP proxy
    keeps each tool call on it as a second layer (`MCP_PROXY_SITES`). The
    arm runs only
    when the probe found the known page and issue in the index of the search
    (`searchReady`), and on a site with other content only
    when `check` allowed it (`allowOtherContent`): the token reads the whole
    site. The host reaches a stub server at
    127.0.0.1, and a container of the trial at host.docker.internal: the
    proof of one holds for the other.
    """
    folder = Path(args.rovo_site or twin.get("rovo") or "").expanduser()
    if not (folder / "site.json").is_file():
        raise SystemExit(f"the arm tools-rovo needs a loaded Cloud site: no site.json in {folder} (rovo_load.py)")
    site = rovo_load.read_json(folder / "site.json")
    if not site.get("pages") or not site.get("issues"):
        raise SystemExit(f"the site of {folder} is not loaded: run the steps of rovo_load.py up to jira-after")
    if site.get("loadProblems") != {}:
        raise SystemExit(f"the check of the load of {folder} found problems or did not run ({site.get('loadProblems')}): run `rovo_load.py jira-after` again")
    env = rovo_load.read_env(args.rovo_env)
    auth = rovo_load.scoped_auth(env)
    if not site.get("accountId") or site["accountId"] not in (site.get("people") or []):
        raise SystemExit(f"the site of {folder} has no list of its people (`people` of `rovo_load.py check`), which the proxy keeps from the agent: run `check` again")
    if site.get("writeRefused") != rovo_load.proof_of(auth, url.replace("//host.docker.internal", "//127.0.0.1")):
        raise SystemExit(f"no proof that the token of {args.rovo_env} cannot write on {url}: run `rovo_load.py probe` with that token and server (the arm forwards each tool of the server, also its write tools)")
    if not site.get("cloudId") or not site.get("site") or site.get("tokenSites") != [site["cloudId"]]:
        raise SystemExit(f"the token of {args.rovo_env} must reach the site of {folder} alone (`tokenSites` of the probe: {len(site.get('tokenSites') or [])} sites)")
    if site.get("otherContent") and not site.get("allowOtherContent"):
        raise SystemExit(f"the site of {folder} has other content, which the agent would read: run `rovo_load.py check --allow-other-content` only when the bench may share this site")
    if site.get("searchReady") is not True:
        raise SystemExit(f"the search of {url} did not find the known page and issue: run `rovo_load.py probe` again when the index is ready")
    return {"auth": auth, "site": site, "view": store_view(Path(twin["store"]).expanduser()), "redact": json.dumps(sorted({*site["people"], env["ATLASSIAN_EMAIL"]}))}


def cache_key(config, twin, arm_name, model, task_dir, trial, size):
    """The key of a baseline record: task, snapshot, harness version, model, arm config, trial."""
    arm = config["arms"][arm_name]
    key = {
        "task": tree_hash(task_dir),
        # Each repository as source@sha, and the context repo: a changed pin is a new key.
        "snapshot": corpus.snapshot(twin, size),
        # The egress sidecar of each trial is a part of the harness (CTX-1917).
        "harness": {
            "harbor": version("harbor"),
            "claudeCode": config["claudeCodeVersion"],
            "maxTurns": config["maxTurns"],
            "egressSidecar": hashlib.sha256((BENCH / "egress-sidecar.yaml").read_bytes()).hexdigest(),
        },
        "model": model,
        # A record holds its judged score: another panel is a new key.
        "judges": re.search(r"PANEL = \[(.*?)\]", (BENCH.parent / "src/judge.ts").read_text(), re.DOTALL)[1].split(),
        "arm": {"name": arm_name, **arm, "preamble": preamble(config, twin, arm, arm_name, task_repos(task_dir))},
        "trial": trial,
    }
    if arm.get("sourceTools"):
        # A change of the twin or of the pinned MCP server is a new key.
        key["sourceTools"] = source_tools_hash(twin)
    if not arm.get("recordsRoots"):
        # An older record of these arms ran with a budget of Claude Code, which stopped some runs early.
        key["harness"]["claudeCodeBudget"] = None
    if arm.get("recordsRoots"):
        # A change of the records server, of the twin, of the code that builds
        # the roots or of the agent of the arm is a new key; so is a new
        # workspace commit (the name of the records view) or a new setting.
        digest = hashlib.sha256()
        for name in ("records_server.py", "records-tools.yaml", "source_twin.py", "twin-frontmatter.ts", "corpus.py", "harbor_agents/records_claude_code.py"):
            digest.update(name.encode() + b"\0" + (BENCH / name).read_bytes() + b"\0")
        key["recordsTools"] = digest.hexdigest()
        key["recordsView"] = corpus.records_view(twin, corpus.view_of(twin, size)[0], build=False).name
        key["records"] = config["records"]
    if direct_key():
        # A run with no BYOK check never becomes a baseline of the runs that have it.
        key["modelHost"] = "anthropic"
    return hashlib.sha256(json.dumps(key, sort_keys=True).encode()).hexdigest()


STOPPED = "the smaller cap of the run (--run-total-usd) stopped it"
UNREAD = "BYOK: a generation record of OpenRouter was not read yet"


def refusal_stop(streaks, build, run, limit=5, hosted=False):
    """The stop message when the MCP server of `build` refused `limit` of its runs in a row, else None.

    `streaks` holds the count of each build, and a run that the server did
    not refuse ends the count of its build. A backend that refuses each run
    (for example the rate limit of its key) would spend the cap on runs that
    measure nothing. With `hosted`, `build` is the arm of a hosted server
    (tools-rovo): its token, its credits or its rate limit stop the runs.
    """
    streaks[build] = streaks.get(build, 0) + 1 if run["errorClass"] == "refused" else 0
    if streaks[build] < limit:
        return None
    if hosted:
        return (
            f"stop: the hosted MCP server of the arm {build} refused {streaks[build]} runs in a row ({run['invalidReasons'][0]}); "
            "check the token of the env file, the Rovo credits and the rate limit, and run again: the refused runs run again"
        )
    return (
        f"stop: the MCP server of build {build} refused {streaks[build]} runs in a row ({run['invalidReasons'][0]}); "
        f"see the log of its backend (stack.sh: ~/.cache/ctxpipe-bench/stack/backend-{build}.log), fix the backend or the key, "
        "and run again: the refused runs run again"
    )


def credit_stop(arm_name, arm, out):
    """The stop message when the runs of the arm tools-rovo called the tools that use Rovo credits more than `rovoCreditCalls` times, else None.

    The tools are `rovoCreditTools` of the arm (search and the Teamwork
    Graph tools). The proxy of each run counts the tools that it forwarded
    by name, also the inner tool of executeRead (`toolNames` of its
    calls.json). So a call from Bash, a run that still runs and a run with
    no record count too, and each run of the folder, also of an earlier
    invocation. A call can cost up to 10 credits, so 200 calls are at most
    2,000 credits.
    """
    if not arm.get("rovo"):
        return None
    tools, limit = arm["rovoCreditTools"], arm["rovoCreditCalls"]
    tag = f"-{arm_name.replace(':', '-')}-"
    calls = sum(sum(read_json(path).get("toolNames", {}).get(name, 0) for name in tools) for path in (out / "mcp").glob("*/calls.json") if tag in path.parent.name)
    if calls <= limit:
        return None
    return f"stop: the runs of the arm {arm_name} called the tools that use Rovo credits ({', '.join(tools)}) {calls} times, more than {limit} (up to 10 Rovo credits a call); read the Rovo credits on the admin page before more runs"


def reread(runs, **check):
    """Read again the generation records that a run did not get in time; returns True when a run changed.

    OpenRouter can keep a record back for some minutes. A run with such an id
    (`byok.unread`) is not valid until its record shows the BYOK key. A run
    of an older runner has the id in `notByok` with "no generation record".
    `check`: the stand-in API of a test (`byok_check`).
    """
    changed = False
    for run in runs:
        byok = run.get("byok") or {}
        late = [f["id"] for f in byok.get("notByok", []) if f.get("reason") == "no generation record"]
        if not (byok.get("unread") or late):
            continue
        again = byok_check(byok.get("unread", []) + late, "anthropic/", **{"wait_seconds": 30, **check})
        byok["checked"] += again["checked"]
        byok["notByok"] = [f for f in byok["notByok"] if f.get("reason") != "no generation record"] + again["notByok"]
        byok["unread"] = again["unread"]
        reasons = [r for r in run["invalidReasons"] if r != UNREAD and not (late and r.startswith("BYOK: "))]
        if byok["notByok"]:
            reasons.append(f"BYOK: {len(byok['notByok'])} Claude answers did not use the Anthropic key of the account")
        elif byok["unread"]:
            reasons.append(UNREAD)
        run["invalidReasons"], run["valid"], changed = reasons, not reasons and run.get("errorClass") != "infra", True
    return changed


def late_records(runs, runs_path, stopped=False, wait_seconds=600, pause=30, **check):
    """Wait at the end of a batch for the generation records that OpenRouter did not give yet, and save what came.

    Returns the exit code of a batch that is not finished (4 when a late
    record shows no BYOK key, 75 when a record is still late), else None.
    `stopped`: the batch stopped, so the next invocation has more to run.
    `check`: the stand-in API of a test (`byok_check`).
    """
    waits = lambda run: bool((run.get("byok") or {}).get("unread"))
    if not any(map(waits, runs)):
        return None
    print(f"{sum(map(waits, runs))} runs are done, and OpenRouter has no record of some of their answers yet. Wait for at most {wait_seconds // 60} minutes …", flush=True)
    deadline = time.time() + wait_seconds
    while any(map(waits, runs)) and time.time() < deadline:
        time.sleep(pause)
        reread(runs, **{"wait_seconds": 0, **check})
    runs_path.write_text("".join(json.dumps(r) + "\n" for r in runs))
    if failed := [r["runId"] for r in runs if (r.get("byok") or {}).get("notByok")]:
        print(f"BYOK check failed: {len(failed)} runs did not use the Anthropic key of the account (for example {failed[0]})", flush=True)
        return 4
    if not any(map(waits, runs)):
        return None
    # A run that no report counts for another reason runs again, and costs money.
    free = not stopped and all(r["valid"] or (r["invalidReasons"] == [UNREAD] and r["errorClass"] != "infra") for r in {run_key(r): r for r in runs}.values())
    print(f"OpenRouter still has no record of some answers of {sum(map(waits, runs))} runs, and no report counts them before that. Run the same command again in a few minutes{'; it spends nothing more' if free else ''}.", flush=True)
    return 75


def stopped_cost(gateway_dir, config, run_cap):
    """The cost of a run with no record: an invocation stopped during the run.

    The model gateway wrote the spend of the agent after each answer
    (`spend.json`), so that part counts as measured. The server calls and
    the judge panel keep their reserve. The cap is the cap of the run
    (`cap.txt`); a run of an older runner has none, and then `run_cap` (the
    cap of the tier or of --run-cap-usd), else the cap of the model of the
    run id. With no spend file, or no known cap, the run keeps its full reserve.
    """
    reserve = float((gateway_dir / "reserve.txt").read_text())
    spend = read_json(gateway_dir / "spend.json")
    cap_file = gateway_dir / "cap.txt"
    cap = float(cap_file.read_text()) if cap_file.is_file() else run_cap if run_cap is not None else config["models"].get(gateway_dir.name.split("-")[1], {}).get("runCapUsd")
    if not isinstance(spend.get("usd"), (int, float)) or cap is None:
        return reserve
    return min(reserve, reserve - cap + spend["usd"])


def folder_spent(out, config, runs, run_cap=None):
    """The spend of a run folder: its records, and the runs that have none because an invocation stopped."""
    recorded = {r["runId"] for r in runs}
    return sum(run_cost(r) for r in runs if not r.get("cached")) + sum(
        stopped_cost(path.parent, config, run_cap) for path in (out / "gateway").glob("*/reserve.txt") if path.parent.name not in recorded
    )


def interleaved(arms, index):
    """The arms of the task at `index`: the builds of each arm of a generation (`ctx:…`, `tools+ctx:…`) take turns to run first, so no build always runs first."""
    turns = {}
    for base in dict.fromkeys(a.split(":")[0] for a in arms if ":" in a):
        family = [a for a in arms if a.startswith(f"{base}:")]
        shift = index % len(family)
        turns[base] = iter(family[shift:] + family[:shift])
    return [next(turns[a.split(":")[0]]) if ":" in a else a for a in arms]


def build_arms(arms, builds, config, no_tool_search):
    """The arms of a generation: each arm with the ctxpipe MCP (`ctx`, `tools+ctx`) becomes one arm for each build (`ctx:kept`, `tools+ctx:c1`, …).

    The other arms come first. `no_tool_search` adds the diagnostic arm of the kept build of `ctx`.
    """
    built = [a for a in arms if config["arms"][a]["mcp"]]
    if not built:
        raise SystemExit("--candidate and --kept need the arm ctx or tools+ctx")
    if no_tool_search and "ctx" not in built:
        raise SystemExit("--no-tool-search-arm needs the arm ctx")
    out = [a for a in arms if a not in built]
    for arm in built:
        out += [f"{arm}:{name}" for name in builds] + ([NO_TOOL_SEARCH] if arm == "ctx" and no_tool_search else [])
    return out


def stack(*args):
    """Run stack.sh (the bench stack, RUNNER.md) and return its last output line."""
    done = subprocess.run([str(STACK), *args], check=False, stdout=subprocess.PIPE, text=True)
    if done.returncode != 0:
        raise SystemExit(f"stack.sh {' '.join(args)} failed (exit {done.returncode})")
    return done.stdout.strip().splitlines()[-1]


def remove_dead_trials():
    """Remove the containers and networks of Harbor trials whose agent container stopped.

    A killed invocation can leave the sidecars of a trial up, and each trial
    keeps its own Docker network. Docker has only some tens of network
    ranges, so after some kills each new trial fails ("all predefined
    address pools have been fully subnetted"). A trial of another
    invocation that still runs keeps its `main` container up, so it stays.
    """
    listed = subprocess.run(
        ["docker", "ps", "-a", "--filter", "name=__env-", "--format", '{{.ID}} {{.Label "com.docker.compose.project"}} {{.Names}} {{.State}}'],
        check=False, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
    ).stdout.split("\n")
    projects = {}
    for line in filter(None, listed):
        container, project, name, state = line.split(" ")
        entry = projects.setdefault(project, {"containers": [], "running": False})
        entry["containers"].append(container)
        entry["running"] |= name.endswith("-main-1") and state == "running"
    dead = {project: e["containers"] for project, e in projects.items() if project and not e["running"]}
    for project, containers in dead.items():
        subprocess.run(["docker", "rm", "-f", *containers], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(["docker", "network", "rm", f"{project}_default"], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if dead:
        print(f"removed {len(dead)} stopped trials of earlier invocations", flush=True)


def start_builds(builds, started, twin):
    """One backend of the bench stack for each build of a generation (`stack.sh backend start --name`).

    `builds` maps a name to a git ref. Each backend runs the checkout of its
    ref on its own port and its own copy of the database of the knowledge
    plane of its projection (`stack.sh plane`), and its spans have their own
    environment (`local-bench-<name>`). Each backend reads the plane of the
    twin `twin`. `started` gets the name of each
    backend that this call started, so that only those stop at the end.
    """
    endpoints = {}
    for index, (name, ref) in enumerate(builds.items()):
        checkout = stack("checkout", ref)
        # The first build of a generation takes port 3670, each next one the next port.
        backend = json.loads(stack("backend", "start", checkout, "--name", name, "--port", str(3670 + index), "--twin", twin))
        started.append(name)
        endpoints[name] = {"url": backend["mcpUrl"], "telemetry": backend["telemetryEnv"], "ref": ref, "sha": Path(checkout).name, "plane": backend["plane"]}
        print(f"build {name}: {ref} at {Path(checkout).name[:12]} serves {backend['mcpUrl']} on the plane {backend['plane']} (spans {backend['telemetryEnv']})", flush=True)
    return endpoints


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True, help="run folder, in a path Docker can mount")
    parser.add_argument("--twin", default="zulip-v2")
    parser.add_argument("--tasks-dir", type=Path, help="the task folders (default: tasks/<twin>)")
    parser.add_argument("--tier", choices=sorted(tiers.load()["tiers"]), help="the tasks of a tier of tiers.json, with its arms, models, trials and caps")
    parser.add_argument("--tasks", help="comma-separated task ids (default: each task of the tier, else each task that is not sealed)")
    parser.add_argument("--repos", type=int, help="scale sweep, B1+ only: the count of repositories of the corpus (5, 50, 200)")
    parser.add_argument("--cap-usd", type=float, help="the spend cap of the invocation (default: the cap of the tier, else 2; never above the cap of the tier)")
    parser.add_argument("--run-cap-usd", type=float, help="the cap of each run in the model gateway (default: the tier, else the model; never above it)")
    parser.add_argument("--run-total-usd", type=float, help="the most that one run costs with its server calls and its judges, in place of the sum of their caps: more runs fit in a small --cap-usd. A run that it stops runs again with the full caps")
    parser.add_argument("--server-reserve-usd", type=float, help="the reserve of the server calls of each CTX run (default: the tier, else the arm; never above it)")
    parser.add_argument("--models", help="comma-separated models of arms.json (default: the tier, else haiku)")
    parser.add_argument("--arms", help="comma-separated arms (default: the tier, else tools,b1plus,ctx,oracle)")
    parser.add_argument("--trials", type=int, help="trials of each arm (default: the tier, else 1; ORACLE: 1)")
    parser.add_argument("--mcp-url", default="https://app.ctxpipe.ai/mcp", help="the MCP of the CTX arm with no --candidate (D4: production)")
    parser.add_argument("--telemetry-env", default="production", help="the DeploymentEnvironment of the MCP server spans (local-bench: the span files of the bench stack)")
    parser.add_argument("--candidate", action="append", default=[], metavar="REF", help="a generation: a candidate build (a git ref) against the kept build on the bench stack; give it once for each candidate")
    parser.add_argument("--kept", metavar="REF", help="the kept build of a generation (default: origin/main); alone, the CTX arm runs this build on the bench stack, and the other arms run too")
    parser.add_argument("--no-tool-search-arm", action="store_true", help="a generation also runs the diagnostic arm: the kept build with Claude Code tool search off")
    parser.add_argument("--concurrency", type=int, help=f"agents at a time (default: {AGENTS_PER_KEY} in a generation, else 1; at most {MAX_AGENTS}, more than {AGENTS_PER_KEY} with one key for each agent)")
    parser.add_argument("--sentinel", type=int, help="the B1+ sentinel of a generation: B1+ runs again on the first N tasks (default: tiers.json)")
    parser.add_argument("--no-cache", action="store_true", help="run each baseline arm again and refresh its cache record; run the smoke tier again")
    parser.add_argument("--rovo-env", default=str(rovo_load.ENV), help="the arm tools-rovo: the env file of the Cloud site and its tokens (rovo_load.py)")
    parser.add_argument("--rovo-site", help="the arm tools-rovo: the folder of site.json (default: `rovo` of the twin; the dry run against a stub server gives the folder of the stub site)")
    parser.add_argument("--rovo-url", help="the arm tools-rovo: the MCP server (default: `rovo` of the arm; a stub for a dry run)")
    args = parser.parse_args()
    args.out = args.out.resolve()
    args.out.mkdir(parents=True, exist_ok=True)
    config = json.loads((BENCH / "arms.json").read_text())
    args.tasks_dir = args.tasks_dir or (BENCH.parent / "tasks" / args.twin if args.twin in config["twins"] else corpus.ORGS / args.twin / "tasks")
    tier_config = tiers.load()
    tier = tier_config["tiers"][args.tier] if args.tier else None
    twin = corpus.load_twin(args.twin)
    models = (args.models or ",".join(tier["models"] if tier else ["haiku"])).split(",")
    arms = (args.arms or ",".join(tier["arms"] if tier else ["tools", "b1plus", "ctx", "oracle"])).split(",")
    trials = args.trials or (tier["trials"] if tier else 1)
    cap_usd = args.cap_usd if args.cap_usd is not None else (tier["capUsd"] if tier else 2.0)
    if tier and cap_usd > tier["capUsd"]:
        raise SystemExit(f"--cap-usd {cap_usd} is above the cap of the tier {args.tier} (${tier['capUsd']})")
    if not (args.candidate or args.kept) and (combined := [a for a in arms if (config["arms"][a].get("combines") or config["arms"][a].get("recordsRoots")) and config["arms"][a]["mcp"]]):
        # OrgBench 1.1 reads a build on the bench stack, never production: no bench key or query goes out.
        raise SystemExit(f"the arm {combined[0]} reads a build on the bench stack: give --kept REF (and --candidate REF for a climb)")
    rovo_urls = [config["arms"][arm.split(":")[0]]["rovo"] for arm in arms if config["arms"][arm.split(":")[0]].get("rovo")]
    if rovo_urls and tier and tier["splits"] != ["dev"]:
        # The agent of the arm sends search queries to an outside server.
        # Without a tier, or with a dev tier, `tiers.select_tasks` takes no
        # holdout and no sealed task.
        raise SystemExit(f"the arm tools-rovo runs only dev tasks, not the tier {args.tier}: its search queries go to Atlassian's hosted server")
    if rovo_urls and (not twin.get("rovo") or args.tasks_dir.resolve() != (BENCH.parent / "tasks" / args.twin).resolve()):
        # The Cloud site holds the store of one twin: the Flink twin.
        raise SystemExit(f"the arm tools-rovo runs only the tasks of the twin whose store is on the Cloud site (`rovo` of the twin in arms.json), from its own task folder: not {args.twin} with {args.tasks_dir}")
    if args.tier == "smoke" and (models != ["haiku"] or arms != ["ctx"] or args.candidate):
        raise SystemExit("the smoke tier runs only the CTX arm with Haiku; --mcp-url names the stack under test")
    concurrency = args.concurrency or (AGENTS_PER_KEY if args.candidate else 1)
    if not 1 <= concurrency <= MAX_AGENTS:
        raise SystemExit(f"--concurrency must be 1 to {MAX_AGENTS}: the bench stack is like production, and more agents overload it")
    # The view of the store is built once, before the runs: each run of the arm mounts it.
    args.rovo = rovo_site(args, twin, args.rovo_url or rovo_urls[0]) if rovo_urls else None
    # The free keys of the agent slots: each CTX run takes one for its slot.
    keys = queue.SimpleQueue()
    if any(config["arms"][arm.split(":")[0]]["mcp"] for arm in arms):
        for key in agent_keys(os.environ.get("CTXPIPE_API_KEY"), concurrency):
            keys.put(key)
    run_cap = (tier or {}).get("runCapUsd")
    if args.run_cap_usd is not None:
        if args.run_cap_usd > min(run_cap or float("inf"), *(config["models"][m]["runCapUsd"] for m in models)):
            raise SystemExit("--run-cap-usd can lower the cap of a run, never raise it")
        run_cap = args.run_cap_usd
    server_reserve = (tier or {}).get("serverReserveUsd")
    if args.server_reserve_usd is not None:
        if args.server_reserve_usd > min(server_reserve if server_reserve is not None else float("inf"), config["arms"]["ctx"]["serverReserveUsd"]):
            raise SystemExit("--server-reserve-usd can lower the reserve of a CTX run, never raise it")
        server_reserve = args.server_reserve_usd
    builds = {}
    if args.candidate or args.kept:
        # Production cannot serve unmerged code (D4): each build of a
        # generation, the kept one too, is a backend of the bench stack on the
        # same hydrated store (RUNNER.md, "Generations").
        builds = {build_of(KEPT): args.kept or "origin/main"} | {f"c{i}": ref for i, ref in enumerate(args.candidate, 1)}
        arms = build_arms(arms, builds, config, args.no_tool_search_arm)
    elif args.no_tool_search_arm:
        raise SystemExit("--no-tool-search-arm needs --candidate")
    if args.tier == "release" and twin.get("sealed"):
        # The sealed tasks are in a private folder (arms.json `sealed`).
        args.tasks_dir = tiers.release_view(args.tasks_dir, Path(twin["sealed"]).expanduser())
    plan_size = len(corpus.plan_repositories(twin))
    # The CTX arm reads the production Workspace, which has the repositories
    # of the plan only, and the source twin serves only the snapshot of the
    # plan: the sweep changes only the corpus of B1+.
    if args.repos not in (None, plan_size) and arms != ["b1plus"]:
        raise SystemExit(f"--repos {args.repos} runs only the arm b1plus (the bench Workspace has {plan_size} repositories)")
    repos = len(corpus.snapshot(twin, args.repos)["repositories"])
    task_ids = tiers.select_tasks(args.tasks_dir, args.tier, tier, args.tasks.split(",") if args.tasks else None)
    for task in task_ids:
        check_task(args.tasks_dir / task)
    # The reward of a claims task (T3, T4) needs the judge panel on the host:
    # the verifier writes only the part that code scores (record.py).
    panel_tasks = {task for task in task_ids if task_config(args.tasks_dir / task)["metadata"].get("grader") in PANEL_GRADERS}
    if panel_tasks and (problem := panel_problem()):
        raise SystemExit(f"the claims tasks: {problem}")
    sentinel = set()
    if args.candidate:
        sentinel = set(task_ids[: args.sentinel if args.sentinel is not None else tier_config["sentinel"]["size"]])
    smoke = None
    if args.tier == "smoke":
        # One verdict for each tool surface: the same surface never runs twice.
        smoke = tiers.Smoke(args, task_ids)
        if not args.no_cache and (verdict := smoke.cached()) is not None:
            return verdict
    aggregate_only = bool(tier and tier.get("aggregateOnly"))
    runs_path = args.out / "runs.jsonl"
    runs = [json.loads(line) for line in runs_path.read_text().splitlines()] if runs_path.exists() else []
    if not direct_key() and reread(runs):
        runs_path.write_text("".join(json.dumps(r) + "\n" for r in runs))
    # An infrastructure error (a model API error, a harness crash) runs
    # again, and so does a run that the MCP server refused (at the next
    # invocation), and a run that no report counts (for example with a missing
    # span). A run that only waits for its BYOK record does not run again.
    # Each other result counts, also an error of the own service.
    done = {run_key(r) for r in runs if r["errorClass"] not in ("infra", "refused") and (r["valid"] or (r.get("byok") or {}).get("unread"))}
    # A run that --run-total-usd stopped runs again with its full caps.
    stopped = {run_key(r) for r in runs if STOPPED in r["invalidReasons"]}
    spent = folder_spent(args.out, config, runs, run_cap)
    # A run that did not use the BYOK key stopped its batch: the folder cannot go on.
    if failed := [r["runId"] for r in runs if (r.get("byok") or {}).get("notByok")]:
        raise SystemExit(f"{len(failed)} runs of {args.out} did not use the Anthropic BYOK key (for example {failed[0]}): start a new run folder after the fix")
    # The Rovo credits of the earlier runs of the folder count too.
    if credits := next(filter(None, (credit_stop(name, config["arms"][name.split(":")[0]], args.out) for name in arms)), None):
        print(credits, file=sys.stderr)
        raise SystemExit(6)
    check_compose()
    endpoints = {"kept": {"url": args.mcp_url, "telemetry": args.telemetry_env}}
    lock = threading.Condition()
    state = {"spent": spent, "reserved": 0.0, "running": 0, "renewing": 0, "stop": None, "status": 0, "corpus": None, "refused": {}}

    def append(run):
        with lock:
            runs.append(run)
            with runs_path.open("a") as f:
                f.write(json.dumps(run) + "\n")

    def server_part(arm):
        """The reserve of the server calls of a run.

        The calls of a CTX run (a query embedding and Jev for each search)
        have no dollar cap: the MCP proxy limits only their count. Thus the
        arm reserves an estimate of their cost (RUNNER.md).
        """
        return server_reserve if arm["mcp"] and server_reserve is not None else arm["serverReserveUsd"]

    def full_reserve(model, arm, task):
        """The caps of the parts of a run: the agent (the model gateway stops it there), the server calls and the judge panel."""
        return model["runCapUsd"] + server_part(arm) + (PANEL_CAP_USD if task in panel_tasks else 0)

    def stop_at_cap(reserve):
        state["stop"] = f"stop: ${state['spent']:.3f} spent, the next run can cost ${reserve:.2f}, cap ${cap_usd}"
        state["status"] = state["status"] or 3

    def admit(reserve):
        """Wait for an agent slot and for the cap: the spend, the reserves of the runs in flight and `reserve`."""
        with lock:
            while True:
                if state["stop"]:
                    return False
                if state["running"] < concurrency and state["spent"] + state["reserved"] + reserve <= cap_usd:
                    state["running"] += 1
                    state["reserved"] += reserve
                    return True
                if state["running"] == 0:
                    stop_at_cap(reserve)
                    return False
                lock.wait()

    def renew(reserve):
        """The reserve of the next attempt of a run, which keeps its agent slot: wait only for the cap."""
        with lock:
            state["renewing"] += 1
            try:
                while True:
                    if state["stop"]:
                        return False
                    if state["spent"] + state["reserved"] + reserve <= cap_usd:
                        state["reserved"] += reserve
                        return True
                    # Each run in flight waits here: no attempt runs that can free a reserve.
                    if state["renewing"] == state["running"]:
                        stop_at_cap(reserve)
                        lock.notify_all()
                        return False
                    lock.wait()
            finally:
                state["renewing"] -= 1

    def settle(reserve, cost):
        """The end of an attempt: its cost replaces its reserve; the run keeps its slot."""
        with lock:
            state["reserved"] -= reserve
            state["spent"] += cost
            lock.notify_all()

    def corpus_dir():
        # Only a baseline run that is not in the cache needs the files.
        with lock:
            if state["corpus"] is None:
                state["corpus"] = corpus.build(twin, args.repos)
                if not twin.get("store") and any(has_twin(config["arms"][a.split(":")[0]]) for a in arms):
                    corpus.twin_frontmatter(state["corpus"])
                if any(config["arms"][a.split(":")[0]].get("recordsRoots") for a in arms):
                    corpus.records_view(twin, state["corpus"])
            return state["corpus"]

    def run_job(job, reserve):
        """The attempts of one run, in the agent slot that `admit` gave it.

        When an attempt fails in the runner itself, it keeps its full reserve
        as spend, and the batch stops.
        """
        held = [reserve]
        try:
            attempts(job, reserve, held)
        except BaseException as error:
            with lock:
                state["stop"] = state["stop"] or f"stop: the runner failed on {job[2]} {job[3]} trial {job[4]}: {error!r}"
                state["status"] = state["status"] or 1
            raise
        finally:
            if held[0]:
                settle(held[0], held[0])
            with lock:
                state["running"] -= 1
                lock.notify_all()

    def attempts(job, reserve, held):
        base = job[2].split(":")[0]
        arm = config["arms"][base]
        # The run keeps the key of its agent slot until its last attempt ends.
        key = keys.get_nowait() if arm["mcp"] else None
        try:
            run_attempts(job, reserve, held, base, arm, key)
        finally:
            if key:
                keys.put(key)

    def run_attempts(job, reserve, held, base, arm, key):
        model_name, model, arm_name, task, trial, cached, cache_path = job
        endpoint = endpoints[build_of(arm_name)] if arm["mcp"] else None
        task_dir = args.tasks_dir / task
        server = server_part(arm)
        files = corpus_dir() if arm["mountCorpus"] or arm.get("mountRepos") or arm["goldContext"] or has_twin(arm) else None
        run = None
        for attempt in range(1, 4):
            if attempt > 1:
                if not renew(reserve):
                    return
                held[0] = reserve
            run_id = run_id_of(model_name, arm_name, task, trial)
            config_path = args.out / "configs" / f"{run_id}.json"
            config_path.parent.mkdir(exist_ok=True)
            job = job_config(args, config, twin, arm_name, arm, model, task_dir, run_id, files)
            config_path.write_text(json.dumps(job, indent=2))
            (args.out / "gateway" / run_id).mkdir(parents=True)
            (args.out / "gateway" / run_id / "reserve.txt").write_text(str(full_reserve(model, arm, task)))
            # The cap of the run in the gateway: the cost of a stopped run reads it, not the cap of a later invocation.
            (args.out / "gateway" / run_id / "cap.txt").write_text(str(model["runCapUsd"]))
            snapshot = {}
            if has_twin(arm):
                (args.out / "sources" / run_id).mkdir(parents=True)
            if proxied(arm):
                (args.out / "mcp" / run_id).mkdir(parents=True)
            if arm["mcp"]:
                snapshot["before"] = workspace_snapshot(endpoint["url"], key, twin["ctxOrg"], twin["ctxWorkspace"])
            started = time.time()
            print(f"run {run_id}", flush=True)
            # Agents at a time write their Harbor output to a log of each run.
            (args.out / "logs").mkdir(exist_ok=True)
            env = harbor_env(args, config, twin, arm, model, run_id, endpoint, files, key)
            if args.run_total_usd is not None:
                # The gateway counts each request at its worst price, so the agent never passes its part.
                # The judges get what the agent left (record_run).
                env.update(MODEL_GATEWAY_BUDGET_USD=f"{min(model['runCapUsd'], reserve - server):.4f}", MODEL_GATEWAY_STRICT="1")
            with (args.out / "logs" / f"{run_id}.log").open("w") as log, host_relay.relay(env.get("MCP_PROXY_UPSTREAM"), args.out / "mcp" / run_id):
                subprocess.run(
                    [str(Path(sys.executable).parent / "harbor"), "run", "--config", str(config_path), "--yes", "--no-delete"],
                    check=False, env=env,
                    stdout=log if concurrency > 1 else None, stderr=subprocess.STDOUT if concurrency > 1 else None,
                )
            ended = time.time()
            if arm["mcp"]:
                snapshot["after"] = workspace_snapshot(endpoint["url"], key, twin["ctxOrg"], twin["ctxWorkspace"])
            run = record_run(
                out=args.out, run_id=run_id, model=model_name, arm=arm_name, task=task, trial=trial,
                attempt=attempt, repos=repos, cap_usd=model["runCapUsd"], mcp=arm["mcp"], sources=has_twin(arm),
                started=started, ended=ended, telemetry_env=endpoint["telemetry"] if endpoint else args.telemetry_env,
                task_dir=task_dir, snapshot=snapshot, rovo=args.rovo["site"] if arm.get("rovo") else None,
                panel_and_agent_usd=None if args.run_total_usd is None else reserve - server,
                # An arm of OrgBench 1.1 measures nothing when one of its servers is missing.
                servers=checked_servers(arm, job),
                # The records arms: the tools of the session, and the GitHub owner of their `PR/` citations.
                session_tools=expected_tools(config, arm), optional_tools=optional_tools(config, arm), records_owner=arm.get("recordsRoots") and github_owner(twin),
            )
            # Each Claude generation of the run must use the Anthropic key of
            # the account (BYOK). The judge panel checks its own calls, and
            # its judgment fails with exit code 4 when one did not (`src/judge-cli.ts`).
            run["byok"] = byok_check(run["generations"], model["id"], unidentified=run["unidentifiedAnswers"])
            if (run.get("panel") or {}).get("notByok") and run["byok"] is not None:
                run["byok"]["notByok"].append({"reason": "the judge panel got a Claude answer that did not use the BYOK key"})
            not_byok = (run["byok"] or {}).get("notByok", [])
            if not_byok:
                # The run counts in no report: its spend did not use the BYOK key.
                run["valid"] = False
                run["invalidReasons"].append(f"BYOK: {len(not_byok)} Claude answers did not use the Anthropic key of the account")
            elif (run["byok"] or {}).get("unread"):
                # No record yet: the run counts when the next invocation reads it (`reread`).
                run["valid"] = False
                run["invalidReasons"].append(UNREAD)
            stopped_by_total = reserve < full_reserve(model, arm, task) and not not_byok and (run["gatewayRefused"] or (run["panel"] or {}).get("error"))
            if stopped_by_total:
                run["valid"] = False
                run["invalidReasons"].append(STOPPED)
            if base == "b1plus" and task in sentinel:
                run["sentinel"] = True
                run["cachedScore"] = cached["score"] if cached else None
            append(run)
            cost = run_cost(run)
            held[0] = 0
            settle(reserve, cost)
            with lock:
                if not_byok:
                    state["stop"] = f"BYOK check failed: {len(not_byok)} Claude answers of {run_id} did not use Anthropic with the Anthropic key of the account: {json.dumps(not_byok[:5])}. Each Claude call must use that key (the CTO); check the BYOK key in OpenRouter and the route of model-gateway.yaml."
                    state["status"] = 4
                hosted = bool(arm.get("rovo"))
                if proxied(arm) and (refused := refusal_stop(state["refused"], arm_name if hosted else build_of(arm_name), run, hosted=hosted)):
                    state["stop"] = state["stop"] or refused
                    state["status"] = state["status"] or 5
                if credits := credit_stop(arm_name, arm, args.out):
                    state["stop"] = state["stop"] or credits
                    state["status"] = state["status"] or 6
                spent_now = state["spent"]
            # A tier with aggregate results only prints no score of a task.
            result = "" if aggregate_only else f": score {run['score']} error {run['error']} ({run['errorClass']}) valid {run['valid']}"
            print(f"done {run_id}{result} cost ${cost:.4f} spent ${spent_now:.4f}", flush=True)
            if stopped_by_total:
                reserve = full_reserve(model, arm, task)
                continue
            if not_byok or run["errorClass"] != "infra":
                break
            with lock:
                state["status"] = state["status"] or 1
        if cache_path and run and run["errorClass"] is None and run["valid"]:
            cache_path.parent.mkdir(parents=True, exist_ok=True)
            cache_path.write_text(json.dumps(run))

    # A backend of the same name that another invocation runs makes the
    # start fail; it is not this invocation's, so it does not stop.
    started_backends = []
    try:
        remove_dead_trials()
        if builds:
            endpoints = start_builds(builds, started_backends, args.twin)
        invocation = args.out / "invocation.json"
        builds_of = lambda value: {name: b["sha"] for name, b in (value or {}).items()}
        new_builds = {name: {"ref": e["ref"], "sha": e["sha"], "mcpUrl": e["url"], "telemetryEnv": e["telemetry"], "plane": e["plane"]} for name, e in endpoints.items()} if builds else None
        model_ids = {name: model["id"] for name, model in config["models"].items()}
        # A record names its build only by its arm, and its model only by its short name: a folder keeps those of its first invocation.
        if runs and invocation.is_file():
            first = json.loads(invocation.read_text())
            if builds_of(first.get("builds")) != builds_of(new_builds):
                raise SystemExit(f"{args.out} holds the runs of other builds (invocation.json): give the same --kept and --candidate commits, or start a new run folder")
            if first.get("models") != model_ids:
                raise SystemExit(f"{args.out} holds the runs of other models (invocation.json): start a new run folder")
        invocation.write_text(json.dumps({
            "twin": args.twin, "tasksDir": str(args.tasks_dir), "tier": args.tier, "aggregateOnly": aggregate_only,
            "repos": repos, "corpus": corpus.snapshot(twin, args.repos), "mcpUrl": endpoints["kept"]["url"], "telemetryEnv": endpoints["kept"]["telemetry"],
            # The builds of a generation: each name with its ref, SHA, MCP, span environment and knowledge plane.
            "builds": new_builds,
            "surface": smoke and smoke.surface["hash"],
            "models": model_ids,
        }, indent=2))
        def jobs():
            """Each run of the invocation, task first, so that the arms of a task run near each other."""
            for model_name in models:
                model = dict(config["models"][model_name])
                if run_cap is not None:
                    model["runCapUsd"] = run_cap
                for index, task in enumerate(task_ids):
                    for arm_name in interleaved(arms, index):
                        for trial in range(1, config["arms"][arm_name.split(":")[0]].get("trials", trials) + 1):
                            yield model_name, model, arm_name, task, trial

        with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as pool:
            futures = []
            for model_name, model, arm_name, task, trial in jobs():
                key = run_key({"model": model_name, "arm": arm_name, "task": task, "trial": trial, "repos": repos})
                if key in done:
                    continue
                base = arm_name.split(":")[0]
                arm = config["arms"][base]
                cache_path, cached = None, None
                # A hosted server can change, as production can: the arm
                # tools-rovo never uses the cache, as the CTX arm.
                if not proxied(arm):
                    cache_path = CACHE / f"{cache_key(config, twin, base, model, args.tasks_dir / task, trial, args.repos)}.json"
                    cached = json.loads(cache_path.read_text()) if cache_path.is_file() else None
                    # The B1+ sentinel runs again, so that a drift of the cache shows.
                    fresh = args.no_cache or (base == "b1plus" and task in sentinel)
                    if cached and not fresh:
                        append({**cached, "cached": True})
                        print(f"cached {model_name} {arm_name} {task} trial {trial}", flush=True)
                        continue
                    if args.candidate and not fresh:
                        print(f"skip {model_name} {arm_name} {task} trial {trial}: not in the cache, and a generation takes its baselines from the cache", flush=True)
                        continue
                reserve = full_reserve(model, arm, task)
                if args.run_total_usd is not None and key not in stopped:
                    reserve = min(reserve, args.run_total_usd)
                if not admit(reserve):
                    break
                futures.append(pool.submit(run_job, (model_name, model, arm_name, task, trial, cached, cache_path), reserve))
            for future in futures:
                future.result()
        if state["stop"]:
            print(state["stop"], flush=True)
        # A run that waits for its generation record is not done, also after a stop.
        late = None if state["status"] == 4 else late_records(runs, runs_path, stopped=bool(state["stop"]))
        if late or state["stop"]:
            return late or state["status"]
        if smoke:
            report = analyze(args.out, 1.0)
            verdict = tiers.smoke_verdict(report, tier["verdict"])
            # Only a finished run keeps its verdict: a run that the cap stopped
            # returned above, and an infrastructure error is not a verdict of the surface.
            if not report["unresolvedInfraRunCount"]:
                smoke.write(verdict)
            print(f"smoke verdict for tool surface {smoke.surface['hash'][:12]}: {'pass' if verdict['pass'] else 'fail'} {verdict['reasons']} {verdict['numbers']}")
            return 0 if verdict["pass"] else 1
        return state["status"]
    finally:
        for name in started_backends:
            subprocess.run([str(STACK), "backend", "stop", "--name", name], check=False)
        if runs:
            print(write_report(args.out))
        if checks := [run["byok"] for run in runs if run.get("byok")]:
            print(f"BYOK check: {sum(c['checked'] for c in checks)} of {sum(c['generations'] for c in checks)} Claude generations of this folder read from OpenRouter, {'a failure stopped the batch' if any(c['notByok'] for c in checks) else 'none failed'}.")


if __name__ == "__main__":
    sys.exit(main())
