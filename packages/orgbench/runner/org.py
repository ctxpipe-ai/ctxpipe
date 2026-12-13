"""Run OrgBench on the GitHub org of a user (CTX-2118). YOUR-ORG.md is the guide.

  orgbench org assess --org OWNER [--repos a,b] [--t DATE] [--since DATE]   no model call
                      [--atlassian https://NAME.atlassian.net --jira KEY,KEY --confluence SPACE,SPACE]
  orgbench org freeze --org OWNER --confirmed                               no model call
  orgbench org mine --org OWNER [--drafts 100]                              no model call
  orgbench org tasks --org OWNER --cap-usd USD
  orgbench org dry-run --org OWNER --cap-usd USD
  orgbench org run --org OWNER --cap-usd USD

Each stage reads the output of the stage before it, and can run again. All
data of the org stays in ~/.cache/ctxpipe-bench/orgs/NAME/, out of the
repository:

  org.json              the owner, the repositories, the Jira projects and Confluence spaces, T and the start of the window
  raw/, store/          the pulls, and the records as they were at T (flink_pull.py, atlassian_pull.py, flink_freeze.py)
  context/, refs.json   the same records in the ctxpipe shape, the git repository that the arm ctx reads
  plan.json, twin.json  the twin of the org, for run.py, taskset.ts and stack.sh
  candidates.json, steps/, tasks/   the mined trails, the steps of taskset.ts and the tasks
  runs/headroom, runs/main          the run folders; runs/main/report.html is the report

Keys: OPENROUTER_API_KEY, and for a direct Anthropic key also
ANTHROPIC_API_KEY, from the environment or from ~/.config/orgbench/keys.env
(mode 600). ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN, from the same places,
read an Atlassian site that is not public. No stage prints a key.
"""

import argparse
import datetime
import fcntl
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
from pathlib import Path

import store_check
from analyze import analyze, source_calls
from atlassian_pull import Site
from corpus import ORGS
from flink_freeze import Freeze, write
from flink_pull import gh_token, graphql, pull_github, pull_github_extra
from mine_org import mine
from record import read_json, run_cost, run_key
from report_html import write_html
from rovo_load import read_env
from run import STACK, check_compose, folder_spent

RUNNER = Path(__file__).resolve().parent
REPO = RUNNER.parents[2]
BACKEND = REPO / "apps" / "backend"
KEYS = Path.home() / ".config" / "orgbench" / "keys.env"
STACK_STATE = Path.home() / ".cache" / "ctxpipe-bench" / "stack"
MAIN_ARMS = "checkout,tools,ctx,oracle"
# A task stays when the gold records beat the checkout alone by this much (ADR-075).
HEADROOM = 0.2


def say(text=""):
    print(text, flush=True)


# The files of an org


def folder(args):
    return ORGS / re.sub(r"[^a-z0-9]+", "-", args.org.lower()).strip("-")


def load(root, name, stage):
    path = root / name
    if not path.is_file():
        raise SystemExit(f"no {path}: run `orgbench org {stage}` first")
    return read_json(path)


def load_org(args):
    """The choices of `assess`. A file of an earlier clone names no Atlassian site."""
    return {"atlassian": {"site": "", "jira": [], "confluence": []}} | load(folder(args), "org.json", "assess")


def run_usd(tasks):
    """The expected spend of the main batch. Each task has 7 new runs: two checkout runs and the run with the gold records come from the headroom check."""
    return round(tasks * 7 * 0.13, 2)


def estimate(drafts):
    """The expected spend of each paid stage, from the mean costs of the published runs (receipts/), with the judges."""
    # Half of the drafts became tasks, and 90% of those passed the headroom check (3 runs of each).
    tasks = round(drafts * 0.5)
    kept = round(tasks * 0.9)
    return {"tasks": kept, "tasksUsd": round(drafts * 0.10 + tasks * 3 * 0.10, 2), "runUsd": run_usd(kept)}


def ingest_left(twin, context):
    """The expected spend of the ingest that this host still needs for the records of a twin (`context`, its context tree).

    The embeddings cost by the size of the text, not by the count of the
    records: one bot can post a long table on each pull request. Two orgs cost
    $0.04 and $0.05 for each MB.
    """
    # An attempt that the cap stopped leaves what it ingested.
    paid = stack({}, "ingested", twin)
    if paid == "all":
        return 0.0
    size = sum(path.stat().st_size for path in context.rglob("*.md"))
    return max(0.0, round(size * 0.05 / 1e6 - float(paid), 2))


# Assess


def user_env():
    """The keys of the user, from the environment or from KEYS."""
    if KEYS.is_file() and KEYS.stat().st_mode & 0o077:
        raise SystemExit(f"{KEYS} must have mode 600: chmod 600 {KEYS}")
    return {**(read_env(KEYS) if KEYS.is_file() else {}), **os.environ}


def model_env():
    """The model keys for each stage: one route."""
    values = user_env()
    openrouter = values.get("OPENROUTER_API_KEY")
    if not openrouter:
        raise SystemExit(f"OPENROUTER_API_KEY, in the environment or in {KEYS}")
    env = {"OPENROUTER_API_KEY": openrouter, "MODEL_PROVIDER_ALLOWLIST": "azure,google-vertex"}
    if direct := values.get("ANTHROPIC_API_KEY"):
        return env | {"ANTHROPIC_API_KEY": direct}
    return env | {"ANTHROPIC_BASE_URL": "https://openrouter.ai/api", "ANTHROPIC_AUTH_TOKEN": openrouter}


