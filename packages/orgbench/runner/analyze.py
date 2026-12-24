"""The analyzer of OrgBench (phases 1 and 2, CTX-1664, CTX-1665): runs.jsonl -> report.json and report.md.

It reads the records of one run folder (record.py), and reports for each model
and corpus size (the scale sweep):

- the continuous score, pass@1 and pass^k of each arm;
- the paired delta of each arm against the arm tools (the primary
  comparator, ADR-075 revision 2026-12-01), against the arm checkout (the
  floor) and against B1+ for each task,
  with a bootstrap confidence interval over the tasks;
- the strata by family, lexical hook, probe hit, repository count and unlinked hops (T5) of the task;
- the cost ($/task, $/success), the tokens and the time;
- the process: MCP adoption, argument errors, own-service errors, and the
  requests of the arm tools to each source;
- the failure class of each failed run;
- the process metrics of each arm (gold listed and opened, hits opened for
  each search, linked items opened, `follow_links` calls, tool-search round
  trips, input errors, failed tool calls, empty results, turns, time,
  tokens, cost), and with the kept build, the delta of each arm against it,
  paired by task;
- for a generation: one row for each candidate build with the keep rule
  (ADR-075 decision 9) against the kept build, the top candidates for the
  holdout confirmation, and the B1+ sentinel;
- for the arm tools+ctx (OrgBench 1.1): the paired gain over the arm
  tools-neutral, the use of ctxpipe and of each vendor source apart, and the
  keep rule of each candidate build in that arm.

A CTX run with no D5 proof is not valid: the report lists it and leaves it out.
A run with an infrastructure error that did not run again is left out too. A
tier with aggregate results only (holdout, release) gives no result of a task.

  python analyze.py RUN_FOLDER [--pass-at 1.0] [--l0-win c1,c2]
"""

import argparse
import collections
import json
import random
import statistics
from typing import NamedTuple
from pathlib import Path

import corpus
from record import process_facts, run_cost, run_key, task_config, transcript

BASELINE = "b1plus"
# The primary comparator: the repositories and the vendor source tools.
TOOLS = "tools"
# The floor: the checkout of the question's repositories, and no context tool.
CHECKOUT = "checkout"
# The kept build of a generation, and the diagnostic arm: the kept build with
# Claude Code tool search off. Each candidate build is `ctx:c1`, `ctx:c2`, ...
KEPT, NO_TOOL_SEARCH = "ctx:kept", "ctx:kept-no-tool-search"
# OrgBench 1.1: the vendor tools and ctxpipe in one run, and its baseline: the
# vendor tools with the same sources sentence (run.py, `sources_text`).
COMBINED, NEUTRAL = "tools+ctx", "tools-neutral"


def build_of(arm):
    """The build that an arm with the ctxpipe MCP reads: `kept` for `ctx`, `tools+ctx`, a kept arm and the diagnostic arm, else the name of the candidate."""
    build = arm.partition(":")[2]
    return "kept" if build in ("", "kept", "kept-no-tool-search") else build


def combined(arm):
    """The arm reads the vendor tools and the ctxpipe MCP in one run; `arm` is its config in arms.json."""
    return bool(arm["mcp"] and arm.get("sourceTools"))


def own_comparison(arm):
    """The arm compares only with arms of its own harness: tools+ctx with tools-neutral, a records arm with the records arms."""
    return combined(arm) or bool(arm.get("recordsRoots"))


# The paired score deltas of the records arms (RUNNER.md, "The records arms"):
# (arm, baseline). run.py runs an arm with ctxpipe only as a build of the
# bench stack, so it is its kept build.
RECORDS_PAIRS = (("records+ctx:kept", "records"), ("records+ws", "records"), ("records+ws+ctx:kept", "records+ws"), ("records+ws+ctx:kept", "records+ctx:kept"))


def records_pairs(by_arm, tasks_meta):
    """The score and cost delta of each pair of RECORDS_PAIRS whose two arms ran."""
    return {
        f"{arm} − {baseline}": {"score": paired(by_arm, arm, tasks_meta, baseline), "costUsd": paired(by_arm, arm, tasks_meta, baseline, run_cost)}
        for arm, baseline in RECORDS_PAIRS
        if arm in by_arm and baseline in by_arm
    }


def records_summary(runs):
    """The facts of the runs of a records arm that `choice_summary` does not give: the runs that called ctxpipe first, that called `records` on a `workspace` path that the server answered, and that stopped at the turn limit, and the calls of `records` by root."""
    return {
        "ctxpipeFirstRuns": sum("ctxpipe" in (((r.get("choice") or {}).get("firstUse") or {}).get("providers") or []) for r in runs),
        "workspaceRuns": sum(bool(((r.get("records") or {}).get("roots") or {}).get("workspace")) for r in runs),
        "turnLimitRuns": sum(r.get("stopReason") == "error_max_turns" for r in runs),
        "roots": dict(sum((collections.Counter((r.get("records") or {}).get("roots") or {}) for r in runs), collections.Counter())),
    }


class Counts(NamedTuple):
    calls: int
    arg_errors: int


def ctxpipe_counts(run):
    """The ctxpipe MCP calls and argument errors of a run: its entry in `providers`, else (a record of an earlier recorder, with ctxpipe as its only MCP server) the MCP counts."""
    entry = (run.get("providers") or {}).get("ctxpipe")
    return Counts(entry["calls"], entry["argErrors"]) if entry else Counts(run["mcpCalls"], run["argErrors"])


def failure_class(run, arm):
    """The failure class of a failed run; `arm` is its config in arms.json.

    "Tool not used": the arm has a route (the ctxpipe MCP, the vendor source
    tools, or both), and the run called none. A run of the arm tools+ctx that
    used only the vendor tools used a tool.
    """
    if run["errorClass"] == "own-service":
        return "own-service error"
    if run["errorClass"] == "infra":
        return "infra"
    used = (arm["mcp"] and ctxpipe_counts(run).calls) or (arm.get("sourceTools") and source_calls(run, arm)) or (arm.get("recordsRoots") and run["mcpCalls"])
    if (arm["mcp"] or arm.get("sourceTools") or arm.get("recordsRoots")) and not used:
        return "tool not used"
    if arm["goldContext"]:
        return "reasoning with gold opened"
    if run["goldOpened"] is None:
        return "no transcript"
    if run["goldOpened"]:
        return "reasoning with gold opened"
    if run["argErrors"]:
        return "bad args"
    return "retrieval miss"


