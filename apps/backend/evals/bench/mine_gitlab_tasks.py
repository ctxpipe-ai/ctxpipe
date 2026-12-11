"""Mine the candidate tasks of the GitLab twin of OrgBench (CTX-1912).

The candidates come from what people did after T, in (T, END]: the issues,
epics and merge requests of the scoped projects that were created after T
(the live pull, DIR/raw/items). The gold is in the store at T (DIR/store).

- T5, decision trail: a post-T item whose text points at a pre-T record of the
  store (an issue, an epic, a merge request or a handbook page) and names a
  decision, with one more link hop from each record. It is kept when the
  trail holds two source kinds (Jira, GitHub, Confluence) or two projects.
- T8a, cross-project impact: a pre-T issue or epic that post-T merge requests
  of two projects or more reference: the change spans the projects.

The miner finds the trails through store refs (`jira:GITALY-12`,
`github:gitlab-org/gitaly#45`, `confluence:<pageId>`). The gold and the
evidence name context paths: `--refs` is the map of `store-to-context.ts
--refs`. The logins stay real (a decision of the CTO for the new orgs).

  python3 mine_gitlab_tasks.py --scope gitlab-scope.json --dir DIR --out candidates.json --refs REFS.json
"""

import argparse
import collections
import html
import json
import re
from pathlib import Path

import gitlab_refs
from mine_gitlab import home_of, login, notes_of, public, ref_kind, require_confidential_step, widget_of
from translate_gitlab import BOT

# The words of a text that points at an earlier decision.
DECISION = re.compile(r"\b(discuss|decid|decision|consensus|agreed|design|approv|propos|ADR|blueprint|as per|per the)", re.I)
# Handbook pages that templates and bots link in nearly each item: no trail goes through them.
BOILERPLATE = re.compile(r"merge_requests|issue-triage|community-contributors|technical-writing|release-posts|^communication|feature-flag-lifecycle|workflow|code-review|personas|metrics|change-management")


