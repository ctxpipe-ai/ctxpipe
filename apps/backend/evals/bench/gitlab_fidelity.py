"""The search fidelity of the GitLab store twin against gitlab.com (CTX-1912).

The search of a mock decides how strong the baseline of the arm `tools`
looks. The GitLab store is a translation, so its real counterpart is the
search of gitlab.com, not of a Jira or a GitHub server. For each query this
script sends the same words to:

- gitlab.com: the issues and the merge requests of one scoped project
  (`GET /projects/:id/issues?search=` and `/merge_requests?search=`, the AND
  of the words over the title and the description, newest first), created in
  the pull window before T. These are the endpoints that the list tools of the
  GitLab MCP server call. The search API (`/search`) needs a token.
- the store twin (`store_twin.py`): Jira search with
  `(summary ~ "w" OR description ~ "w")` in the Jira project of the GitLab
  project, and GitHub issue search with `is:pr … in:title,body` in the
  translated repository, the same window, newest first.

It reports for each query the overlap of the top 10, the ratio of the totals,
and the overlap of the top 10 when both lists keep only the items that the
store holds (`storeOverlap10`): this part measures the search alone, also on
a store that is not complete (a sample). One difference is known: GitLab
search also matches the text of an HTML comment (the hidden text of an issue
template), and the Jira markup of the translation leaves such comments out.

  python3 gitlab_fidelity.py --scope gitlab-scope.json --dir DIR \
    --twin http://localhost:18932 --out REPORT.json [--budget 60] [--held]

The gitlab.com reads are anonymous, cached (gitlab_api.py) and paced.
"""

import argparse
import json
import sys
import urllib.parse
import urllib.request
from pathlib import Path

from gitlab_api import BudgetExhausted, Client

# (project, words, labels): about two queries for each scoped project. The
# main project holds only the items of the scoped groups, so its queries take
# one group label, as its pull did.
QUERIES = [
    ("gitlab-org/omnibus-gitlab", "debian", None),
    ("gitlab-org/omnibus-gitlab", "postgresql upgrade", None),
    ("gitlab-org/omnibus-gitlab", "fips", None),
    ("gitlab-org/charts/gitlab", "gateway api", None),
    ("gitlab-org/charts/gitlab", "redis", None),
    ("gitlab-org/charts/gitlab", "backup", None),
    ("gitlab-org/build/CNG", "ubi", None),
    ("gitlab-org/build/CNG", "ruby", None),
    ("gitlab-org/cloud-native/gitlab-operator", "openshift", None),
    ("gitlab-org/gitaly", "reftable", None),
    ("gitlab-org/gitaly", "housekeeping", None),
    ("gitlab-org/gitaly", "transaction", None),
    ("gitlab-org/gitlab-shell", "ssh", None),
    ("gitlab-org/container-registry", "garbage collection", None),
    ("gitlab-org/container-registry", "metadata database", None),
    ("gitlab-org/ops/artifact-registry", "maven", None),
    ("gitlab-org/gitlab-runner", "kubernetes executor", None),
    ("gitlab-org/gitlab-runner", "docker autoscaler", None),
    ("gitlab-org/gitlab", "registry", "group::container registry"),
    ("gitlab-org/gitlab", "gitaly", "group::gitaly"),
]


def twin_get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"Accept": "application/json"}), timeout=60) as response:
        return json.load(response)


def real(client, path, kind, words, labels, since, until, iids=None):
    params = dict(search=words, created_after=since, created_before=until, per_page=100, order_by="created_at", sort="desc")
    if labels:
        params["labels"] = labels
    if iids is not None:
        params["iids[]"] = iids
    record = client.get(f"/projects/{urllib.parse.quote(path, safe='')}/{kind}", **params)
    if record["status"] != 200:
        raise RuntimeError(f"gitlab {record['status']}")
    total = int(record.get("total") or len(record["body"]))
    return total, [int(item["iid"]) for item in record["body"]]


def jira(twin, key, words, labels, since, until):
    clause = f'(summary ~ "{words}" OR description ~ "{words}")'
    if labels:
        # The translation keeps each label, with `_` for a space.
        clause += f' AND labels = "{labels.replace(" ", "_")}"'
    jql = f'project = {key} AND {clause} AND created >= "{since[:10]}" AND created < "{until[:10]}" ORDER BY created DESC'
    data = twin_get(f"{twin}/jira/rest/api/2/search?" + urllib.parse.urlencode({"jql": jql, "fields": "key", "maxResults": 100}))
    return data["total"], [int(issue["key"].rsplit("-", 1)[1]) for issue in data["issues"]]