def source_calls(run, arm=None):
    """The calls of a run to its vendor source tools: the MCP calls (GitHub, Atlassian; not ctxpipe in an `arm` with the ctxpipe MCP), and the requests to the Zulip API and the list archive (curl)."""
    vendor = run["mcpCalls"] - (ctxpipe_counts(run).calls if arm and arm["mcp"] else 0)
    return vendor + sum(sum((run.get("sources") or {}).get(service, {}).values()) for service in ("zulip", "mail"))


def bootstrap_ci(values, rounds=10000, seed=0):
    """The 95% interval of the mean, by resampling the tasks."""
    if len(values) < 2:
        return None
    rng = random.Random(seed)
    means = sorted(statistics.fmean(rng.choices(values, k=len(values))) for _ in range(rounds))
    return [round(means[int(0.025 * rounds)], 4), round(means[int(0.975 * rounds) - 1], 4)]


def smallest_effect(values):
    """The smallest true difference that a set of paired differences finds with 80% power, at the 5% level of a two-sided test."""
    return round(2.8 * statistics.stdev(values) / len(values) ** 0.5, 4) if len(values) > 1 else None


def mean(values):
    values = [v for v in values if v is not None]
    return round(statistics.fmean(values), 4) if values else None


def arm_summary(runs, pass_at, arm):
    by_task = group(runs, "task")
    k = min(len(v) for v in by_task.values())
    passes = [r["score"] >= pass_at for r in runs]
    cost = sum(run_cost(r) for r in runs)
    tool_calls = sum(sum(r["toolCalls"].values()) for r in runs)
    mcp_calls = sum(r["mcpCalls"] for r in runs)
    summary = {
        "runs": len(runs),
        "tasks": len(by_task),
        "score": mean(r["score"] for r in runs),
        # pass@1 reads the first trial of each task; pass^k needs each of the first k trials to pass.
        "pass@1": mean(min(rs, key=lambda r: r["trial"])["score"] >= pass_at for rs in by_task.values()),
        f"pass^{k}": mean(all(r["score"] >= pass_at for r in sorted(rs, key=lambda r: r["trial"])[:k]) for rs in by_task.values()),
        # The mean cost of one run of one task.
        "usdPerTask": round(cost / len(runs), 4),
        "usdPerSuccess": round(cost / sum(passes), 4) if any(passes) else None,
        "usdTotal": round(cost, 4),
        "tokens": {t: mean(r["tokens"][t] for r in runs) for t in ("input", "output", "cacheRead", "cacheWrite")},
        "wallSeconds": mean(r["wallSeconds"] for r in runs),
        "agentSeconds": mean(r["agentSeconds"] for r in runs),
        "turns": mean(r["turns"] for r in runs),
        "cachedRuns": sum(bool(r.get("cached")) for r in runs),
        "ownServiceErrorRuns": sum(r["errorClass"] == "own-service" for r in runs),
        # Runs that stopped at a limit: the gateway cap, the turn, dollar or time limit.
        "limitStops": sum(bool(r.get("gatewayRefused")) or str(r.get("stopReason") or "").startswith("error_max") for r in runs),
        "failureClasses": dict(collections.Counter(failure_class(r, arm) for r in runs if r["score"] < pass_at)),
        # The runs with Claude Code tool search on (`ToolSearch` in the session tools).
        "toolSearchRuns": sum(bool(r.get("toolSearch")) for r in runs),
    }
    # The ctxpipe MCP: in the arm tools+ctx, the other MCP servers are sources.
    ctx_calls, ctx_args = (sum(ctxpipe_counts(r).calls for r in runs), sum(ctxpipe_counts(r).arg_errors for r in runs)) if arm["mcp"] else (0, 0)
    if arm.get("sourceTools"):
        sum_routes = lambda service: dict(sum((collections.Counter((r.get("sources") or {}).get(service, {})) for r in runs), collections.Counter()))
        summary["sources"] = {
            "mcpCalls": mcp_calls - ctx_calls,
            "tasksWithZeroSourceCalls": sum(all(source_calls(r, arm) == 0 for r in rs) for rs in by_task.values()),
            "requests": {service: routes for service in ("github", "jira", "confluence", "zulip", "mail") if (routes := sum_routes(service))},
        }
    if arm.get("combines") or arm.get("recordsRoots"):
        summary["choice"] = choice_summary(runs, pass_at, arm)
    if arm.get("recordsRoots"):
        summary["records"] = records_summary(runs)
    if arm["mcp"]:
        summary["mcp"] = {
            "calls": ctx_calls,
            "shareOfToolCalls": round(ctx_calls / tool_calls, 4) if tool_calls else None,
            "tasksWithZeroMcpCalls": sum(all(ctxpipe_counts(r).calls == 0 for r in rs) for rs in by_task.values()),
            "argErrors": ctx_args,
            "argErrorRate": round(ctx_args / ctx_calls, 4) if ctx_calls else None,
            "serverTools": dict(sum((collections.Counter(r["server"].get("tools", {})) for r in runs), collections.Counter())),
            "jevCalls": sum(r["server"].get("jevCalls", 0) for r in runs),
            # Two SHAs of one branch: the snapshot moved during the runs.
            "served": dict(sum((collections.Counter(r.get("served", {})) for r in runs), collections.Counter())),
        }
    return summary