class Twin:
    def __init__(self, scope, base):
        self.base = Path(base)
        self.T = scope["T"]
        self.end = scope["until"]
        self.projects = {p["path"]: p for p in scope["projects"]}
        self.store = self.base / "store"
        manifest = json.loads((self.store / "manifest.json").read_text())
        self.epic_keys = manifest["gitlab"]["epicGroups"]
        self.jira_projects = manifest["jira"]["projects"]
        # The vendor URLs of the records: the sites of the store (the judge sees these).
        self.sites = manifest["sites"]
        self.jira_paths = manifest["gitlab"]["projects"]
        self.github_paths = {p["github"]: path for path, p in self.projects.items()}
        self.pages = {}
        for path in (self.store / "confluence" / "pages").glob("*.json"):
            page = json.loads(path.read_text())
            source = page["ctxpipe"]["source"].split("/handbook/", 1)[1].strip("/")
            self.pages[source] = page

    def partial_refs(self):
        """The store refs of the pulled items with `partial_discussions`: the
        pull read only their first 30 discussions. No gold may come from them,
        because a claim could rest on a discussion that was not read."""
        refs = set()
        for path in (self.base / "raw" / "items").glob("*/*/*.json"):
            item = json.loads(path.read_text())
            if item.get("partial_discussions"):
                ref = self.store_ref((ref_kind(path.parent.parent.name), home_of(item), int(item["iid"])))
                if ref:
                    refs.add(ref)
        return refs

    def store_ref(self, key):
        """The store ref of a GitLab key, or None when the store does not hold it."""
        kind, path, number = key
        if kind == "handbook":
            page = self.pages.get(re.sub(r"\.html$", "", path.strip("/")))
            return f"confluence:{page['id']}" if page and not BOILERPLATE.search(path) else None
        if kind == "epic":
            key = self.epic_keys.get(path)
            ref = f"jira:{key}-{number}" if key else None
        elif path not in self.projects:
            return None
        elif kind == "mr":
            ref = f"github:{self.projects[path]['github']}#{number}"
        else:
            ref = f"jira:{self.projects[path]['jira']}-{number}"
        return ref if ref and self.record_path(ref).exists() else None

    def record_path(self, ref):
        system, name = ref.split(":", 1)
        if system == "jira":
            return self.store / "jira" / "issues" / name.rsplit("-", 1)[0] / f"{name}.json"
        if system == "github":
            repo, number = name.split("#")
            return self.store / "github" / repo / f"{number}.json"
        return self.store / "confluence" / "pages" / f"{name}.json"

    def evidence(self, ref):
        """The text of a store record, with its source kind and URL."""
        record = json.loads(self.record_path(ref).read_text())
        system = ref.split(":", 1)[0]
        if system == "jira":
            fields = record["fields"]
            comments = "\n\n".join(f"{c['author']['name']}: {c['body']}" for c in fields["comment"]["comments"])
            text = f"{record['key']}: {fields['summary']}\n\n{fields['description'] or ''}\n\n{comments}"
            return {"ref": ref, "kind": "jira", "url": f"{self.sites['jira']}/browse/{record['key']}", "text": text}
        if system == "github":
            issue = record["issue"]
            notes = record["comments"] + record["review_comments"]
            comments = "\n\n".join(f"{c['user']['login']}: {c['body']}" for c in sorted(notes, key=lambda c: c["created_at"]))
            files = "\n".join(f["filename"] for f in record["files"])
            text = f"{issue['title']}\n\n{issue['body'] or ''}\n\nChanged files:\n{files}\n\n{comments}"
            return {"ref": ref, "kind": "pulls", "url": issue["html_url"], "text": text}
        body = html.unescape(re.sub(r"<[^>]+>", "", record["body"]["storage"]["value"]))
        url = f"{self.sites['confluence']}/pages/viewpage.action?pageId={record['id']}"
        return {"ref": ref, "kind": "wiki", "url": url, "text": f"{record['title']}\n\n{body}"}

    def project_of(self, ref):
        """The GitLab project path of a Jira or GitHub record, or None (an
        epic or a handbook page, which is no repository)."""
        system, name = ref.split(":", 1)
        if system == "jira":
            return self.jira_paths.get(name.rsplit("-", 1)[0])
        if system == "github":
            return self.github_paths.get(name.split("#")[0])
        return None

    def links(self, ref):
        """The store refs that a store record links (one hop), from its own text."""
        record = json.loads(self.record_path(ref).read_text())
        text = json.dumps(record)
        found = []
        jira = re.escape(self.sites["jira"].split("://", 1)[1])
        keys = "|".join(self.jira_projects)
        for match in re.finditer(rf"{jira}/browse/([A-Z][A-Z0-9]*-\d+)|\b((?:{keys})-\d+)\b", text):
            key = match.group(1) or match.group(2)
            found.append(f"jira:{key}")
        for match in re.finditer(r"github\.com/([\w.-]+/[\w.-]+)/pull/(\d+)", text):
            found.append(f"github:{match.group(1)}#{match.group(2)}")
        for match in re.finditer(r"pageId=(\d+)", text):
            found.append(f"confluence:{match.group(1)}")
        return [r for r in dict.fromkeys(found) if r != ref and self.record_path(r).exists()]