def github(twin, repo, words, labels, since, until):
    q = f"repo:{repo} is:pr {words} in:title,body created:{since[:10]}..{until[:10]}"
    if labels:
        q += f' label:"{labels}"'
    data = twin_get(f"{twin}/api/v3/search/issues?" + urllib.parse.urlencode({"q": q, "per_page": 100, "sort": "created", "order": "desc"}))
    return data["total_count"], [int(item["number"]) for item in data["items"]]


def held_iids(store, kind, project):
    """The iids of the items of a project that the store holds."""
    if kind == "issues":
        folder = store / "jira" / "issues" / project["jira"]
        return sorted(int(p.stem.rsplit("-", 1)[1]) for p in folder.glob("*.json"))
    return sorted(int(p.stem) for p in (store / "github" / project["github"]).glob("*.json"))


def held(store, kind, project, iid):
    if kind == "issues":
        key = project["jira"]
        return (store / "jira" / "issues" / key / f"{key}-{iid}.json").exists()
    return (store / "github" / project["github"] / f"{iid}.json").exists()


def overlap(a, b):
    a, b = a[:10], b[:10]
    return len(set(a) & set(b)), min(10, len(a))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--scope", required=True)
    parser.add_argument("--dir", required=True)
    parser.add_argument("--twin", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--budget", type=int, default=60, help="the most gitlab.com requests (a cached read is free)")
    parser.add_argument(
        "--held",
        action="store_true",
        help="ask gitlab.com only about the items that the store holds (`iids[]`): a test of the search alone on a sample store",
    )
    args = parser.parse_args()
    scope = json.loads(Path(args.scope).read_text())
    store = Path(args.dir) / "store"
    projects = {p["path"]: p for p in scope["projects"]}
    # The store holds the items of the pull window that were made before T.
    since, until = scope["since"], scope["T"]
    # The public view: no token, and a cache of its own.
    client = Client(Path(args.dir) / "raw" / "http-anonymous", budget=args.budget, anonymous=True)
    report = {"issues": [], "merge_requests": []}
    stopped = False
    for path, words, labels in QUERIES:
        if stopped:
            break
        project = projects[path]
        for kind in ("issues", "merge_requests"):
            row = {"project": path, "query": words, "labels": labels}
            iids = held_iids(store, kind, project) if args.held else None
            if iids is not None and not (0 < len(iids) <= 100):
                continue
            try:
                real_total, real_list = real(client, path, kind, words, labels, since, until, iids)
                if kind == "issues":
                    twin_total, twin_list = jira(args.twin, project["jira"], words, labels, since, until)
                else:
                    twin_total, twin_list = github(args.twin, project["github"], words, labels, since, until)
            except BudgetExhausted:
                print("stopped: the request budget", flush=True)
                stopped = True
                break
            except Exception as error:  # noqa: BLE001 - one failed query is a row, not a stop
                row["error"] = repr(error)[:200]
                report[kind].append(row)
                continue
            real_held = [iid for iid in real_list if held(store, kind, project, iid)]
            hit, of = overlap(real_list, twin_list)
            held_hit, held_of = overlap(real_held, twin_list)
            row.update(
                realTotal=real_total,
                twinTotal=twin_total,
                overlap10=hit,
                of10=of,
                storeOverlap10=held_hit,
                storeOf10=held_of,
                realTop=real_list[:10],
                twinTop=twin_list[:10],
            )
            report[kind].append(row)
            print(f"{kind} {path} {words!r}: real {real_total} twin {twin_total} top10 {hit}/{of} held {held_hit}/{held_of}", flush=True)
    summary = {}
    for kind, rows in report.items():
        scored = [r for r in rows if r.get("of10")]
        held_scored = [r for r in rows if r.get("storeOf10")]
        summary[kind] = {
            "queries": len(rows),
            "meanOverlap10": round(sum(r["overlap10"] / r["of10"] for r in scored) / len(scored), 3) if scored else None,
            "meanStoreOverlap10": round(sum(r["storeOverlap10"] / r["storeOf10"] for r in held_scored) / len(held_scored), 3) if held_scored else None,
            "meanTotalRatio": round(sum(r["twinTotal"] / r["realTotal"] for r in scored if r["realTotal"]) / len(scored), 3) if scored else None,
        }
    Path(args.out).write_text(json.dumps({"summary": summary, "rows": report}, indent=1))
    print(json.dumps(summary, indent=1))
    print("gitlab.com requests:", client.requests, file=sys.stderr)


if __name__ == "__main__":
    main()
