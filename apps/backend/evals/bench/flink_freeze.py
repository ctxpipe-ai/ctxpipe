"""Freeze the raw pulls of the Flink twin into its store at T (CTX-1911).

Reads `<root>/raw/` (flink_pull.py) and writes `<root>/store/` in the shapes
of the store (README.md, "The vendor-JSON store"), with the freeze rules of
ADR-075 (revision 2026-12-02):

- An item, a comment, a review or a message after T is left out.
- A Jira description and the state fields are rolled back with the changelog.
  A Confluence page edited after T takes its newest version at or before T.
- Each other body or comment edited after T is left out (a Jira comment, a
  GitHub body, comment or review).
- A GitHub pull request merged or closed after T is open at T. Its changed
  files are left out when it was open at T and changed after T.
- A Jira remote link stays only when it names an item of the store.

It writes `store/freeze.json` with the count of each drop. Then run
store_check.py on the store.

  python flink_freeze.py --root ~/.cache/ctxpipe-bench/flink
"""

import argparse
import collections
import copy
import datetime
import json
import re
import shutil
from pathlib import Path

from store_check import when

SITES = {
    "github": "https://github.com",
    "jira": "https://issues.apache.org/jira",
    "confluence": "https://cwiki.apache.org/confluence",
    "mail": "https://lists.apache.org",
}
EPIC_LINK = "customfield_12311120"
EPIC_NAME = "customfield_12311121"
# The Jira fields that the store keeps. The others (for example the
# "Development" summary of the linked pull requests, or the date of the last
# comment) hold the state at the time of the pull, after T.
JIRA_FIELDS = (
    "summary", "description", "environment", "issuetype", "status", "resolution", "priority", "project",
    "components", "fixVersions", "versions", "labels", "reporter", "assignee", "creator", "created",
    "updated", "resolutiondate", "parent", "subtasks", "issuelinks", "comment", "attachment", EPIC_LINK, EPIC_NAME,
)


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False))