def choice_summary(runs, pass_at, arm):
    """The routes of the runs of an arm of OrgBench 1.1 (tools-neutral, tools+ctx).

    For each arm: the first source that each run loaded and called, the runs
    with no source call, the state of each server, and the calls and errors
    of each source apart. With the ctxpipe MCP also: the runs with a ctxpipe
    call (the adoption), the runs in which ToolSearch loaded a ctxpipe tool
    and the agent never called ctxpipe (`selectedNotUsed`), the runs with
    only vendor calls (valid runs with no ctxpipe adoption) and how many
    passed, and the mean number of the first message that called ctxpipe.
    """
    choices = [r.get("choice") or {} for r in runs]
    providers = collections.defaultdict(collections.Counter)
    for r in runs:
        for name, entry in (r.get("providers") or {}).items():
            providers[name].update({k: v for k, v in entry.items() if k in ("calls", "argErrors", "ownServiceErrors")})
    for entry in providers.values():
        if "argErrors" in entry:
            entry["argErrorRate"] = round(entry["argErrors"] / entry["calls"], 4) if entry.get("calls") else None
    servers = collections.defaultdict(collections.Counter)
    for c in choices:
        for name, state in (c.get("servers") or {}).items():
            servers[name][state] += 1
    # The sources of the first message of each run that loaded or called a source: parallel calls are one message.
    first = lambda key: dict(collections.Counter("+".join((c.get(key) or {}).get("providers") or ["none"]) for c in choices))
    ctxpipe_runs = [bool(arm["mcp"] and ctxpipe_counts(r).calls) for r in runs]
    summary = {
        "runs": len(runs),
        "noSourceRuns": sum(not used and not source_calls(r, arm) for r, used in zip(runs, ctxpipe_runs)),
        "firstSelection": first("firstSelection"),
        "firstUse": first("firstUse"),
        "servers": {name: dict(states) for name, states in servers.items()},
        "providers": {name: dict(entry) for name, entry in providers.items()},
    }
    if arm["mcp"]:
        vendor_only = [r for r, used in zip(runs, ctxpipe_runs) if not used and source_calls(r, arm)]
        summary |= {
            "ctxpipeRuns": sum(ctxpipe_runs),
            "ctxpipeAdoption": round(sum(ctxpipe_runs) / len(runs), 4),
            "selectedNotUsed": sum(bool((c.get("selected") or {}).get("ctxpipe")) and not used for c, used in zip(choices, ctxpipe_runs)),
            "vendorOnlyRuns": len(vendor_only),
            "vendorOnlyPasses": sum(r["score"] >= pass_at for r in vendor_only),
            "firstCtxpipeUse": mean(c.get("firstCtxpipeUse") for c in choices),
        }
    return summary


def arm_config(config, arm):
    """The config of an arm in arms.json: `ctx:kept`, `ctx:c1`, … are the arm `ctx`."""
    return config["arms"][arm.split(":")[0]]


def task_means(runs, value):
    return {t: statistics.fmean(value(r) for r in rs) for t, rs in group(runs, "task").items()}


def bound(name, deltas, margin, worse):
    """Non-inferiority of one metric: the 95% bound of the per-task delta (candidate - kept) against its margin.

    `worse` is -1 when a lower value is a loss (score), +1 when a higher value is a loss (cost).
    """
    values = list(deltas.values())
    ci = bootstrap_ci(values)
    result = {"metric": name, "tasks": len(values), "delta": mean(values), "ci95": ci, "margin": round(margin, 4)}
    if ci is None:
        return result | {"state": "unknown"}
    # The loss side of the interval, as a positive number when it is a loss.
    near, far = (-ci[1], -ci[0]) if worse < 0 else (ci[0], ci[1])
    state = "inferior" if near > margin else "non-inferior" if far < margin else "unknown"
    return result | {"state": state}


def win(name, deltas):
    """A process win: the 95% interval of the per-task gain (positive is better) lies above 0."""
    values = list(deltas.values())
    ci = bootstrap_ci(values)
    return {"metric": name, "tasks": len(values), "gain": mean(values), "ci95": ci, "win": bool(ci and ci[0] > 0)}


def keep_rule(candidate, kept, tasks_meta, rules, l0_win, family="ctx"):
    """The keep rule of ADR-075 decision 9 for a candidate build against the kept build of the same batch.

    Keep: an L0 win (given) or an L2-process win (argument errors, tool adoption), and
    non-inferiority on success, cost and harm: the 95% bound of each excludes a loss larger
    than its margin. Reject: a bound shows a loss larger than its margin. Else inconclusive,
    which does not keep the change. In the arm tools+ctx (`family`), the
    argument error rate of a task is its ctxpipe argument errors over its
    ctxpipe calls, over all its trials, and only the tasks with a ctxpipe
    call in both builds pair: a trial with no ctxpipe call has no rate, so a
    candidate that calls ctxpipe less gets no win from it.
    """
    tasks = sorted(set(group(candidate, "task")) & set(group(kept, "task")))
    pick = lambda runs: [r for r in runs if r["task"] in tasks]
    candidate, kept = pick(candidate), pick(kept)

    def delta(value, among=tasks):
        c, k = task_means(candidate, value), task_means(kept, value)
        return {t: c[t] - k[t] for t in among}

    margins = rules["margins"]
    kept_cost = mean(task_means(kept, run_cost).values()) or 0
    harm_tasks = [t for t in tasks if tasks_meta[t].get("family") in rules["harmFamilies"]]
    guards = [
        bound("score", delta(lambda r: r["score"]), margins["score"], -1),
        bound("costUsd", delta(run_cost), margins["costShare"] * kept_cost, +1),
        bound("harm", delta(lambda r: r["score"], harm_tasks), margins["harm"], -1),
    ]
    # The ctxpipe MCP alone: in the arm tools+ctx, a call of a vendor tool is no adoption.
    calls = lambda r: ctxpipe_counts(r).calls
    if family == COMBINED:
        def rates(runs):
            totals = {t: (sum(ctxpipe_counts(r).arg_errors for r in rs), sum(map(calls, rs))) for t, rs in group(runs, "task").items()}
            return {t: errors / n for t, (errors, n) in totals.items() if n}
        c, k = rates(candidate), rates(kept)
        arg_gains = {t: k[t] - c[t] for t in tasks if t in c and t in k}
    else:
        arg_gains = {t: -d for t, d in delta(lambda r: ctxpipe_counts(r).arg_errors / calls(r) if calls(r) else 0.0).items()}
    process = [
        # Fewer argument errors and more tool adoption are gains.
        win("argErrorRate", arg_gains),
        win("toolAdoption", delta(lambda r: float(calls(r) > 0))),
    ]
    won = l0_win or any(p["win"] for p in process)
    reasons = []
    if len(tasks) < rules["minTasks"]:
        reasons.append(f"{len(tasks)} paired tasks, fewer than {rules['minTasks']}")
    inferior = [g["metric"] for g in guards if g["state"] == "inferior"]
    unknown = [g["metric"] for g in guards if g["state"] == "unknown"]
    if inferior:
        verdict = "reject"
        reasons.append(f"a loss larger than the margin: {', '.join(inferior)}")
    else:
        if unknown:
            reasons.append(f"non-inferiority not shown: {', '.join(unknown)}")
        if not won:
            reasons.append("no L0 or L2-process win")
        verdict = "inconclusive" if reasons else "keep"
    return {"verdict": verdict, "reasons": reasons, "tasks": len(tasks), "l0Win": l0_win, "guards": guards, "process": process}