def post_t_items(twin):
    """Each public live item of the scope created in (T, END], with its text and its project.

    As the freeze does, the miner reads only the items of a namespace that an
    anonymous reader sees now (DIR/visibility.json)."""
    visibility = json.loads((twin.base / "visibility.json").read_text())
    require_confidential_step(twin.base)
    for path in sorted((twin.base / "raw" / "items").glob("*/*/*.json")):
        kind = path.parent.parent.name
        item = json.loads(path.read_text())
        home = home_of(item)
        if not public(visibility, home, kind):
            continue
        if not (twin.T < item["createdAt"] <= twin.end) or BOT.search(login(item)) or item.get("confidential"):
            continue
        description = item.get("description") if kind == "merge_requests" else (widget_of(item, "DESCRIPTION") or {}).get("description")
        notes = [
            n
            for d in notes_of(item)["nodes"]
            for n in d["notes"]["nodes"]
            if not n["system"] and not n.get("internal") and not BOT.search(login(n))
        ]
        text = "\n\n".join([description or ""] + [f"{login(n)}: {n['body']}" for n in notes])
        yield kind, home, item, text


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--scope", required=True)
    parser.add_argument("--dir", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--refs", required=True, help="the ref map of `store-to-context.ts --refs`")
    args = parser.parse_args()
    paths = json.loads(Path(args.refs).read_text())
    twin = Twin(json.loads(Path(args.scope).read_text()), args.dir)
    candidates = []
    stats = collections.Counter()
    impact = collections.defaultdict(set)  # pre-T issue or epic -> {(project, post-T MR url)}
    partial = twin.partial_refs()

    def add(family, key, item, text, refs, gold):
        candidates.append(
            {
                "id": f"gitlab-{family.lower()}-{key}",
                "family": family,
                "baseTime": item["createdAt"],
                "events": [item["webUrl"]],
                "titles": [item["title"]],
                "text": text,
                "evidence": [twin.evidence(ref) for ref in refs],
                "gold": gold,
            }
        )

    for kind, home, item, text in post_t_items(twin):
        stats[f"post-T {kind}"] += 1
        records = []
        for _, key, *_ in gitlab_refs.refs(text, home, kind == "epics"):
            ref = twin.store_ref(key)
            if ref and ref not in records:
                records.append(ref)
            if kind == "merge_requests" and key[0] in ("issue", "epic") and ref:
                impact[ref].add((home, item["webUrl"]))
        if not records:
            continue
        stats["post-T items that link the store"] += 1
        if not DECISION.search(text):
            continue
        trail = list(records)
        for ref in records:
            trail += [hop for hop in twin.links(ref) if hop not in trail]
        # The gold names context paths. A record with no path (a merge request
        # open at T, which the mirror leaves out) leaves the trail, before the trail rule.
        stats["trail records with no context path (left out)"] += sum(ref not in paths for ref in trail)
        stats["trail records with partial discussions (left out)"] += sum(ref in partial for ref in trail)
        trail = [ref for ref in trail if ref in paths and ref not in partial]
        trail = trail[:12]
        systems = {ref.split(":")[0] for ref in trail}
        projects = {twin.project_of(ref) for ref in trail} - {None}
        if len(systems) < 2 and len(projects) < 2:
            continue
        # As for Flink: a merge request and the issue that it fixes is a fix,
        # not a decision trail. A merge request anchor also needs a handbook
        # page in its trail, or records of two projects.
        if kind == "merge_requests" and "confluence" not in systems and len(projects) < 2:
            continue
        stats["T5 trails"] += 1
        stats["T5 trails with a handbook page"] += "confluence" in systems
        stats["T5 trails across projects"] += len(projects) >= 2
        # The translated repository name is unique (`charts/gitlab` is `charts-gitlab`).
        name = twin.projects[home]["github"].split("/")[1] if home in twin.projects else home.rsplit("/", 1)[-1]
        key = f"{name}-{'mr' if kind == 'merge_requests' else 'i'}{item['iid']}"
        # The repositories of the question (their checkouts are mounted): the
        # project of the event and the projects of the pull requests of the trail.
        repos = [twin.projects[home]["github"].split("/")[1]] if home in twin.projects else []
        repos += [r.split(":", 1)[1].split("#")[0].split("/")[1] for r in trail if r.startswith("github:")]
        add("T5", key, item, text, trail, {"records": trail, "repos": list(dict.fromkeys(repos))})

    for ref, changes in sorted(impact.items()):
        projects = sorted({project for project, _ in changes})
        if len(projects) < 2 or ref not in paths or ref in partial:
            continue
        stats["T8a groups (one pre-T issue, post-T MRs in 2+ projects)"] += 1
        record = twin.evidence(ref)
        candidates.append(
            {
                "id": f"gitlab-t8a-{ref.split(':', 1)[1]}",
                "family": "T8a",
                "baseTime": twin.T,
                "events": sorted(url for _, url in changes),
                "titles": [record["text"].split("\n", 1)[0]],
                "text": record["text"],
                "evidence": [record],
                "gold": {"repos": [twin.projects[p]["github"].split("/")[1] for p in projects], "records": [ref]},
            }
        )

    # Each record of a candidate has a context path.
    for candidate in candidates:
        candidate["gold"]["records"] = [paths[ref] for ref in candidate["gold"]["records"]]
        for evidence in candidate["evidence"]:
            evidence["ref"] = paths[evidence["ref"]]
    Path(args.out).write_text(json.dumps({"T": twin.T, "end": twin.end, "candidates": candidates}, indent=1))
    print(json.dumps(dict(sorted(stats.items())), indent=1))


if __name__ == "__main__":
    main()