class Freeze:
    def __init__(self, root, snapshot_t):
        self.raw = root / "raw"
        self.store = root / "store"
        self.t_text = snapshot_t
        self.t = when(snapshot_t)
        self.drops = collections.Counter()

    def before(self, value):
        return value is not None and when(value) <= self.t

    # Jira

    def jira(self):
        issues = {}
        for path in sorted((self.raw / "jira" / "issues").glob("*.json")):
            issue = json.loads(path.read_text())
            if not self.before(issue["fields"]["created"]):
                self.drops["jira: created after T"] += 1
                continue
            issues[issue["key"]] = issue
        categories = {}
        for issue in issues.values():
            status = issue["fields"]["status"]
            categories[status["name"]] = status.get("statusCategory")
        frozen = {key: self.jira_issue(issue, categories) for key, issue in issues.items()}
        pulled = {path.stem for path in (self.raw / "jira" / "issues").glob("*.json")}
        # Jira numbers grow with time. An issue that the pull window does not
        # hold had no update after its start, so its state at T is the state
        # that the link shows; it was made before T when its number is at most
        # the last number made before T.
        last_before_t = max(int(key.split("-")[1]) for key in frozen)

        def at_t(key):
            if key in frozen:
                return "store"
            if key not in pulled and key.startswith("FLINK-") and int(key.split("-")[1]) <= last_before_t:
                return "old"
            return None

        github = self.github_urls()
        pages = self.page_urls()
        for key, issue in frozen.items():
            fields = issue["fields"]
            kept = []
            for sub in fields.get("subtasks") or []:
                where = at_t(sub["key"])
                if where == "store":
                    sub = copy.deepcopy(sub)
                    sub["fields"]["status"] = frozen[sub["key"]]["fields"]["status"]
                if where:
                    kept.append(sub)
                else:
                    self.drops["jira: sub-task made after T"] += 1
            fields["subtasks"] = kept
            links = []
            for link in fields.get("issuelinks") or []:
                other = link.get("inwardIssue") or link.get("outwardIssue")
                where = at_t(other["key"]) if other else None
                if where == "store":
                    link = copy.deepcopy(link)
                    side = "inwardIssue" if "inwardIssue" in link else "outwardIssue"
                    link[side]["fields"]["status"] = frozen[other["key"]]["fields"]["status"]
                if where:
                    links.append(link)
                else:
                    self.drops["jira: link to an issue made after T"] += 1
            fields["issuelinks"] = links
            remote = self.raw / "jira" / "remotelinks" / f"{key}.json"
            issue["remotelinks"] = []
            for item in json.loads(remote.read_text()) if remote.exists() else []:
                url = (item.get("object") or {}).get("url", "")
                if url.rstrip("/") in github or url in pages:
                    issue["remotelinks"].append({"id": item.get("id"), "object": {"url": url, "title": item["object"].get("title")}})
                else:
                    self.drops["jira: remote link to an item not in the store"] += 1
            write(self.store / "jira" / "issues" / "FLINK" / f"{key}.json", issue)
        shutil.copy(self.raw / "jira" / "fields.json", self.store / "jira" / "fields.json")
        project = json.loads((self.raw / "jira" / "project-FLINK.json").read_text())
        project["versions"] = [v for v in project.get("versions", []) if not v.get("startDate") or v["startDate"] <= self.t_text[:10]]
        write(self.store / "jira" / "projects" / "FLINK.json", project)
        return len(frozen)

    def jira_issue(self, issue, categories):
        """The issue at T: the changelog after T is undone, newest first."""
        fields = {name: copy.deepcopy(issue["fields"].get(name)) for name in JIRA_FIELDS}
        histories = sorted(issue.get("changelog", {}).get("histories", []), key=lambda h: when(h["created"]))
        later = [h for h in histories if not self.before(h["created"])]
        for history in reversed(later):
            for item in history["items"]:
                self.undo(fields, item, categories)
        kept = [h for h in histories if self.before(h["created"])]
        if fields["resolution"] is None:
            fields["resolutiondate"] = None
        elif not self.before(fields["resolutiondate"]):
            resolved = [h["created"] for h in kept if any(i["field"] == "resolution" and i.get("to") for i in h["items"])]
            fields["resolutiondate"] = resolved[-1] if resolved else None
        comments = []
        for comment in (fields["comment"] or {}).get("comments", []):
            if not self.before(comment["created"]):
                self.drops["jira: comment after T"] += 1
            elif not self.before(comment.get("updated") or comment["created"]):
                self.drops["jira: comment edited after T"] += 1
            else:
                comments.append(comment)
        fields["comment"] = {"comments": comments, "total": len(comments), "maxResults": len(comments), "startAt": 0}
        fields["attachment"] = [a for a in fields["attachment"] or [] if self.before(a.get("created"))]
        times = [fields["created"], *(h["created"] for h in kept), *(c["created"] for c in comments)]
        fields["updated"] = max(times, key=when)
        return {"id": issue["id"], "key": issue["key"], "self": issue["self"], "fields": fields, "changelog": {"startAt": 0, "maxResults": len(kept), "total": len(kept), "histories": kept}}

    def undo(self, fields, item, categories):
        name = item["field"]
        old, old_text = item.get("from"), item.get("fromString")
        new_text = item.get("toString")
        if name == "status":
            fields["status"] = {"name": old_text, "statusCategory": categories.get(old_text)}
        elif name == "resolution":
            fields["resolution"] = {"name": old_text} if old_text else None
        elif name in ("assignee", "reporter"):
            fields[name] = {"name": old, "key": old, "displayName": old_text} if old else None
        elif name in ("summary", "description", "environment"):
            fields[name] = old_text
        elif name == "priority":
            fields["priority"] = {"name": old_text} if old_text else None
        elif name == "issuetype":
            fields["issuetype"] = {**(fields["issuetype"] or {}), "name": old_text}
        elif name == "labels":
            fields["labels"] = (old_text or "").split()
        elif name in ("Fix Version", "Version", "Component"):
            target = {"Fix Version": "fixVersions", "Version": "versions", "Component": "components"}[name]
            values = [v for v in fields[target] or [] if v.get("name") != new_text] if new_text else list(fields[target] or [])
            if old_text:
                values.append({"name": old_text})
            fields[target] = values
        elif name == "Epic Link":
            fields[EPIC_LINK] = old_text
        elif name == "Link" and item.get("to"):
            fields["issuelinks"] = [l for l in fields["issuelinks"] or [] if (l.get("inwardIssue") or l.get("outwardIssue") or {}).get("key") != item["to"]]

    # GitHub

    def github_nodes(self):
        for folder in sorted((self.raw / "github" / "apache").glob("*")):
            for kind in ("pulls", "issues"):
                for page in sorted((folder / kind).glob("[0-9]*.json")):
                    for node in json.loads(page.read_text())["nodes"]:
                        yield folder.name, kind, node

    def github_urls(self):
        if not hasattr(self, "_github_urls"):
            self._github_urls = {node["url"] for _, _, node in self.github_nodes() if self.before(node["createdAt"])}
        return self._github_urls

    def page_urls(self):
        urls = set()
        for path in (self.raw / "confluence" / "pages").glob("*.json"):
            page = json.loads(path.read_text())
            if self.before(page["history"]["createdDate"]):
                urls.add(f"{SITES['confluence']}/pages/viewpage.action?pageId={page['id']}")
                urls.add(f"{SITES['confluence']}{page['_links']['webui']}")
        return urls

    @staticmethod
    def user(actor):
        if actor is None:
            return {"login": "ghost", "type": "User"}
        return {"login": actor["login"], "type": "Bot" if actor.get("__typename") == "Bot" else "User"}

    def fresh(self, node, what):
        """True when `node` was made at or before T and not edited after it; counts a drop otherwise."""
        made = node.get("createdAt") or node.get("submittedAt")
        if not self.before(made):
            self.drops[f"github: {what} after T"] += 1
            return False
        if node.get("lastEditedAt") and not self.before(node["lastEditedAt"]):
            self.drops[f"github: {what} edited after T"] += 1
            return False
        return True

    def github(self):
        count = 0
        urls = self.github_urls()
        for repo, kind, node in self.github_nodes():
            if not self.fresh(node, "item"):
                continue
            pull = kind == "pulls"
            comments = [c for c in node["comments"]["nodes"] if self.fresh(c, "comment")]
            reviews, review_comments = [], []
            for review in (node.get("reviews") or {}).get("nodes", []):
                for comment in review["comments"]["nodes"]:
                    if self.fresh(comment, "review comment"):
                        review_comments.append((review, comment))
                if review["state"] == "PENDING" or not review.get("submittedAt") or not self.fresh(review, "review"):
                    continue
                reviews.append(review)
            merged = pull and node["merged"] and self.before(node["mergedAt"])
            closed = node["closedAt"] is not None and self.before(node["closedAt"])
            times = [node["createdAt"], *(c["createdAt"] for c in comments), *(r["submittedAt"] for r in reviews), *(c["createdAt"] for _, c in review_comments)]
            if closed:
                times.append(node["closedAt"])
            html = node["url"]
            issue = {
                "id": node["databaseId"],
                "number": node["number"],
                "title": node["title"],
                "body": node["body"],
                "state": "closed" if closed else "open",
                "state_reason": (node.get("stateReason") or "").lower() or None if closed and not pull else None,
                "user": self.user(node["author"]),
                "labels": [{"name": label["name"]} for label in node["labels"]["nodes"]],
                "assignees": [{"login": a["login"]} for a in node["assignees"]["nodes"]],
                "created_at": node["createdAt"],
                "updated_at": max(times, key=when),
                "closed_at": node["closedAt"] if closed else None,
                "html_url": html,
                "comments": len(comments),
            }
            record = {"issue": issue, "pull": None, "comments": [], "reviews": [], "review_comments": [], "files": [], "ctxpipe": {"closedBy": []}}
            record["comments"] = [
                {"id": c["databaseId"], "user": self.user(c["author"]), "body": c["body"], "created_at": c["createdAt"], "updated_at": c["createdAt"], "html_url": c["url"]}
                for c in comments
            ]
            if pull:
                issue["pull_request"] = {"html_url": html, "merged_at": node["mergedAt"] if merged else None}
                changed_after = not closed and not self.before(node["updatedAt"])
                record["pull"] = {
                    "id": node["databaseId"],
                    "number": node["number"],
                    "state": issue["state"],
                    "merged": bool(merged),
                    "merged_at": node["mergedAt"] if merged else None,
                    "draft": node["isDraft"],
                    "base": {"ref": node["baseRefName"], "sha": node["baseRefOid"]},
                    "head": {"ref": node["headRefName"], "sha": None if changed_after else node["headRefOid"]},
                    "requested_reviewers": [{"login": r["requestedReviewer"]["login"]} for r in node["reviewRequests"]["nodes"] if (r.get("requestedReviewer") or {}).get("login")],
                    "html_url": html,
                }
                if changed_after:
                    self.drops["github: files of a pull request changed after T"] += 1
                else:
                    record["files"] = [
                        {"filename": f["path"], "status": {"ADDED": "added", "DELETED": "removed", "RENAMED": "renamed", "COPIED": "copied", "CHANGED": "changed"}.get(f["changeType"], "modified"), "previous_filename": None, "additions": f["additions"], "deletions": f["deletions"]}
                        for f in node["files"]["nodes"]
                    ]
                record["reviews"] = [
                    {"id": r["databaseId"], "user": self.user(r["author"]), "state": r["state"], "body": r["body"], "submitted_at": r["submittedAt"], "html_url": r["url"]}
                    for r in reviews
                ]
                record["review_comments"] = [
                    {"id": c["databaseId"], "pull_request_review_id": r["databaseId"], "in_reply_to_id": (c.get("replyTo") or {}).get("databaseId"), "user": self.user(c["author"]), "body": c["body"], "path": c["path"], "line": c["line"], "original_line": c["originalLine"], "created_at": c["createdAt"], "html_url": c["url"]}
                    for r, c in review_comments
                ]
            else:
                record["ctxpipe"]["closedBy"] = [n["url"] for n in node["closedByPullRequestsReferences"]["nodes"] if n["url"] in urls] if closed else []
            write(self.store / "github" / "apache" / repo / f"{node['number']}.json", record)
            count += 1
        return count

    # Confluence

    def confluence(self):
        count = 0
        for path in sorted((self.raw / "confluence" / "pages").glob("*.json")):
            page = json.loads(path.read_text())
            if not self.before(page["history"]["createdDate"]):
                self.drops["confluence: page created after T"] += 1
                continue
            if not self.before(page["version"]["when"]):
                old = self.raw / "confluence" / "versions" / path.name
                version = json.loads(old.read_text()) if old.exists() else {"missing": True}
                if version.get("missing"):
                    self.drops["confluence: edited after T, no old version"] += 1
                    continue
                self.drops["confluence: rolled back to the version at T"] += 1
                page = version
                page["status"] = "current"
            keep = ("id", "type", "status", "title", "space", "version", "history", "ancestors", "body", "metadata", "_links")
            page = {key: page.get(key) for key in keep}
            page["_links"] = {"webui": page["_links"]["webui"]}
            page["space"] = {"key": page["space"]["key"], "name": page["space"]["name"]}
            page["history"] = {"createdDate": page["history"]["createdDate"], "createdBy": page["history"]["createdBy"]}
            write(self.store / "confluence" / "pages" / f"{page['id']}.json", page)
            count += 1
        space = json.loads((self.raw / "confluence" / "space-FLINK.json").read_text())
        write(self.store / "confluence" / "spaces" / "FLINK.json", {"key": space["key"], "name": space["name"], "homepage": {"id": space["homepage"]["id"], "title": space["homepage"]["title"]}, "description": space.get("description")})
        return count

    # Mail

    def mail(self):
        folder = self.raw / "mail" / "dev@flink.apache.org"
        out = self.store / "mail" / "dev@flink.apache.org"
        messages = {}
        for path in sorted((folder / "messages").glob("*.json")):
            message = json.loads(path.read_text())
            if "id" not in message:
                continue
            if int(message["epoch"]) > self.t.timestamp():
                self.drops["mail: message after T"] += 1
                continue
            keep = ("id", "mid", "message-id", "in-reply-to", "references", "subject", "from", "date", "epoch", "list", "body", "attachments")
            messages[message["id"]] = {key: message.get(key) for key in keep}
            messages[message["id"]]["epoch"] = int(message["epoch"])
        by_message_id = {m["message-id"].strip(): mid for mid, m in messages.items() if m.get("message-id")}
        children = collections.defaultdict(list)
        roots = []
        for mid, message in sorted(messages.items(), key=lambda kv: kv[1]["epoch"]):
            parent = by_message_id.get((message.get("in-reply-to") or "").strip())
            if not parent:
                for ref in reversed(re.findall(r"<[^>]+>", message.get("references") or "")):
                    if ref in by_message_id and by_message_id[ref] != mid:
                        parent = by_message_id[ref]
                        break
            if parent and parent != mid:
                children[parent].append(mid)
            else:
                roots.append(mid)

        def node(mid):
            return {"tid": mid, "subject": messages[mid]["subject"], "epoch": messages[mid]["epoch"], "children": [node(child) for child in children[mid]]}

        for mid, message in messages.items():
            write(out / "messages" / f"{mid}.json", message)
        write(out / "threads.json", [node(mid) for mid in roots])
        return len(messages)

    def run(self):
        if self.store.exists():
            shutil.rmtree(self.store)
        counts = {
            "github": self.github(),
            "jira": self.jira(),
            "confluence": self.confluence(),
            "mail": self.mail(),
        }
        repos = json.loads((self.raw / "repos.json").read_text())
        write(self.store / "repos.json", repos)
        write(self.store / "manifest.json", {
            "org": "flink",
            "about": "the Apache Flink open-source project (a stream processing framework)",
            "snapshotT": self.t_text,
            "builtAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "sites": SITES,
            "jira": {"projects": ["FLINK"], "epicLinkField": EPIC_LINK, "epicNameField": EPIC_NAME},
            "confluence": {"spaces": ["FLINK"]},
            "mail": {"lists": ["dev@flink.apache.org"]},
            "counts": counts,
        })
        write(self.store / "freeze.json", {"counts": counts, "drops": dict(sorted(self.drops.items()))})
        return counts


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path.home() / ".cache/ctxpipe-bench/flink")
    parser.add_argument("--snapshot-t", default="2026-09-15T00:00:00Z")
    args = parser.parse_args()
    freeze = Freeze(args.root, args.snapshot_t)
    print(json.dumps({"counts": freeze.run(), "drops": dict(sorted(freeze.drops.items()))}, indent=1))


if __name__ == "__main__":
    main()