def generation(by_arm, tasks_meta, rules, l0_wins, builds, family="ctx"):
    """One row for each candidate build of a generation (and the diagnostic arm), each against the kept build of the same arm `family` (`ctx` or `tools+ctx`).

    A row has the keep rule with its guards and process gains, the score and
    the cost of the arm, its tool adoption (the share of runs with a ctxpipe
    call) and its argument error rate. The top candidates are the kept ones
    first, then the inconclusive ones, each by the delta of the score; a
    rejected candidate is never a top one. They go to the holdout confirmation.
    """
    kept = f"{family}:kept"
    rows = []
    for arm in sorted(a for a in by_arm if a.startswith(f"{family}:") and a != kept):
        name = build_of(arm)
        runs = by_arm[arm]
        mcp_calls = sum(ctxpipe_counts(r).calls for r in runs)
        rule = keep_rule(runs, by_arm[kept], tasks_meta, rules, name in l0_wins, family)
        build = (builds or {}).get(name, {})
        rows.append({
            "arm": arm,
            "ref": build.get("ref"),
            "sha": build.get("sha"),
            # The diagnostic arm changes the harness, not the build: no verdict.
            "verdict": "diagnostic" if arm == NO_TOOL_SEARCH else rule["verdict"],
            "score": mean(r["score"] for r in runs),
            "usdPerTask": round(sum(run_cost(r) for r in runs) / len(runs), 4),
            "adoption": mean(float(ctxpipe_counts(r).calls > 0) for r in runs),
            "argErrorRate": round(sum(ctxpipe_counts(r).arg_errors for r in runs) / mcp_calls, 4) if mcp_calls else None,
            "keep": rule,
        })
    # A candidate of the invocation with no counted run (each run invalid, or
    # an unresolved infrastructure error) has a row too: it is inconclusive.
    for name, build in sorted((builds or {}).items()):
        if name != build_of(KEPT) and f"{family}:{name}" not in by_arm:
            rows.append({
                "arm": f"{family}:{name}", "ref": build.get("ref"), "sha": build.get("sha"), "verdict": "inconclusive",
                "score": None, "usdPerTask": None, "adoption": None, "argErrorRate": None, "keep": None,
                "reason": "no counted run: each run is invalid or has an unresolved infrastructure error",
            })
    order = {"keep": 0, "inconclusive": 1}
    ranked = sorted((r for r in rows if r["verdict"] in order and r["keep"]), key=lambda r: (order[r["verdict"]], -(r["keep"]["guards"][0]["delta"] or 0)))
    # The top two go to the holdout confirmation.
    return {"rows": rows, "top": [r["arm"] for r in ranked[:2]]}


def with_facts(run, tasks_dir):
    """The run with its process facts and empty results.

    A record of an earlier recorder reads them from its transcript and its
    task; with no transcript, each fact is None, and the metrics leave the
    run out.
    """
    if isinstance(run.get("searches"), list) and "emptyResults" in run:
        return run
    path = Path(run.get("trialDir", "")) / "agent" / "claude-code.txt"
    if not path.is_file():
        facts = ("goldListed", "goldOpened", "goldCount", "searches", "linkedOpened", "followLinksCalls", "toolSearchCalls", "inputErrors")
        return {**run, **dict.fromkeys(facts), "emptyResults": run.get("emptyResults")}
    parsed = transcript(path)
    return {**run, **process_facts(parsed[3], Path(tasks_dir) / run["task"]), "emptyResults": run.get("emptyResults", parsed[5])}


def gold_share(run, key):
    """The share of the gold sources of the task in `key`; none for a task with no gold source or a run with no facts."""
    return len(run[key]) / run["goldCount"] if run[key] is not None and run["goldCount"] else None


def hits_opened(run):
    """The mean over the searches of a run of the share of the refs of each search that the run read after it."""
    shares = [len(s["opened"]) / len(s["refs"]) for s in run["searches"] or [] if s["refs"]]
    return statistics.fmean(shares) if shares else None


# The process metrics of a run: facts of the run with less noise than its
# score. Each has its label in report.md.
PROCESS_METRICS = {
    "goldListed": ("Gold listed", lambda r: gold_share(r, "goldListed")),
    "goldOpened": ("Gold opened", lambda r: gold_share(r, "goldOpened")),
    "hitsOpened": ("Hits opened per search", hits_opened),
    "linkedOpened": ("Linked items opened", lambda r: r["linkedOpened"]),
    "followLinksCalls": ("follow_links calls", lambda r: r["followLinksCalls"]),
    "toolSearchCalls": ("Tool-search round trips", lambda r: r["toolSearchCalls"]),
    "inputErrors": ("Input errors", lambda r: r["inputErrors"]),
    # The MCP error results: tool errors and argument errors.
    "failedToolCalls": ("Failed tool calls", lambda r: sum(r.get("mcpErrors", {}).values())),
    "emptyResults": ("Empty results", lambda r: r["emptyResults"]),
    "turns": ("Turns", lambda r: r.get("turns")),
    "agentSeconds": ("Agent seconds", lambda r: r.get("agentSeconds")),
    "tokens": ("Tokens", lambda r: sum((r.get("tokens") or {}).values())),
    "costUsd": ("$/run", run_cost),
}