def missing_tools():
    """What this host needs before the first paid stage, each with its fix."""
    missing = []
    if sys.platform not in ("darwin", "linux"):
        missing.append("macOS or Linux (on Windows, use WSL 2)")
    for tool, fix in {
        "docker": "https://docs.docker.com/get-docker/", "git": "https://git-scm.com", "gh": "https://cli.github.com, then `gh auth login`",
        "pnpm": "`corepack enable`", "bun": "https://bun.sh", "cargo": "https://rustup.rs", "curl": "your package manager", "openssl": "your package manager",
    }.items():
        if not shutil.which(tool):
            missing.append(f"{tool}: {fix}")
    if shutil.which("docker"):
        info = subprocess.run(["docker", "info", "--format", "{{.MemTotal}}"], capture_output=True, text=True, check=False)
        if info.returncode != 0:
            missing.append("a running Docker")
        elif int(info.stdout) < 11 * 2**30:
            missing.append(f"12 GB of memory for Docker (it has {int(info.stdout) / 2**30:.0f} GB): the code index needs 8 GB")
        if subprocess.run(["docker", "buildx", "version"], capture_output=True, check=False).returncode != 0:
            missing.append("Docker Buildx: https://docs.docker.com/build/install-buildx/")
        try:
            check_compose()
        except SystemExit as problem:
            missing.append(str(problem))
    if not (BACKEND / "node_modules").is_dir():
        missing.append(f"the packages of the repository: `pnpm install` in {REPO}")
    try:
        model_env()
    except SystemExit as problem:
        missing.append(str(problem))
    return missing


REPOSITORIES = """
query($owner: String!) { repositoryOwner(login: $owner) { login repositories(first: 100, orderBy: {field: PUSHED_AT, direction: DESC}, ownerAffiliations: OWNER, isFork: false) {
  nodes { name isPrivate isArchived isEmpty issues { totalCount } pullRequests { totalCount } } } } }
"""


def atlassian_of(args):
    """The Jira projects and the Confluence spaces of the command: two empty lists for an org with GitHub only."""
    jira, spaces = (value.split(",") if value else [] for value in (args.jira, args.confluence))
    if bool(args.atlassian) != bool(jira or spaces):
        raise SystemExit("--atlassian https://NAME.atlassian.net needs --jira or --confluence, with the keys of the projects and the spaces")
    # A key goes into a path, a query and a pattern. A personal space (~…) is no shared record.
    if wrong := [key for key in jira if not re.fullmatch(r"[A-Z][A-Z0-9]{0,9}", key)] + [key for key in spaces if not re.fullmatch(r"[A-Za-z0-9]+", key)]:
        raise SystemExit(f"not a key of a Jira project or of a shared Confluence space: {', '.join(wrong)}")
    return {"site": (args.atlassian or "").rstrip("/"), "jira": jira, "confluence": spaces}


def assess(args):
    atlassian = atlassian_of(args)
    token = gh_token()
    owner = graphql(token, REPOSITORIES, {"owner": args.org})["repositoryOwner"]
    if not owner:
        raise SystemExit(f"GitHub has no org {args.org}, or your `gh` login cannot see it")
    known = {r["name"]: r for r in owner["repositories"]["nodes"] if not r["isArchived"] and not r["isEmpty"]}
    if args.repos:
        names = args.repos.split(",")
        if absent := [name for name in names if name not in known]:
            raise SystemExit(f"{args.org} has no active repository {', '.join(absent)} in the 100 that changed last")
    else:
        names = sorted(known, key=lambda name: -(known[name]["issues"]["totalCount"] + known[name]["pullRequests"]["totalCount"]))[:5]
    t = datetime.date.fromisoformat(args.t) if args.t else datetime.datetime.now(datetime.timezone.utc).date() - datetime.timedelta(weeks=12)
    since = datetime.date.fromisoformat(args.since) if args.since else t - datetime.timedelta(days=548)
    # The records of each repository before and after T.
    spans = {"before": f"{since}..{t - datetime.timedelta(days=1)}", "after": f">={t}"}
    query = "{" + " ".join(f'{span}{i}: search(type: ISSUE, query: "repo:{owner["login"]}/{name} created:{dates}") {{ issueCount }}' for i, name in enumerate(names) for span, dates in spans.items()) + "}"
    counts = graphql(token, query, {})
    say(f"Org {owner['login']}, T = {t}, records from {since}\n")
    say("| Repository | Records before T | Records after T |\n| --- | --- | --- |")
    for i, name in enumerate(names):
        say(f"| {name}{' (private)' if known[name]['isPrivate'] else ''} | {counts[f'before{i}']['issueCount']} | {counts[f'after{i}']['issueCount']} |")
    records = sum(counts[f"before{i}"]["issueCount"] for i in range(len(names)))
    if atlassian["site"]:
        site = Site(atlassian["site"], user_env())
        for key in atlassian["jira"]:
            before, after = site.issues(f'project = "{key}" AND created < "{t}" AND updated >= "{since}"'), site.issues(f'project = "{key}" AND created >= "{t}"')
            say(f"| Jira {key} | {before} | {after} |")
            records += before
        for key in atlassian["confluence"]:
            pages = site.pages(f'space = "{key}" AND type = page AND created < "{t}"')
            say(f"| Confluence {key} | {pages} | (no questions) |")
            records += pages
    say("\nThe expected cost, from the means of the published runs:\n")
    say("| Drafts | Tasks | Make the tasks | Ingest | Run | Total |\n| --- | --- | --- | --- | --- | --- |")
    for drafts in (20, 50, 100):
        e, ingest = estimate(drafts), records * 0.0002
        say(f"| {drafts} | {e['tasks']} | ${e['tasksUsd']:.2f} | ${ingest:.2f} | ${e['runUsd']:.2f} | ${e['tasksUsd'] + ingest + e['runUsd']:.2f} |")
    say("\nThe cost of the ingest depends on the size of the records. Long comments of bots can make it many times higher. `mine` gives it from the real size, before a paid stage.")
    root = folder(args)
    config = {"owner": owner["login"], "repos": names, "private": any(known[name]["isPrivate"] for name in names), "t": f"{t}T00:00:00Z", "since": str(since), "records": records, "atlassian": atlassian}
    if (root / "raw").exists():
        before = load(root, "org.json", "assess")
        if not set(before["repos"]) <= set(names):
            raise SystemExit(f"\n{root} holds the pull of a repository that you left out. Remove that folder to start again.")
        if config["t"] != before["t"]:
            # The pages hold the state of today. Only the timelines (the changes after T) and the page versions at T need a new pull.
            for changes in (*(root / "raw").glob("github/*/*/timeline"), *(root / "raw").glob("confluence/versions")):
                shutil.rmtree(changes)
    write(root / "org.json", config)
    if missing := missing_tools():
        say("\nThis host still needs:\n" + "\n".join(f"- {item}" for item in missing))
        return 1
    say(f"\nThis host has each tool and key. Next: ask the user if {owner['login']} is the org to measure, with {scope(config)}. After a yes: orgbench org freeze --org {owner['login']} --confirmed")
    return 0


