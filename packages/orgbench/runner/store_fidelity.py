"""The search fidelity of a store twin against the real APIs (ADR-075, revision 2026-12-02).

The search of a mock decides how strong the baseline of the arm `tools`
looks. This script sends the same searches to the real public API, limited
to the items that the store can hold (made before T, in the pull window, and
for Jira the key set of the store: the freeze keeps only a scope of the
issues, flink_freeze.py), and
to the store twin (store_twin.py), and it reports for each query the overlap
of the top 10 and the ratio of the totals. It writes the report as JSON.

  python store_fidelity.py --twin http://localhost:18931 --out REPORT.json [--store DIR]

The real APIs are anonymous and get one call each second, with a
descriptive User-Agent.
"""

import argparse
import json
from pathlib import Path
import subprocess
import time
import urllib.parse
import urllib.request

# The GitHub search API needs a token for 30 searches a minute (`gh auth token`).
GITHUB_TOKEN = [None]
# The Jira keys of the store. The real search pages through its first
# JIRA_DEPTH hits and keeps only these keys, in its own order.
JIRA_KEYS = set()
JIRA_DEPTH = 1000
USER_AGENT = "ctxpipe-orgbench-mirror/0.1 (benchmark research; public data)"
T = "2026-09-15"
SINCE = "2025-03-15"
WORDS = [
    "minicluster",
    "java 21",
    "checkpoint timeout",
    "autoscaler",
    "adaptive scheduler",
    "materialized table",
    "variant",
    "python udf",
    "forst",
    "kafka source",
    "watermark alignment",
    "savepoint",
    "deduplicate",
    "process table function",
    "operator coordinator",
    "snapshot splitter",
    "jdbc",
    "release 2.2",
    "artifact fetch",
    "async state",
]


def get(url, pace=1.0, token=None):
    time.sleep(pace)
    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    if token and url.startswith("https://api.github.com/"):
        headers["Authorization"] = f"bearer {token}"
    request = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(request, timeout=120) as response:
        return json.load(response)


def jira(base, words, real, pace):
    window = f' AND created < "{T}"' if real else ""
    jql = f'project = FLINK AND text ~ "{words}"{window}'
    if not real:
        data = get(f"{base}/rest/api/2/search?" + urllib.parse.urlencode({"jql": jql, "fields": "key", "maxResults": 10}), pace)
        return data["total"], [issue["key"] for issue in data["issues"]]
    keys, start, total = [], 0, 1
    while start < min(total, JIRA_DEPTH):
        data = get(f"{base}/rest/api/2/search?" + urllib.parse.urlencode({"jql": jql, "fields": "key", "maxResults": 100, "startAt": start}), pace)
        total = data["total"]
        keys += [issue["key"] for issue in data["issues"] if issue["key"] in JIRA_KEYS]
        start += 100
    # A total above the depth counts only the kept keys of the first pages.
    return len(keys), keys[:10]


def confluence(base, words, real, pace):
    window = f' and created < "{T}"' if real else ""
    cql = f'space = FLINK and type = page and siteSearch ~ "{words}"{window}'
    data = get(f"{base}/rest/api/search?" + urllib.parse.urlencode({"cql": cql, "limit": 10}), pace)
    return data.get("totalSize", 0), [r["content"]["id"] for r in data["results"]]


def mail(base, words, real, pace):
    data = get(f"{base}/api/stats.lua?" + urllib.parse.urlencode({"list": "dev", "domain": "flink.apache.org", "q": words, "d": f"dfr={SINCE}|dto=2026-09-14"}), pace)
    human = [e for e in data.get("emails", []) if not (e.get("subject") or "").startswith("[jira]") and "(Jira)" not in (e.get("from") or "")]
    human.sort(key=lambda e: e["epoch"], reverse=True)
    return len(human), [e["id"] for e in human[:10]]


def github(base, words, real, pace):
    q = f"repo:apache/flink is:pr {words} created:{SINCE}..{'2026-09-14'}"
    data = get(f"{base}/search/issues?" + urllib.parse.urlencode({"q": q, "per_page": 10}), pace, GITHUB_TOKEN[0])
    return data["total_count"], [item["number"] for item in data["items"]]


SERVICES = {
    "jira": (jira, "https://issues.apache.org/jira", "/jira"),
    "confluence": (confluence, "https://cwiki.apache.org/confluence", "/confluence"),
    "mail": (mail, "https://lists.apache.org", ""),
    "github": (github, "https://api.github.com", "/api/v3"),
}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--twin", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--services", default="jira,confluence,mail,github")
    parser.add_argument("--store", type=Path, default=Path.home() / ".cache/ctxpipe-bench/flink/store")
    args = parser.parse_args()
    JIRA_KEYS.update(path.stem for path in (args.store / "jira" / "issues").glob("*/*.json"))
    GITHUB_TOKEN[0] = subprocess.run(["gh", "auth", "token"], capture_output=True, text=True, check=True).stdout.strip()
    report = {}
    for name in args.services.split(","):
        search, real_base, prefix = SERVICES[name]
        rows = []
        for words in WORDS:
            try:
                real_total, real_top = search(real_base, words, True, 1.0 if name != "github" else 2.5)
                twin_total, twin_top = search(args.twin + prefix, words, False, 0)
            except Exception as error:  # noqa: BLE001 - one failed query is a row, not a stop
                rows.append({"query": words, "error": repr(error)[:200]})
                continue
            overlap = len(set(real_top) & set(twin_top))
            rows.append({"query": words, "realTotal": real_total, "twinTotal": twin_total, "overlap10": overlap, "realTop": real_top, "twinTop": twin_top})
            print(f"{name} {words!r}: real {real_total} twin {twin_total} overlap {overlap}/{min(10, len(real_top)) or 0}", flush=True)
        scored = [r for r in rows if "overlap10" in r and r["realTop"]]
        report[name] = {
            "rows": rows,
            "meanOverlap10": round(sum(r["overlap10"] / min(10, len(r["realTop"])) for r in scored) / len(scored), 3) if scored else None,
            "meanTotalRatio": round(sum(r["twinTotal"] / r["realTotal"] for r in scored if r["realTotal"]) / len(scored), 3) if scored else None,
        }
    with open(args.out, "w") as handle:
        json.dump(report, handle, indent=1)
    print(json.dumps({k: {"meanOverlap10": v["meanOverlap10"], "meanTotalRatio": v["meanTotalRatio"]} for k, v in report.items()}))


if __name__ == "__main__":
    main()