def process_metrics(by_arm):
    """The process metrics of each arm, and, when the kept build ran, the delta of each other arm against it, paired by task.

    A delta is the mean over the paired tasks of (mean of the arm's trials -
    mean of the kept trials), with a 95% bootstrap interval over the tasks. A
    run with no value (a task with no gold source, a run with no transcript)
    is left out.
    """
    values = {arm: [(r["task"], {m: f(r) for m, (_, f) in PROCESS_METRICS.items()}) for r in runs] for arm, runs in by_arm.items()}

    def per_task(arm, metric):
        tasks = collections.defaultdict(list)
        for task, v in values[arm]:
            if v[metric] is not None:
                tasks[task].append(v[metric])
        return {t: statistics.fmean(v) for t, v in tasks.items()}

    # The kept build first: the row that each delta compares with. A build of
    # the arm tools+ctx compares with tools+ctx:kept, each other arm with ctx:kept.
    kept_of = lambda arm: f"{COMBINED}:kept" if arm.startswith(f"{COMBINED}:") else KEPT
    arms = {arm: {m: mean(v[m] for _, v in values[arm]) for m in PROCESS_METRICS} for arm in sorted(by_arm, key=lambda a: (a != KEPT, a))}
    paired = {}
    for arm in sorted(a for a in by_arm if a != kept_of(a) and kept_of(a) in by_arm):
        paired[arm] = {}
        for metric in PROCESS_METRICS:
            other, kept = per_task(arm, metric), per_task(kept_of(arm), metric)
            deltas = [other[t] - kept[t] for t in sorted(other.keys() & kept.keys())]
            paired[arm][metric] = {"tasks": len(deltas), "delta": mean(deltas), "ci95": bootstrap_ci(deltas)}
    return {"arms": arms, "paired": paired}


def sentinel_drift(runs, rules):
    """The B1+ sentinel: the fresh B1+ runs of a generation against their cached records."""
    pairs = [(r["score"], r["cachedScore"]) for r in runs if r.get("sentinel")]
    compared = [abs(a - b) for a, b in pairs if b is not None]
    drift = mean(compared)
    return {"runs": len(pairs), "compared": len(compared), "drift": drift, "maxDrift": rules["maxDrift"], "drifted": drift is not None and drift > rules["maxDrift"]}


def workspace_shas(run):
    """The SHAs of the Workspace branch that a CTX run read (a pinned repository has its SHA as its branch)."""
    return sorted({ref.split("@")[1] for ref in run.get("served", {}) if ref.split("@")[0] != ref.split("@")[1]})


def paired(runs_by_arm, arm, tasks_meta, baseline=BASELINE, value=lambda r: r["score"]):
    """The per-task delta of `arm` against `baseline` (B1+, or the arm tools), the mean `value` (the score) of the trials of each task."""
    task_score = lambda runs: {t: statistics.fmean(value(r) for r in rs) for t, rs in group(runs, "task").items()}
    base, other = task_score(runs_by_arm[baseline]), task_score(runs_by_arm[arm])
    deltas = {t: round(other[t] - base[t], 4) for t in sorted(base.keys() & other.keys())}
    strata = {}
    for name, key in (("family", "family"), ("lexicalHook", "lexical_hook"), ("probeHit", "probe_hit"), ("repoCount", "repoBucket"), ("unlinkedHops", "unlinked_hops"), ("oneTracker", "one_tracker")):
        groups = collections.defaultdict(list)
        for t, d in deltas.items():
            groups[str(tasks_meta[t].get(key))].append(d)
        strata[name] = {g: {"tasks": len(v), "delta": mean(v)} for g, v in sorted(groups.items())}
    values = list(deltas.values())
    return {"tasks": len(values), "delta": mean(values), "ci95": bootstrap_ci(values), "smallestEffect": smallest_effect(values), "perTask": deltas, "strata": strata}


def group(runs, *keys):
    groups = collections.defaultdict(list)
    for r in runs:
        groups[tuple(r[k] for k in keys) if len(keys) > 1 else r[keys[0]]].append(r)
    return groups


def task_metadata(tasks_dir, task):
    meta = task_config(Path(tasks_dir) / task).get("metadata", {})
    count = len(meta.get("repos", []))
    return {
        "family": meta.get("family"),
        "lexical_hook": meta.get("lexical_hook"),
        # The probe named a part of the gold from the task text alone (v2).
        "probe_hit": meta.get("probe_hit"),
        # T5: the gold records that only a semantic hop reaches (CTX-1865).
        "unlinked_hops": meta.get("unlinked_hops"),
        # T5: the gold needs only the issues and pull requests of one tracker.
        "one_tracker": meta.get("one_tracker"),
        "repoBucket": ("3+" if count >= 3 else str(count)) if count else None,
    }