# Freeze


def pins(org):
    """The last commit of the default branch of each repository at T, as repos.json of the store."""
    out = []
    for name in org["repos"]:
        full = f"{org['owner']}/{name}"
        api = lambda path: json.loads(subprocess.run(["gh", "api", path], capture_output=True, text=True, check=True).stdout)
        branch = api(f"repos/{full}")["default_branch"]
        commits = api(f"repos/{full}/commits?sha={branch}&until={org['t']}&per_page=1")
        if not commits:
            raise SystemExit(f"{full} has no commit before {org['t']}: leave it out (--repos), or take a later T")
        out.append({"fullName": full, "url": f"https://github.com/{full}", "commit": commits[0]["sha"], "defaultBranch": branch})
    return out


def commit_context(context, bare, t):
    """Commit the context tree, dated at T, and put it in the git folder of the bench stack. A file with no time of its own takes the time of its commit."""
    # Each value is fixed, also the names that the environment of a user can hold: the same records give the same commit.
    who = {f"GIT_{role}_{field}": value for role in ("AUTHOR", "COMMITTER") for field, value in (("NAME", "OrgBench"), ("EMAIL", "orgbench@localhost"), ("DATE", t))}
    env = {**os.environ, **who, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}

    def git(*command):
        # With its automatic maintenance, git moves the objects in the background while the clone copies them.
        return subprocess.run(["git", "-C", str(context), "-c", "maintenance.auto=false", "-c", "core.excludesFile=/dev/null", "-c", "core.attributesFile=/dev/null", *command], env=env, check=True, capture_output=True, text=True).stdout.strip()

    shutil.rmtree(context / ".git", ignore_errors=True)
    git("init", "-q", "-b", "main")
    git("add", "-A")
    git("commit", "-q", "-m", f"The records at {t}")
    shutil.rmtree(bare, ignore_errors=True)
    bare.parent.mkdir(parents=True, exist_ok=True)
    # For each read, ctxpipe fetches the trees and then only the blob of the file, and a read must end in 8 s. So the server
    # needs one pack and the filter, as GitHub has them. Without them it sends all records, each from a file of its own.
    git("clone", "-q", "--bare", "--no-local", "-c", "uploadpack.allowFilter=true", ".", str(bare))
    return git("rev-parse", "HEAD")


def free_port(root):
    """The port of the codesearch of the org: the one that it has, else the first free port that no other org has."""
    if (root / "twin.json").is_file():
        return read_json(root / "twin.json")["codesearchPort"]
    taken = {read_json(path)["codesearchPort"] for path in ORGS.glob("*/twin.json")}
    for port in range(7710, 7800):
        with socket.socket() as probe:
            if port not in taken and probe.connect_ex(("127.0.0.1", port)) != 0:
                return port
    raise SystemExit("no free port from 7710 to 7799 for the code index")


def atlassian_names(atlassian):
    """The Jira projects and the Confluence spaces in words, for the user and the agents."""
    return [
        f"{name} ({kind}{'s' if len(atlassian[field]) > 1 else ''} {', '.join(atlassian[field])})"
        for field, name, kind in (("jira", "Jira", "project"), ("confluence", "Confluence", "space")) if atlassian[field]
    ]


def scope(org):
    """What the stages read of an org, in words for the user: the records go to the model providers."""
    trackers, site = atlassian_names(org["atlassian"]), org["atlassian"]["site"]
    return f"the repositories {', '.join(org['repos'])}" + (f", and {' and '.join(trackers)} of {site}" if trackers else "")


def atlassian_forms(atlassian):
    """The vendor URL of each form of a Jira issue and a Confluence page in an answer (`urls`), and its citation key (`citations`), as the twin flink-v1 of arms.json has them."""
    site, urls, citations = atlassian["site"], [], []
    if atlassian["jira"]:
        key = f"(?:{'|'.join(atlassian['jira'])})"
        path = rf"linear/teams/({key})/issues/[a-z0-9]+-(\d+)--\d+\.md"
        urls += [
            [rf"(?:[\w./-]*/)?{path}", f"{site}/browse/$1-$2"],
            [rf"https?://linear\.app/[\w-]+/issue/({key}-\d+)(?:/[\w-]*)?", f"{site}/browse/$1"],
            [r"https?://(?:atlassian-snapshot|localhost)/jira\b", site],
        ]
        citations += [[rf"\b({key}-\d+)\b", "jira:$1"], [path, "jira:$1-$2"]]
    if atlassian["confluence"]:
        space = f"(?:{'|'.join(atlassian['confluence'])})"
        path = rf"confluence/{space}/(?:[\w.-]+/)*[\w.-]*--(\d+)(?:/index)?\.md"
        urls += [
            [rf"(?:[\w./-]*/)?{path}", f"{site}/wiki/pages/viewpage.action?pageId=$1"],
            [r"https?://(?:atlassian-snapshot|localhost)/confluence\b", f"{site}/wiki"],
        ]
        citations += [
            [rf"(?:pageId=|/spaces/{space}/pages/)(\d+)", "wiki:$1"],
            [path, "wiki:$1"],
        ]
    return urls, citations


def freeze(args):
    root, org = folder(args), load_org(args)
    owner, repos, t, since, atlassian = org["owner"], org["repos"], org["t"], org["since"], org["atlassian"]
    say(f"Org {owner}, {scope(org)}. T = {t}, records from {since}")
    if not args.confirmed:
        say("Nothing is pulled yet. Ask the user if this is what to measure. After a yes, add --confirmed.")
        return 1
    pull_github(root / "raw", owner, repos, since)
    pull_github_extra(root / "raw", t, owner, since)
    projects, spaces, sites = atlassian["jira"], atlassian["confluence"], {"github": "https://github.com"}
    if atlassian["site"]:
        # A project of another site can have the same key: one folder holds the pull of one site.
        pulled = root / "raw" / "atlassian.txt"
        if pulled.is_file() and pulled.read_text() != atlassian["site"]:
            raise SystemExit(f"{root} holds the pull of {pulled.read_text()}. Remove that folder to start again.")
        pulled.write_text(atlassian["site"])
        site = Site(atlassian["site"], user_env())
        for project in projects:
            site.jira(root / "raw", project, since)
        for space in spaces:
            site.confluence(root / "raw", space, t)
        sites |= {"jira": atlassian["site"], "confluence": f"{atlassian['site']}/wiki"}
    shutil.rmtree(root / "store", ignore_errors=True)
    frozen = Freeze(root, t, jira_since=since, owner=owner, since=since, sites=sites, projects=projects, spaces=spaces)
    # Jira last: its remote links and its scope need the items of the others.
    counts = {"github": frozen.github()} | ({"confluence": frozen.confluence()} if spaces else {}) | ({"jira": frozen.jira()} if projects else {})
    repositories = pins(org)
    about = f"the software of the GitHub organization {owner}"
    write(root / "store" / "repos.json", repositories)
    write(root / "store" / "manifest.json", {"org": root.name, "about": about, "snapshotT": t, "sites": sites, "jira": {"projects": projects}, "confluence": {"spaces": spaces}, "counts": counts})
    write(root / "store" / "freeze.json", {"counts": counts, "drops": dict(sorted(frozen.drops.items()))})
    if problems := store_check.Check(root / "store").run().problems:
        raise SystemExit("the store has records that break its rules:\n" + "\n".join(problems[:20]))
    context = root / "context"
    subprocess.run(["bun", "--no-env-file", "evals/bench/store-to-context.ts", "--store", str(root / "store"), "--out", str(context), "--refs", str(root / "refs.json")], cwd=BACKEND, check=True)
    ctx_org = f"orgbench-{root.name}"
    sha = commit_context(context, STACK_STATE / "git" / f"{ctx_org}-context.git", t)
    write(root / "plan.json", {"version": f"orgbench-{root.name}", "cutoff": t, "corpora": [{"id": root.name, "repositories": [{"source": r["fullName"], "sha": r["commit"]} for r in repositories]}]})
    (urls, citations), trackers = atlassian_forms(atlassian), atlassian_names(atlassian)
    mirrors = [("Jira issues (in the Linear shape)", projects), ("wiki pages", spaces)]
    others = "".join(f", the {name}" for name, keys in mirrors if keys)
    # The code index is built from this checkout: a new version of codesearch is a new image.
    codesearch = subprocess.run(["git", "-C", str(REPO), "rev-parse", "--short=12", "HEAD:apps/codesearch"], check=True, capture_output=True, text=True).stdout.strip()
    write(root / "twin.json", {
        "about": about,
        "plan": str(root / "plan.json"),
        "context": {"repo": f"local/{ctx_org}-context", "sha": sha, "paths": ["github", *(["linear"] if projects else []), *(["confluence"] if spaces else [])]},
        "store": str(root / "store"),
        "ctxOrg": ctx_org,
        "ctxWorkspace": root.name,
        "workspaceSha": sha,
        "codesearchPort": free_port(root),
        "codesearchImage": f"ctxpipe-bench-codesearch:{codesearch}",
        "where": {
            "tools": f"{{checkout}} The issues and pull requests of the organization are on GitHub (owner {owner}): use the GitHub MCP tools." + (f" The organization also has {' and '.join(trackers)}: use the Atlassian MCP tools." if trackers else ""),
            "ctx": f"{{checkout}} The issues, the pull requests{others} and the other repositories of the organization are available through the ctxpipe MCP tools (org {{ctxOrg}}, Workspace {{ctxWorkspace}}).",
        },
        "taskset": {
            "org": owner,
            "product": root.name,
            "sources": ", ".join(["repositories, GitHub issues and pull requests", *(["Jira issues"] if projects else []), *(["wiki pages"] if spaces else [])]),
            "records": ", ".join(["issue, pull request", *(["Jira issue"] if projects else []), *(["wiki page"] if spaces else [])]),
            "urls": urls,
            "leak": r"#\d{2,}|https?://|github\.com|atlassian\.net" + (rf"|\b(?:{'|'.join(projects)})-\d+" if projects else ""),
            # The GitHub forms of a citation come from the owner.
            "citations": citations,
            "tools": read_json(RUNNER / "arms.json")["twins"]["flink-v1"]["taskset"]["tools"] if trackers else [],
            "publicLogins": True,
            "oneSplit": True,
        },
    })
    # The candidates of an earlier freeze can hold records that this one left out.
    (root / "candidates.json").unlink(missing_ok=True)
    say(f"\n{', '.join(f'{count} {name}' for name, count in counts.items())} records at {t}; {sum(frozen.drops.values())} parts from after T left out (store/freeze.json). Next: orgbench org mine")