def analyze(folder, pass_at, l0_wins=()):
    invocation = json.loads((folder / "invocation.json").read_text())
    config = json.loads((Path(__file__).resolve().parent / "arms.json").read_text())
    rules = json.loads((Path(__file__).resolve().parent / "tiers.json").read_text())
    aggregate_only = invocation.get("aggregateOnly", False)
    records = [json.loads(line) for line in (folder / "runs.jsonl").read_text().splitlines()]
    # The last record of each run counts: an infrastructure error ran again.
    latest = {}
    for r in records:
        latest[run_key(r)] = r
    # An infrastructure error with another fault too (a missing span, BYOK) is in `invalid`.
    infra = [r for r in latest.values() if r["errorClass"] == "infra" and not r["invalidReasons"]]
    invalid = [r for r in latest.values() if not r["valid"] and r not in infra]
    # Each counted run with its process facts (a record of an earlier recorder reads them from its transcript).
    counted = [with_facts(r, invocation["tasksDir"]) for r in latest.values() if r["valid"] and r["errorClass"] != "infra"]
    tasks_meta = {t: task_metadata(invocation["tasksDir"], t) for t in {r["task"] for r in records}}
    report = {
        "twin": invocation["twin"],
        "tier": invocation.get("tier"),
        "aggregateOnly": aggregate_only,
        "mcpUrl": invocation["mcpUrl"],
        "builds": invocation.get("builds"),
        # The model of each short name: it changes with time (ADR-075, revision 2026-12-22).
        "models": invocation.get("models") or {},
        # The snapshot of the baseline arms; each CTX run names the snapshot it read (`served`).
        "contextSha": corpus.load_twin(invocation["twin"])["context"]["sha"],
        "passAt": pass_at,
        "spendUsd": round(sum(run_cost(r) for r in records if not r.get("cached")), 4),
        "infraRetries": sum(r["errorClass"] == "infra" for r in records),
        # A run id names its task, so a tier with aggregates only lists no run.
        "invalidRuns": [] if aggregate_only else [{"runId": r["runId"], "reasons": r["invalidReasons"]} for r in invalid],
        "unresolvedInfraRuns": [] if aggregate_only else [{"runId": r["runId"], "error": r["error"]} for r in infra],
        "invalidRunCount": len(invalid),
        "unresolvedInfraRunCount": len(infra),
        "tasks": {} if aggregate_only else tasks_meta,
        "groups": [],
    }
    for (model, repos), runs in sorted(group(counted, "model", "repos").items()):
        by_arm = group(runs, "arm")
        entry = {
            "model": model,
            "repos": repos,
            "arms": {arm: arm_summary(rs, pass_at, arm_config(config, arm)) for arm, rs in sorted(by_arm.items())},
            # The arm tools+ctx compares only with tools-neutral (`incremental`), and a records arm only with the records arms (`recordsPaired`).
            "paired": {arm: paired(by_arm, arm, tasks_meta) for arm in sorted(by_arm) if arm != BASELINE and BASELINE in by_arm and not own_comparison(arm_config(config, arm))},
            # The primary comparator (ADR-075, revision 2026-12-01).
            "pairedTools": {arm: paired(by_arm, arm, tasks_meta, TOOLS) for arm in sorted(by_arm) if arm != TOOLS and TOOLS in by_arm and not own_comparison(arm_config(config, arm))},
            "pairedCheckout": {arm: paired(by_arm, arm, tasks_meta, CHECKOUT) for arm in sorted(by_arm) if arm != CHECKOUT and CHECKOUT in by_arm and not own_comparison(arm_config(config, arm))},
            "runs": [] if aggregate_only else [
                {k: r[k] for k in ("task", "arm", "trial", "score", "mcpCalls", "argErrors", "errorClass")}
                # Each search with its refs and the opened ones.
                | {"goldOpened": r["goldOpened"], "searches": r["searches"]}
                | {"usd": round(run_cost(r), 4), "workspaceShas": workspace_shas(r)}
                | {"failure": failure_class(r, arm_config(config, r["arm"])) if r["score"] < pass_at else None}
                for r in sorted(runs, key=lambda r: (r["task"], r["arm"], r["trial"]))
            ],
        }
        entry["processMetrics"] = process_metrics(by_arm)
        # OrgBench 1.1: what ctxpipe adds to the vendor tools, against the
        # vendor tools with the same sentence (tools-neutral), paired by task.
        # A report with no such arm keeps its earlier keys.
        if incremental := {
            arm: {"baseline": NEUTRAL, "score": paired(by_arm, arm, tasks_meta, NEUTRAL), "costUsd": paired(by_arm, arm, tasks_meta, NEUTRAL, run_cost)}
            for arm in sorted(by_arm) if combined(arm_config(config, arm)) and NEUTRAL in by_arm
        }:
            entry["incremental"] = incremental
        if pairs := records_pairs(by_arm, tasks_meta):
            entry["recordsPaired"] = pairs
        candidates = [name for name in invocation.get("builds") or {} if name != build_of(KEPT)]
        if KEPT in by_arm and (candidates or len([a for a in by_arm if a.startswith("ctx:")]) > 1):
            entry["generation"] = generation(by_arm, tasks_meta, rules["keep"], l0_wins, invocation.get("builds"))
        if f"{COMBINED}:kept" in by_arm and (candidates or len([a for a in by_arm if a.startswith(f"{COMBINED}:")]) > 1):
            entry["combinedGeneration"] = generation(by_arm, tasks_meta, rules["keep"], l0_wins, invocation.get("builds"), COMBINED)
        if any(r.get("sentinel") for r in runs):
            entry["sentinel"] = sentinel_drift(runs, rules["sentinel"])
        if aggregate_only:
            # A holdout or sealed task gives no result of its own (ADR-075
            # decision 12); a stratum can hold one task, so it goes too.
            for p in [*entry["paired"].values(), *entry["pairedTools"].values(), *entry["pairedCheckout"].values(), *(part for i in [*entry.get("incremental", {}).values(), *entry.get("recordsPaired", {}).values()] for part in (i["score"], i["costUsd"]))]:
                del p["perTask"], p["strata"]
        report["groups"].append(entry)
    return report