# Tasks


def move_away(root, names):
    """Move what exists of `names` to a new folder in earlier/, and return that folder. Runs and tasks cost money, so nothing removes them."""
    old = [root / name for name in names if (root / name).exists()]
    if not old:
        return None
    target = root / "earlier" / datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    target.mkdir(parents=True)
    for path in old:
        path.rename(target / path.name)
    return target


def start_set(root, key):
    """The tasks and the runs belong to one set of candidates: a new set moves the old ones away."""
    file = root / "set.txt"
    if file.is_file() and file.read_text() == key:
        return
    if target := move_away(root, ("steps", "tasks", "tasks.part", "dropped", "runs")):
        say(f"The tasks and the runs of the earlier set are now in {target}.")
    file.write_text(key)


def mine_stage(args):
    root, org = folder(args), load_org(args)
    twin = load(root, "twin.json", "freeze")
    frozen, manifest = [r["fullName"] for r in read_json(root / "store" / "repos.json")], read_json(root / "store" / "manifest.json")
    atlassian = org["atlassian"]
    kept = [manifest.get("jira", {}).get("projects", []), manifest.get("confluence", {}).get("spaces", [])]
    if manifest["snapshotT"] != org["t"] or frozen != [f"{org['owner']}/{name}" for name in org["repos"]] or kept != [atlassian["jira"], atlassian["confluence"]]:
        raise SystemExit("`assess` changed T, the repositories, the projects or the spaces after the last freeze: run `orgbench org freeze` first")
    mined, counts = mine(root, root.name, org)
    write(root / "candidates.json", mined)
    twin["taskset"]["drafts"] = {"T5": args.drafts}
    write(root / "twin.json", twin)
    start_set(root, hashlib.sha256(f"{args.drafts} {twin['workspaceSha']}".encode() + (root / "candidates.json").read_bytes()).hexdigest())
    drafts = min(args.drafts, counts["candidates"])
    e = estimate(drafts)
    say(f"{counts['events']} issues and pull requests of people after T{' (GitHub and Jira)' if atlassian['jira'] else ''}; {counts['withLink']} link a record from before T; {counts['candidates']} have a decision trail.")
    if counts["older"]:
        say(f"{counts['older']} link only records that the store does not hold: from before {org['since']}, or open at T. An earlier start (assess --since) can give more trails.")
    say(f"{drafts} drafts give about {e['tasks']} tasks. Expected: ${e['tasksUsd']:.2f} to make the tasks, ${ingest_left(root.name, root / 'context'):.2f} to ingest, ${e['runUsd']:.2f} to run.")
    if not counts["candidates"]:
        say("No decision trail: take more repositories, an earlier T (--t) or an earlier start (--since).")
        return 1
    say("Next, with the yes of the user for the cost: orgbench org tasks")
    return 0


def spent(run_folder):
    """The spend of a run folder."""
    path = run_folder / "runs.jsonl"
    runs = [json.loads(line) for line in path.read_text().splitlines()] if path.is_file() else []
    return folder_spent(run_folder, read_json(RUNNER / "arms.json"), runs)


def bench(root, name, arms, trials, cap_usd, *more, env=None):
    """One run.py of the org in the folder runs/NAME, with `cap_usd` more to spend."""
    out = root / "runs" / name
    # The caps of the parts of a run are $1.80 and more, and a run costs about $0.15: with them, a small cap stops with most of its money left.
    command = [sys.executable, str(RUNNER / "run.py"), "--twin", root.name, "--out", str(out), "--models", "sonnet", "--arms", arms, "--trials", str(trials), "--concurrency", "4", "--run-total-usd", "1", "--cap-usd", f"{spent(out) + cap_usd:.2f}", *more]
    host = {k: v for k, v in os.environ.items() if not k.startswith(("ANTHROPIC_", "OPENROUTER_", "MODEL_PROVIDER_", "CTXPIPE_"))}
    code = subprocess.run(command, env={**host, **model_env(), **(env or {})}, check=False).returncode
    # OpenRouter is late with its records: the last line of run.py says what to do.
    if code == 75:
        raise SystemExit(code)
    # Exit code 1 also names an infrastructure error whose retry was good: `gate` reads the records.
    if code not in (0, 1):
        raise SystemExit("the spend cap stopped the runs: run the stage again with a new cap. It continues." if code == 3 else f"run.py stopped (exit code {code}): read its last lines, fix the cause, and run the stage again. It continues.")


def latest_runs(run_folder):
    path = run_folder / "runs.jsonl"
    return {run_key(run): run for run in map(json.loads, path.read_text().splitlines())} if path.is_file() else {}


def is_counted(run):
    """A report counts the run (analyze.py)."""
    return run["valid"] and run["errorClass"] != "infra"


def complete(runs, arms, trials, tasks):
    """True when each arm has a valid run of each task and trial."""
    config = read_json(RUNNER / "arms.json")["arms"]
    valid = {(run["arm"], run["task"], run["trial"]) for run in runs.values() if is_counted(run)}
    return all((arm, task, trial) in valid for arm in arms.split(",") for task in tasks for trial in range(1, config[arm].get("trials", trials) + 1))


def gate(root, name, arms, trials, tasks):
    """Stop when a run of the stage has no valid result."""
    runs = latest_runs(root / "runs" / name)
    if complete(runs, arms, trials, tasks):
        return
    bad = [f"{run['runId']}: {run['error'] or '; '.join(run['invalidReasons'])}" for run in runs.values() if run["task"] in tasks and not is_counted(run)]
    raise SystemExit("some runs are missing or have no valid result. Fix the cause, and run the stage again: it repeats only these runs.\n" + "\n".join(bad[:10]))


def task_ids(root):
    # A new freeze removes the candidates: the tasks of the earlier store do not fit the new one.
    load(root, "candidates.json", "mine")
    ids = sorted(path.parent.name for path in (root / "tasks").glob("*/task.toml"))
    if not ids:
        raise SystemExit("no tasks: run `orgbench org tasks` first")
    return ids


def tasks_stage(args):
    root = folder(args)
    load(root, "candidates.json", "mine")
    steps, start, before = root / "steps", args.cap_usd, spent(root / "runs" / "headroom")
    steps.mkdir(exist_ok=True)
    keys = model_env()
    env = {k: os.environ[k] for k in ("PATH", "HOME") if k in os.environ} | {
        "MODEL_PROVIDER": "openrouter", "MODEL_PROVIDER_API_KEY": keys["OPENROUTER_API_KEY"], "MODEL_PROVIDER_ALLOWLIST": keys["MODEL_PROVIDER_ALLOWLIST"],
        "ORGBENCH_SCRUBBER": str(Path(sys.executable).parent / "kingfisher"), **({"ANTHROPIC_API_KEY": keys["ANTHROPIC_API_KEY"]} if "ANTHROPIC_API_KEY" in keys else {}),
    }
    context = ("--context", str(root / "context"))
    left = start
    for step, inputs in {
        "draft": ("--candidates", str(root / "candidates.json"), *context),
        "label": ("--draft", str(steps / "draft.json"), *context),
        "probe": ("--labeled", str(steps / "label.json")),
        "build": ("--probed", str(steps / "probe.json"), *context, "--sealed", str(steps / "build")),
    }.items():
        # A step that stopped leaves only its part.
        out, part = (root / "tasks", root / "tasks.part") if step == "build" else (steps / f"{step}.json", steps / f"{step}.part.json")
        if out.exists():
            continue
        say(f"{step} …")
        # A draft that stopped continues, and its cap and its spend are over all its attempts (taskset.ts).
        earlier = read_json(part)["spentUsd"]["draft"] if step == "draft" and part.is_file() else 0
        if step == "build":
            shutil.rmtree(part, ignore_errors=True)
            part.mkdir()
        code = subprocess.run(["bun", "--no-env-file", "evals/knowledge/cli.ts", "orgbench", step, "--twin", root.name, *inputs, "--out", str(part), "--cap-usd", f"{earlier + left:.2f}"], cwd=BACKEND, env=env, check=False).returncode
        if code != 0:
            raise SystemExit("the spend cap stopped the step: run the stage again with a new cap" if code == 3 else f"the step {step} failed (exit code {code})")
        done = read_json(part / "dataset.json" if step == "build" else part)
        left -= done["spentUsd"][step] - earlier
        part.rename(out)
        say(f"{step}: {len(done['tasks'])} tasks stay, ${done['spentUsd'][step]:.2f}")
    # The headroom check: the gold records must beat the checkout alone.
    ids = task_ids(root)
    bench(root, "headroom", "checkout,oracle", 2, left)
    gate(root, "headroom", "checkout,oracle", 2, ids)
    delta = analyze(root / "runs" / "headroom", 1.0)["groups"][0]["pairedCheckout"]["oracle"]["perTask"]
    for task, value in delta.items():
        if value < HEADROOM and (root / "tasks" / task).is_dir():
            (root / "dropped").mkdir(exist_ok=True)
            (root / "tasks" / task).rename(root / "dropped" / task)
    kept = sum(value >= HEADROOM for value in delta.values())
    say(f"\n{kept} of {len(delta)} tasks stay: the gold records beat the code alone by {HEADROOM} or more. Spent ${start - left + spent(root / 'runs' / 'headroom') - before:.2f}.")
    if not kept:
        return 1
    say(f"Expected for the rest: ${ingest_left(root.name, root / 'context') + run_usd(kept):.2f}. Next: orgbench org dry-run")
    return 0