def generation_lines(gen, arms, builds, family, twin, model):
    """The lines of report.md of a generation in the arm `family`, each candidate against the kept build of that arm (`arms`: the summary of each arm)."""
    kept_arm = f"{family}:kept"
    kept = arms[kept_arm]
    lines = [f"**Generation: each candidate against {kept_arm}** (score {kept['score']}, ${kept['usdPerTask']}/task). Keep rule of ADR-075 decision 9; a delta is candidate − kept over the paired tasks, with its 95% bootstrap interval.", ""]
    lines += ["| Arm | Build | Verdict | Paired tasks | Score | Score Δ (95% CI) | $/task | $ Δ (95% CI) | Harm Δ (95% CI) | Adoption | Adoption gain (95% CI) | Arg error rate | Arg error gain (95% CI) | L0 win |",
              "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    for r in gen["rows"]:
        if not r["keep"]:
            lines.append(f"| {r['arm']} | {r['ref']} `{(r['sha'] or '')[:8]}` | **{r['verdict']}** | 0 | | | | | | | | | | |")
            continue
        score, cost, harm = r["keep"]["guards"]
        args_gain, adoption = r["keep"]["process"]
        lines.append(
            f"| {r['arm']} | {r['ref']} `{(r['sha'] or '')[:8]}` | **{r['verdict']}** | {r['keep']['tasks']} | {r['score']} | {score['delta']} {score['ci95']} | {r['usdPerTask']} | {cost['delta']} {cost['ci95']} |"
            f" {harm['delta']} {harm['ci95']} (n={harm['tasks']}) | {r['adoption']} | {adoption['gain']} {adoption['ci95']} | {r['argErrorRate']} | {args_gain['gain']} {args_gain['ci95']} | {r['keep']['l0Win']} |"
        )
    lines.append("")
    for r in gen["rows"]:
        if reasons := (r["keep"] or {}).get("reasons") or ([r["reason"]] if r.get("reason") else []):
            lines.append(f"- {r['arm']}: " + "; ".join(reasons) + ".")
    lines.append("")
    if gen["top"]:
        refs = " ".join(f"--candidate {next(r['ref'] for r in gen['rows'] if r['arm'] == arm)}" for arm in gen["top"])
        kept_ref = (builds or {}).get("kept", {}).get("ref")
        if family == COMBINED:
            # With a candidate, the baseline comes from the cache only: a first run with the kept build alone fills it.
            base = f"run.py --twin {twin} --models {model} --tier holdout --arms {NEUTRAL},{COMBINED} --kept {kept_ref}"
            lines.append(f"**Top candidates for the holdout confirmation:** {', '.join(gen['top'])}. Run them on the holdout split (aggregates only): `{base} {refs} --out RUN`. When the holdout runs of {NEUTRAL} are not in the cache, first run `{base} --out RUN`.")
        else:
            lines.append(f"**Top candidates for the holdout confirmation:** {', '.join(gen['top'])}. Run them on the holdout split (aggregates only): `run.py --tier holdout --kept {kept_ref} {refs} --out RUN`.")
    else:
        lines.append("**No candidate for the holdout confirmation:** each candidate was rejected.")
    lines.append("")
    return lines


def markdown(report):
    lines = [f"# OrgBench report: {report['twin']}", ""]
    lines.append(f"B1+ and ORACLE corpus: the plan of the twin and the context repo at `{report['contextSha'][:8]}`. CTX MCP: `{report['mcpUrl']}`. A run passes at a score of {report['passAt']} or more. Spend of this folder: ${report['spendUsd']}. Infrastructure retries: {report['infraRetries']}.")
    if report["tier"]:
        lines.append(f"Tier: {report['tier']}{' (aggregate results only)' if report['aggregateOnly'] else ''}.")
    if report["aggregateOnly"]:
        lines.append(f"Invalid runs (left out): {report['invalidRunCount']}. Infrastructure errors that did not run again (left out): {report['unresolvedInfraRunCount']}.")
    if report["builds"]:
        # A run folder of an earlier runner has no plane for each build.
        lines.append("Builds of the generation (backends of the bench stack): " + "; ".join(
            f"`{name}` {b['ref']} at `{b['sha'][:12]}` ({b['mcpUrl']}, `{b['telemetryEnv']}`" + (f", knowledge plane `{b['plane']}`" if b.get("plane") else "") + ")"
            for name, b in report["builds"].items()
        ) + ".")
    lines.append("")
    if report["invalidRuns"]:
        lines += ["**Invalid runs (left out):**", ""] + [f"- `{r['runId']}`: {'; '.join(r['reasons'])}" for r in report["invalidRuns"]] + [""]
    if report["unresolvedInfraRuns"]:
        lines += ["**Infrastructure errors that did not run again (left out):**", ""] + [f"- `{r['runId']}`: {r['error']}" for r in report["unresolvedInfraRuns"]] + [""]
    for g in report["groups"]:
        lines += [f"## {g['model']}, {g['repos']} repositories", ""]
        if g["model"] in report["models"]:
            lines += [f"The model is `{report['models'][g['model']]}`.", ""]
        lines += ["| Arm | Runs | Tasks | Score | pass@1 | pass^k | $/task | $/success | Input | Output | Cache read | Cache write | Wall s | Turns | Cached |",
                  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
        for arm, s in g["arms"].items():
            k = next(key for key in s if key.startswith("pass^"))
            t = s["tokens"]
            lines.append(f"| {arm} | {s['runs']} | {s['tasks']} | {s['score']} | {s['pass@1']} | {s[k]} ({k}) | {s['usdPerTask']} | {s['usdPerSuccess']} | {t['input']} | {t['output']} | {t['cacheRead']} | {t['cacheWrite']} | {s['wallSeconds']} | {s['turns']} | {s['cachedRuns']} |")
        lines.append("")
        pm = g["processMetrics"]
        deltas = bool(pm["paired"])
        lines.append("**Process metrics:** the mean of a run" + (f", and the delta of the arm − {KEPT}" + (f" (a build of {COMBINED}: − {COMBINED}:kept)" if f"{COMBINED}:kept" in pm["arms"] else "") + ", paired by task, with its 95% bootstrap interval over the tasks (n paired tasks)" if deltas else "") + ". Gold listed and gold opened are the shares of the gold sources of the task that a tool result named and that a read returned. Failed tool calls are MCP error results (tool and argument errors). Empty results are MCP searches and lists with no hit. These facts have less noise than the score: use them to judge a bug fix (README, How to judge a change).")
        lines.append("")
        heads = [label for label, _ in PROCESS_METRICS.values() for label in ([label, "Δ (95% CI)"] if deltas else [label])]
        lines += ["| Arm | " + " | ".join(heads) + " |", "| --- " * (len(heads) + 1) + "|"]
        for arm, a in pm["arms"].items():
            cells = []
            for metric in PROCESS_METRICS:
                cells.append(str(a[metric]))
                if deltas:
                    d = pm["paired"].get(arm, {}).get(metric)
                    cells.append(f"{d['delta']} {d['ci95']} (n={d['tasks']})" if d else "—")
            lines.append(f"| {arm} | " + " | ".join(cells) + " |")
        lines.append("")
        incremental = g.get("incremental", {})
        for baseline, pairs in ((NEUTRAL, {arm: i["score"] for arm, i in incremental.items()}), (TOOLS, g.get("pairedTools", {})), (CHECKOUT, g.get("pairedCheckout", {})), (BASELINE, g["paired"])):
            for arm, p in pairs.items():
                lines += pair_lines(f"{arm} − {baseline}", p, incremental[arm]["costUsd"] if baseline == NEUTRAL else None)
        for name, pair in g.get("recordsPaired", {}).items():
            lines += pair_lines(name, pair["score"], pair["costUsd"])
        for arm, s in g["arms"].items():
            if "records" in s:
                x = s["records"]
                lines.append(
                    f"**{arm} records:** ctxpipe called first in {x['ctxpipeFirstRuns']} of {s['runs']} runs; a records call on a `workspace` path in {x['workspaceRuns']} runs; the turn limit stopped {x['turnLimitRuns']} runs. "
                    f"Calls of records by root: {x['roots']}. The turns, the time and the cost of each arm are in the table above."
                )
                lines.append("")
            if "sources" in s:
                src = s["sources"]
                lines.append(f"**{arm} process:** {src['mcpCalls']} MCP calls, {src['tasksWithZeroSourceCalls']} tasks with no source call, {s['ownServiceErrorRuns']} runs with an own-service error. Requests: " + ("; ".join(f"{service} {sum(routes.values())} {routes}" for service, routes in src["requests"].items()) or "none") + ".")
                lines.append("")
            if "choice" in s:
                c = s["choice"]
                ctxpipe = (
                    f"ctxpipe used in {c['ctxpipeRuns']} of {c['runs']} runs (adoption {c['ctxpipeAdoption']}, first in message {c['firstCtxpipeUse']} on average); a ctxpipe tool loaded and never called in {c['selectedNotUsed']} runs; "
                    f"only the vendor tools in {c['vendorOnlyRuns']} runs ({c['vendorOnlyPasses']} passed); "
                ) if "ctxpipeRuns" in c else ""
                lines.append(
                    f"**{arm} choice:** {ctxpipe}no source call in {c['noSourceRuns']} of {c['runs']} runs. "
                    f"First source loaded: {c['firstSelection']}. First source called: {c['firstUse']}. MCP servers: {c['servers']}. Each source: {c['providers']}."
                )
                lines.append("")
            if "mcp" in s:
                m = s["mcp"]
                lines.append(f"**{arm} process:** {m['calls']} MCP calls ({m['shareOfToolCalls']} of the tool calls), {m['tasksWithZeroMcpCalls']} tasks with no MCP call, {m['argErrors']} argument errors (rate {m['argErrorRate']}), {s['ownServiceErrorRuns']} runs with an own-service error. Server tools {m['serverTools']}, Jev calls {m['jevCalls']}.")
                lines.append("")
                lines.append(f"**{arm} served snapshot** (`branch@sha` of the hits and files): " + ", ".join(f"`{k}` {v}" for k, v in sorted(m["served"].items())))
                lines.append("")
        classes = {arm: s["failureClasses"] for arm, s in g["arms"].items() if s["failureClasses"]}
        if classes:
            lines.append("**Failure classes:** " + "; ".join(f"{arm}: {c}" for arm, c in classes.items()))
            lines.append("")
        for family, key in (("ctx", "generation"), (COMBINED, "combinedGeneration")):
            if key in g:
                lines += generation_lines(g[key], g["arms"], report["builds"], family, report["twin"], g["model"])
        if "sentinel" in g:
            x = g["sentinel"]
            lines.append(f"**B1+ sentinel:** {x['runs']} fresh runs, {x['compared']} with a cached record, mean drift {x['drift']} (limit {x['maxDrift']}). " + ("The cache drifted: run the baselines again with --no-cache." if x["drifted"] else "No drift above the limit."))
            lines.append("")
        if report["aggregateOnly"]:
            continue
        lines += ["| Task | Arm | Trial | Score | MCP calls | Arg errors | Gold opened | $ | Failure | Workspace SHA read |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
        for r in g["runs"]:
            lines.append(f"| {r['task']} | {r['arm']} | {r['trial']} | {r['score']} | {r['mcpCalls']} | {r['argErrors']} | {'—' if r['goldOpened'] is None else len(r['goldOpened'])} | {r['usd']} | {r['failure'] or ''} | {' '.join(sha[:8] for sha in r['workspaceShas'])} |")
        lines.append("")
    return "\n".join(lines)


def pair_lines(name, p, cost=None):
    """The lines of one paired delta of the report: the score, the cost when given, and the strata."""
    lines = [f"**{name}:** mean delta {p['delta']} over {p['tasks']} tasks, 95% CI {p['ci95']}. Smallest difference that this count of tasks finds (80% power): {p['smallestEffect']}."]
    if cost:
        lines.append(f"- $/run: mean delta {cost['delta']}, 95% CI {cost['ci95']}.")
    lines += [f"- {stratum}: " + ", ".join(f"{k} {v['delta']} (n={v['tasks']})" for k, v in strata.items()) for stratum, strata in p.get("strata", {}).items()]
    return [*lines, ""]


def write_report(folder, pass_at=1.0, l0_wins=()):
    report = analyze(folder, pass_at, l0_wins)
    (folder / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    text = markdown(report)
    (folder / "report.md").write_text(text + "\n")
    return text


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("folder", type=Path)
    parser.add_argument("--pass-at", type=float, default=1.0, help="the score at which a run passes")
    parser.add_argument("--l0-win", default="", help="the builds (c1,c2,...) whose change the L0 eval (evals/knowledge, holdout) kept: an input of the keep rule")
    args = parser.parse_args()
    print(write_report(args.folder, args.pass_at, [b for b in args.l0_win.split(",") if b]))