# Run


def stack(env, *command):
    """Run stack.sh, and return its last output line."""
    host = {k: os.environ[k] for k in ("PATH", "HOME", "USER", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG") if k in os.environ}
    done = subprocess.run([str(STACK), *command], env=host | env, stdout=subprocess.PIPE, text=True, check=False)
    if done.returncode != 0:
        raise SystemExit(f"stack.sh {' '.join(command)} failed (exit code {done.returncode})")
    return (done.stdout.strip().splitlines() or [""])[-1]


def build_codesearch(image, commit="HEAD"):
    """Build the code index image from the files of a commit, in a builder of its own, when this host does not have it.

    The builder of the Docker daemon can finish an image and never end the
    build (CTX-1467). Then each later build on the same base images waits too.
    docker-build-image.sh of codesearch keeps its builder for the next build.
    A user needs one build, so this one leaves no builder and no cache.
    """
    if subprocess.run(["docker", "image", "inspect", image], capture_output=True, check=False).returncode == 0:
        return
    if subprocess.run(["git", "-C", str(REPO), "cat-file", "-e", f"{commit}^{{commit}}"], capture_output=True, check=False).returncode != 0:
        raise SystemExit(f"this clone has no commit {commit}, which the code index image needs. In a shallow clone, run `git fetch --unshallow`.")
    say("Build the code index image (some minutes) …")
    builder = "orgbench"
    # The builder exists already when an earlier build was killed.
    subprocess.run(["docker", "buildx", "create", "--name", builder, "--driver", "docker-container"], capture_output=True, check=False)
    try:
        files = subprocess.Popen(["git", "-C", str(REPO), "archive", commit], stdout=subprocess.PIPE)
        if subprocess.run(["docker", "buildx", "build", "--builder", builder, "--load", "-f", "apps/codesearch/Dockerfile", "-t", image, "-"], stdin=files.stdout, check=False).returncode != 0:
            raise SystemExit("the build of the code index image failed: read its last lines, and run the stage again")
    finally:
        subprocess.run(["docker", "buildx", "rm", builder], capture_output=True, check=False)


def stack_lock():
    """The lock of the bench stack: the orgs share the stores and the port of the backend. The system frees it when this process ends."""
    STACK_STATE.mkdir(parents=True, exist_ok=True)
    lock = (STACK_STATE / "org.lock").open("w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise SystemExit("another `dry-run`, `run` or `ingest` is in progress on this host, and one org runs at a time: wait until it ends") from None
    return lock


def main_batch(root, trials, cap_usd, *more):
    """The arms of the main batch on the bench stack, with the backend of this checkout. The cap is over the ingest and the runs. Returns the spend of the ingest."""
    lock = stack_lock()  # noqa: F841 (held until this call ends)
    # A margin for the ingest, and then a run starts only when $1 of the cap is free.
    if (left := ingest_left(root.name, root / "context")) and cap_usd < (needed := left * 1.2 + 1.5):
        raise SystemExit(f"the cap is too small, and this call spent nothing: the ingest of the records needs about ${left:.2f} before the runs start. Ask the user for a cap of ${needed:.2f}.")
    env = {"MODEL_PROVIDER_API_KEY": model_env()["OPENROUTER_API_KEY"]}
    twin = load(root, "twin.json", "freeze")
    build_codesearch(twin["codesearchImage"])
    token = {"ORGBENCH_GITHUB_TOKEN": gh_token()} if load(root, "org.json", "assess")["private"] else {}
    before = float(stack(env, "spent", root.name))
    ingest = lambda: float(stack(env, "spent", root.name)) - before
    cap = lambda: f"--cap-usd={cap_usd - ingest():.2f}"
    say("Ingest the records and index the code, when the stack does not hold them …")
    stack(env | token, "up", root.name, cap())
    # A newer clone can make another projection of the records, with embeddings of its own.
    backend = json.loads(stack(env, "backend", "start", str(REPO), "--name", "org", "--port", "3690", "--twin", root.name, cap()))
    try:
        bench(root, "main", MAIN_ARMS, trials, cap_usd - ingest(), "--mcp-url", backend["mcpUrl"], "--telemetry-env", backend["telemetryEnv"], *more, env={"CTXPIPE_API_KEY": stack(env, "key", root.name)})
        return ingest()
    finally:
        stack(env, "backend", "stop", "--name", "org")


def dry_run(args):
    root = folder(args)
    ids = task_ids(root)
    runs, passed = latest_runs(root / "runs" / "main"), root / "runs" / "main" / "dry-run.json"
    if passed.is_file():
        say("The dry run passed already. Next, with the yes of the user for the cost: orgbench org run")
        return 0
    # A dry run that stopped continues with its task. An agent that did not call its tools gives the same run again, so then the next task takes its place.
    task = next((task for task in ids if not complete(runs, MAIN_ARMS, 1, [task])), None)
    if not task:
        raise SystemExit("no task is left for a dry run: in each one, an agent did not call its tools. Read runs/main/report.md.")
    before = spent(root / "runs" / "main")
    ingest = main_batch(root, 1, args.cap_usd, "--tasks", task)
    gate(root, "main", MAIN_ARMS, 1, [task])
    runs = {run["arm"]: run for run in latest_runs(root / "runs" / "main").values() if run["task"] == task and run["trial"] == 1}
    check_dry_run(root, runs, task)
    # The full run has three runs of tools and of ctx for each task, and one new run of checkout (the other runs come from the
    # headroom check). One run of tools and of ctx is done.
    usd = {arm: run_cost(run) for arm, run in runs.items()}
    rest = (3 * (usd["tools"] + usd["ctx"]) + usd["checkout"]) * len(ids) - usd["tools"] - usd["ctx"]
    cost = spent(root / "runs" / "main") - before
    say(f"\nEach arm ran and called its tools. The ingest cost ${ingest:.2f}, and this task ${cost:.2f}.")
    say(f"The full run has {len(ids)} tasks with 3 trials, about ${rest:.2f} more at the cost of this task. Next, with the yes of the user for the cost: orgbench org run")
    write(passed, {"task": task})
    return 0


def check_dry_run(root, runs, task):
    """Stop when an arm of the dry run does not work: `runs` has its record by arm."""
    if broken := {arm: run["ownServiceErrors"] for arm, run in runs.items() if run["ownServiceErrors"]}:
        # A server that did not work yet gives no result of the arm: the run must not count after the fix.
        target = move_away(root, ("runs/main",))
        raise SystemExit(f"the server of an arm failed (failed calls: {json.dumps(broken)}). Read {STACK_STATE}/backend-org.log and {target}, fix the cause, and run the dry run again: it starts from new.")
    if idle := [arm for arm in ("ctx", "tools") if source_calls(runs[arm]) == 0]:
        raise SystemExit(f"the agent of {' and '.join(idle)} did not call its tools on {task}. Read its transcript in runs/main. The next dry run takes another task.")


def run_stage(args):
    root = folder(args)
    ids = task_ids(root)
    if not (root / "runs" / "main" / "dry-run.json").is_file():
        raise SystemExit("no dry run passed: run `orgbench org dry-run` first")
    main_batch(root, 3, args.cap_usd)
    gate(root, "main", MAIN_ARMS, 3, ids)
    say(f"\nThe report: {write_html(root / 'runs' / 'main')}")
    return 0


def main():
    parser = argparse.ArgumentParser(prog="orgbench org", description="Run OrgBench on your GitHub org. Read packages/orgbench/YOUR-ORG.md first.")
    stages = parser.add_subparsers(dest="stage", required=True)
    for name, (stage, text) in {
        "assess": (assess, "check this host, choose the repositories and show the cost"),
        "freeze": (freeze, "pull the issues and pull requests, and keep them as they were at T"),
        "mine": (mine_stage, "find the questions in the records from after T"),
        "tasks": (tasks_stage, "make the tasks (paid)"),
        "dry-run": (dry_run, "ingest the records and run one task (paid)"),
        "run": (run_stage, "run each task and write the report (paid)"),
    }.items():
        command = stages.add_parser(name, help=text, description=text)
        command.add_argument("--org", required=True, help="the GitHub org (or user)")
        command.set_defaults(stage=stage)
        if stage is assess:
            command.add_argument("--repos", help="comma-separated repositories (default: the five with the most issues and pull requests)")
            command.add_argument("--atlassian", metavar="URL", help="the Atlassian Cloud site of the org, https://NAME.atlassian.net")
            command.add_argument("--jira", metavar="KEYS", help="comma-separated keys of Jira projects on that site")
            command.add_argument("--confluence", metavar="KEYS", help="comma-separated keys of Confluence spaces on that site")
            command.add_argument("--t", metavar="DATE", help="the date T (default: 12 weeks ago)")
            command.add_argument("--since", metavar="DATE", help="the first creation date of the records (default: 18 months before T)")
        if stage is freeze:
            command.add_argument("--confirmed", action="store_true", help="the user named this org and agreed to its repositories")
        if stage is mine_stage:
            command.add_argument("--drafts", type=int, default=100, help="how many trails the drafter reads (default: 100)")
        if stage in (tasks_stage, dry_run, run_stage):
            command.add_argument("--cap-usd", type=float, required=True, help="the most that this call can spend")
    args = parser.parse_args()
    return args.stage(args)


if __name__ == "__main__":
    sys.exit(main())
