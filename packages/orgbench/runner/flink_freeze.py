"""Freeze the raw pulls of the Flink twin into its store at T (CTX-1911).

Reads `<root>/raw/` (flink_pull.py) and writes `<root>/store/` in the shapes
of the store (RUNNER.md, "The vendor-JSON store"), with the freeze rules of
ADR-075 (revision 2026-12-02):

- An item, a comment, a review or a message after T is left out.
- A Jira description and the state fields are rolled back with the changelog.
  A Confluence page edited after T takes its newest version at or before T.
- Each other body or comment edited after T is left out (a Jira comment, a
  GitHub body, comment or review).
- A GitHub pull request merged or closed after T is open at T. Its changed
  files are left out when it was open at T and changed after T.
- A Jira remote link stays only when it names an item of the store.

The Jira scope (ADR-075, the Flink twin): the store keeps each issue updated
at or after `--jira-since` (its `updated` at T), and each older issue that
one of those issues or a GitHub item of the store links: an issue link, a
sub-task, a parent, an epic link, or its key in the text. The store, the
mocks, the context repository and the fidelity replay read this one key set.

`org.py` freezes the GitHub org of a user with the same rules, and its Jira
projects and Confluence spaces of an Atlassian Cloud site (atlassian_pull.py).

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

from flink_pull import OWNER, SINCE, github_nodes, is_automatic
from store_check import when

SITES = {
    "github": "https://github.com",
    "jira": "https://issues.apache.org/jira",
    "confluence": "https://cwiki.apache.org/confluence",
    "mail": "https://lists.apache.org",
}
# The changelog items of a remote link, with its id (Jira Cloud).
REMOTE_LINKS = {"RemoteIssueLink", "RemoteWorkItemLink"}
# The Jira fields that the store keeps. The others (for example the
# "Development" summary of the linked pull requests, or the date of the last
# comment) hold the state at the time of the pull, after T.
JIRA_FIELDS = (
    "summary", "description", "environment", "issuetype", "status", "resolution", "priority", "project",
    "components", "fixVersions", "versions", "labels", "reporter", "assignee", "creator", "created",
    "updated", "resolutiondate", "parent", "subtasks", "issuelinks", "comment", "attachment",
)


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False))


def project_of(key):
    return key.split("-")[0]


class Freeze:
    def __init__(self, root, snapshot_t, jira_since=None, owner=OWNER, since=SINCE, sites=SITES, projects=("FLINK",), spaces=("FLINK",)):
        self.owner, self.since = owner, since
        self.sites, self.projects, self.spaces = sites, projects, spaces
        self.cloud = sites.get("jira", "").endswith(".atlassian.net")
        self.raw = root / "raw"
        self.store = root / "store"
        self.t_text = snapshot_t
        self.t = when(snapshot_t)
        self.jira_since = jira_since
        self.drops = collections.Counter()
        self.jira_key = re.compile(rf"\b(?:{'|'.join(projects)})-\d+\b") if projects else None
        # The Jira keys that the GitHub items of the store name.
        self.github_jira_keys = set()
        self.pages_kept = set()

    def before(self, value):
        return value is not None and when(value) <= self.t

    # Jira

    def jira(self):
        # The epic fields have an id of their own in each site.
        named = {f["name"]: f["id"] for f in json.loads((self.raw / "jira" / "fields.json").read_text())}
        self.epic_link, self.epic_name = named.get("Epic Link"), named.get("Epic Name")
        issues = {}
        paths = {path.stem: path for path in sorted((self.raw / "jira" / "issues").glob("*.json")) if project_of(path.stem) in self.projects}
        for path in paths.values():
            issue = json.loads(path.read_text())
            if not self.before(issue["fields"]["created"]):
                self.drops["jira: created after T"] += 1
                continue
            if any(item["field"] == "Key" for h in issue.get("changelog", {}).get("histories", []) if not self.before(h["created"]) for item in h["items"]):
                # Its key and its project at T were others.
                self.drops["jira: moved to another project after T"] += 1
                continue
            issues[issue["key"]] = issue
        categories = {}
        # The phrase of each link type and side ("relates to", "is blocked
        # by"), to restore a link that was removed after T from its changelog text.
        self.link_phrases = {}
        self.late_links = set()
        for issue in issues.values():
            status = issue["fields"]["status"]
            categories[status["name"]] = status.get("statusCategory")
            for link in issue["fields"].get("issuelinks") or []:
                kind = link["type"]
                self.link_phrases[kind["outward"]] = (kind, "outwardIssue")
                self.link_phrases[kind["inward"]] = (kind, "inwardIssue")
        frozen = {key: self.jira_issue(issue, categories) for key, issue in issues.items()}
        scope = self.jira_scope(frozen)
        # Jira numbers grow with time. An issue that the pull window does not
        # hold had no update after its start, so its state at T is the state
        # that the link shows; it was made before T when its number is at most
        # the last number made before T.
        last_before_t = collections.Counter()
        for key in frozen:
            last_before_t[project_of(key)] = max(last_before_t[project_of(key)], int(key.split("-")[1]))

        def at_t(key):
            if key in frozen:
                return "store"
            if key not in paths and int(key.split("-")[1]) <= last_before_t[project_of(key)]:
                return "old"
            return None

        github = self.github_kept
        pages = self.pages_kept
        for key, issue in frozen.items():
            if key not in scope:
                self.drops["jira: out of the scope"] += 1
                continue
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
                    link[side]["fields"]["summary"] = frozen[other["key"]]["fields"]["summary"]
                if where:
                    links.append(link)
                else:
                    self.drops["jira: link to an issue made after T"] += 1
            fields["issuelinks"] = links
            if self.cloud:
                self.cloud_parent(fields, frozen, at_t)
            remote = self.raw / "jira" / "remotelinks" / f"{key}.json"
            issue["remotelinks"] = []
            for item in json.loads(remote.read_text()) if remote.exists() else []:
                url = (item.get("object") or {}).get("url", "")
                if str(item.get("id")) in self.late_links:
                    self.drops["jira: remote link made after T"] += 1
                elif url.rstrip("/") in github or url in pages:
                    issue["remotelinks"].append({"id": item.get("id"), "object": {"url": url, "title": item["object"].get("title")}})
                else:
                    self.drops["jira: remote link to an item not in the store"] += 1
            write(self.store / "jira" / "issues" / project_of(key) / f"{key}.json", issue)
        write(self.store / "jira" / "fields.json", json.loads((self.raw / "jira" / "fields.json").read_text()))
        for name in self.projects:
            project = json.loads((self.raw / "jira" / f"project-{name}.json").read_text())
            # A version is in the project at T when an issue at T names it, or
            # when it was released by T; its release state is the state at T.
            used = {v["name"] for key, issue in frozen.items() if key in scope and project_of(key) == name for field in ("fixVersions", "versions") for v in issue["fields"][field] or []}
            project["versions"] = [self.version_at_t(v) for v in project.get("versions", []) if v["name"] in used or (v.get("released") and (v.get("releaseDate") or "9999") <= self.t_text[:10])]
            write(self.store / "jira" / "projects" / f"{name}.json", project)
        return len(scope)

    def cloud_parent(self, fields, frozen, at_t):
        """The parent of an issue of a Cloud site, with its state at T. Cloud keeps the epic of an issue in `parent` too.

        The published store of Flink keeps the parent of a sub-task as Jira gave it, so this is not for that store.
        """
        parent = fields["parent"]
        where = at_t(parent["key"]) if parent else None
        if where == "store":
            now = frozen[parent["key"]]
            parent = {"id": now["id"], "key": now["key"], "fields": {name: now["fields"][name] for name in ("summary", "status", "priority", "issuetype")}}
        elif parent and not where:
            parent = None
            self.drops["jira: parent made after T"] += 1
        fields["parent"] = parent
        if self.epic_link:
            fields[self.epic_link] = parent["key"] if parent and not (fields["issuetype"] or {}).get("subtask") else None

    def jira_scope(self, frozen):
        """The keys of the store: each issue updated since jira_since, and each older issue that one of them or a GitHub item links."""
        recent = {key for key, issue in frozen.items() if issue["fields"]["updated"][:10] >= self.jira_since}
        named = set(self.github_jira_keys)
        for key in recent:
            fields = frozen[key]["fields"]
            named.update((link.get("inwardIssue") or link.get("outwardIssue"))["key"] for link in fields.get("issuelinks") or [])
            named.update(sub["key"] for sub in fields.get("subtasks") or [])
            if fields.get("parent"):
                named.add(fields["parent"]["key"])
            if fields.get(self.epic_link):
                named.add(fields[self.epic_link])
            for text in (fields.get("summary"), fields.get("description"), *(c["body"] for c in fields["comment"]["comments"])):
                named.update(self.jira_key.findall(text or ""))
        linked = (named & frozen.keys()) - recent
        self.scope = {"updatedSince": self.jira_since, "updated": len(recent), "linked": len(linked)}
        return recent | linked

    def version_at_t(self, version):
        """A Jira version with its release state at T: a version released after T is not released."""
        version = dict(version)
        if version.get("released") and (version.get("releaseDate") or "9999") > self.t_text[:10]:
            version["released"] = False
            version.pop("userReleaseDate", None)
        return version

    def jira_issue(self, issue, categories):
        """The issue at T: the changelog after T is undone, newest first."""
        fields = {name: copy.deepcopy(issue["fields"].get(name)) for name in (*JIRA_FIELDS, self.epic_link, self.epic_name) if name}
        histories = sorted(issue.get("changelog", {}).get("histories", []), key=lambda h: when(h["created"]))
        later = [h for h in histories if not self.before(h["created"])]
        for history in reversed(later):
            for item in history["items"]:
                self.undo(fields, item, categories)
        kept = [h for h in histories if self.before(h["created"])]
        if self.cloud:
            # The published store of Flink has 20 remote links that people made after T.
            linked = lambda entries: {item["to"] for h in entries for item in h["items"] if item["field"] in REMOTE_LINKS and item.get("to")}
            self.late_links |= linked(later) - linked(kept)
        for field in ("fixVersions", "versions"):
            fields[field] = [self.version_at_t(v) for v in fields[field] or []]
        for field in ("components", "labels"):
            fields[field] = fields[field] or []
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
        # The vendor time of the last update stays when it is at or before T.
        # Else the last kept change, comment or comment edit gives it.
        if self.before(issue["fields"].get("updated")):
            fields["updated"] = issue["fields"]["updated"]
        else:
            times = [fields["created"], *(h["created"] for h in kept), *(c.get("updated") or c["created"] for c in comments)]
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
        elif name in ("IssueParentAssociation", "Parent", "Epic Link") and self.cloud:
            fields["parent"] = {"key": old_text} if old_text else None
        elif name == "Epic Link":
            fields[self.epic_link] = old_text
        elif name == "Link":
            links = fields["issuelinks"] or []
            if item.get("to"):
                links = [l for l in links if (l.get("inwardIssue") or l.get("outwardIssue") or {}).get("key") != item["to"]]
            match = re.fullmatch(r"This (?:work item|issue) (.+) (\S+-\d+)", old_text or "")
            if old and match and match.group(1) in self.link_phrases:
                kind, side = self.link_phrases[match.group(1)]
                links.append({"type": kind, side: {"key": old, "fields": {"summary": "", "status": None}}})
                self.drops["jira: link removed after T, restored"] += 1
            fields["issuelinks"] = links

    # GitHub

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

    def at_t(self, node, timeline, pull):
        """The state fields of a GitHub item at T: the timeline events after T are undone, newest first."""
        labels = [label["name"] for label in node["labels"]["nodes"]]
        assignees = [a["login"] for a in node["assignees"]["nodes"]]
        reviewers = [r["requestedReviewer"]["login"] for r in (node.get("reviewRequests") or {}).get("nodes", []) if (r.get("requestedReviewer") or {}).get("login")]
        if timeline is None and not self.before(node["updatedAt"]):
            # The state at T of an item that changed after T needs its timeline.
            raise SystemExit(f"{node['url']} changed after T and has no timeline: pull its timeline first (the step github-extra).")
        nodes = ((timeline or {}).get("after") or {}).get("nodes", [])
        events = sorted(
            (e for e in nodes if e.get("createdAt") and not self.before(e["createdAt"])),
            key=lambda e: when(e["createdAt"]),
        )
        # The code of a pull request changed after T when a commit or a force push came after T.
        pushed = [((e.get("commit") or {}).get("pushedDate") or (e.get("commit") or {}).get("committedDate")) for e in nodes if e["__typename"] == "PullRequestCommit"]
        code_changed = any(e["__typename"] == "HeadRefForcePushedEvent" for e in events) or any(at and not self.before(at) for at in pushed)

        def login(event, field):
            return (event.get(field) or {}).get("login")

        for event in reversed(events):
            kind = event["__typename"]
            name = (event.get("label") or {}).get("name")
            if kind == "LabeledEvent" and name in labels:
                labels.remove(name)
            elif kind == "UnlabeledEvent" and name and name not in labels:
                labels.append(name)
            elif kind == "AssignedEvent" and login(event, "assignee") in assignees:
                assignees.remove(login(event, "assignee"))
            elif kind == "UnassignedEvent" and login(event, "assignee") and login(event, "assignee") not in assignees:
                assignees.append(login(event, "assignee"))
            elif kind == "ReviewRequestedEvent" and login(event, "requestedReviewer") in reviewers:
                reviewers.remove(login(event, "requestedReviewer"))
            elif kind == "ReviewRequestRemovedEvent" and login(event, "requestedReviewer") and login(event, "requestedReviewer") not in reviewers:
                reviewers.append(login(event, "requestedReviewer"))
        first_state = next((e["__typename"] for e in events if e["__typename"] in ("ClosedEvent", "ReopenedEvent")), None)
        first_draft = next((e["__typename"] for e in events if e["__typename"] in ("ReadyForReviewEvent", "ConvertToDraftEvent")), None)
        closes = [e for e in ((timeline or {}).get("closes") or {}).get("nodes", []) if e.get("createdAt") and self.before(e["createdAt"])]
        if first_state == "ReopenedEvent":
            closed, closed_at = True, (closes[-1]["createdAt"] if closes else None)
            reason = (closes[-1].get("stateReason") if closes else None) or node.get("stateReason")
        elif first_state == "ClosedEvent":
            closed, closed_at, reason = False, None, None
        else:
            closed = node["closedAt"] is not None and self.before(node["closedAt"])
            closed_at, reason = (node["closedAt"], node.get("stateReason")) if closed else (None, None)
        draft = node.get("isDraft", False) if first_draft is None else first_draft == "ReadyForReviewEvent"
        return {
            "labels": labels,
            "assignees": assignees,
            "reviewers": reviewers,
            "draft": draft,
            "closed": closed,
            "closed_at": closed_at,
            "state_reason": (reason or "").lower() or None if closed and not pull else None,
            "code_changed": code_changed,
        }

    def rest_kept(self, items, made, what):
        """The REST items made at or before T and not edited after it."""
        kept = []
        for item in items:
            if not self.before(item.get(made)):
                self.drops[f"github: {what} after T"] += 1
            elif item.get("updated_at") and not self.before(item["updated_at"]):
                self.drops[f"github: {what} edited after T"] += 1
            elif item.get("state") == "PENDING":
                continue
            else:
                kept.append(item)
        return kept

    def github(self):
        count = 0
        # Each item made at or before T is in the store, so these are its URLs.
        self.github_kept = {node["url"] for _, _, node in github_nodes(self.raw, self.owner, self.since) if self.before(node["createdAt"])}
        status_names = {"ADDED": "added", "DELETED": "removed", "RENAMED": "renamed", "COPIED": "copied", "CHANGED": "changed"}
        for repo, kind, node in github_nodes(self.raw, self.owner, self.since):
            if not self.before(node["createdAt"]):
                self.drops["github: item after T"] += 1
                continue
            pull = kind == "pulls"
            base = self.raw / "github" / self.owner / repo
            extra_file, timeline_file = base / "extra" / f"{node['number']}.json", base / "timeline" / f"{node['number']}.json"
            extra = json.loads(extra_file.read_text()) if extra_file.exists() else None
            timeline = json.loads(timeline_file.read_text()) if timeline_file.exists() else None
            state = self.at_t(node, timeline, pull)
            body = node["body"]
            if node.get("lastEditedAt") and not self.before(node["lastEditedAt"]):
                self.drops["github: body edited after T, withheld"] += 1
                body = None
            if extra is not None:
                self.drops["github: full lists from REST"] += 1
                comments = self.rest_kept(extra["comments"], "created_at", "comment")
                comments = [{key: c.get(key) for key in ("id", "user", "body", "created_at", "updated_at", "html_url")} for c in comments]
                for c in comments:
                    c["user"] = {"login": (c["user"] or {}).get("login", "ghost"), "type": (c["user"] or {}).get("type", "User")}
            else:
                comments = [
                    {"id": c["databaseId"], "user": self.user(c["author"]), "body": c["body"], "created_at": c["createdAt"], "updated_at": c["createdAt"], "html_url": c["url"]}
                    for c in node["comments"]["nodes"]
                    if self.fresh(c, "comment")
                ]
            reviews, review_comments, files = [], [], []
            if pull and extra is not None:
                reviews = [
                    {"id": r["id"], "user": {"login": (r["user"] or {}).get("login", "ghost"), "type": (r["user"] or {}).get("type", "User")}, "state": r["state"], "body": r["body"], "submitted_at": r.get("submitted_at"), "html_url": r.get("html_url")}
                    for r in self.rest_kept(extra["reviews"], "submitted_at", "review")
                ]
                review_comments = [
                    {"id": c["id"], "pull_request_review_id": c.get("pull_request_review_id"), "in_reply_to_id": c.get("in_reply_to_id"), "user": {"login": (c["user"] or {}).get("login", "ghost"), "type": (c["user"] or {}).get("type", "User")}, "body": c["body"], "path": c["path"], "line": c.get("line"), "original_line": c.get("original_line"), "created_at": c["created_at"], "html_url": c.get("html_url")}
                    for c in self.rest_kept(extra["review_comments"], "created_at", "review comment")
                ]
                files = [{key: f.get(key) for key in ("filename", "status", "previous_filename", "additions", "deletions")} for f in extra["files"]]
            elif pull:
                for review in node["reviews"]["nodes"]:
                    for comment in review["comments"]["nodes"]:
                        if self.fresh(comment, "review comment"):
                            review_comments.append(
                                {"id": comment["databaseId"], "pull_request_review_id": review["databaseId"], "in_reply_to_id": (comment.get("replyTo") or {}).get("databaseId"), "user": self.user(comment["author"]), "body": comment["body"], "path": comment["path"], "line": comment["line"], "original_line": comment["originalLine"], "created_at": comment["createdAt"], "html_url": comment["url"]}
                            )
                    if review["state"] != "PENDING" and review.get("submittedAt") and self.fresh(review, "review"):
                        reviews.append({"id": review["databaseId"], "user": self.user(review["author"]), "state": review["state"], "body": review["body"], "submitted_at": review["submittedAt"], "html_url": review["url"]})
                files = [
                    {"filename": f["path"], "status": status_names.get(f["changeType"], "modified"), "previous_filename": None, "additions": f["additions"], "deletions": f["deletions"]}
                    for f in node["files"]["nodes"]
                ]
            merged = pull and node["merged"] and self.before(node["mergedAt"])
            times = [node["createdAt"], *(c["created_at"] for c in comments), *(r["submitted_at"] for r in reviews if r["submitted_at"]), *(c["created_at"] for c in review_comments)]
            if state["closed_at"]:
                times.append(state["closed_at"])
            html = node["url"]
            issue = {
                "id": node["databaseId"],
                "number": node["number"],
                "title": node["title"],
                "body": body,
                "state": "closed" if state["closed"] else "open",
                "state_reason": state["state_reason"],
                "user": self.user(node["author"]),
                "labels": [{"name": name} for name in state["labels"]],
                "assignees": [{"login": login} for login in state["assignees"]],
                "created_at": node["createdAt"],
                "updated_at": max(times, key=when),
                "closed_at": state["closed_at"],
                "html_url": html,
                "comments": len(comments),
            }
            record = {"issue": issue, "pull": None, "comments": comments, "reviews": [], "review_comments": [], "files": [], "ctxpipe": {"closedBy": []}}
            if pull:
                issue["pull_request"] = {"html_url": html, "merged_at": node["mergedAt"] if merged else None}
                # The files at T are not known when the pull request was open
                # at T and its code changed after it.
                changed_after = not state["closed"] and state["code_changed"]
                record["pull"] = {
                    "id": node["databaseId"],
                    "number": node["number"],
                    "state": issue["state"],
                    "merged": bool(merged),
                    "merged_at": node["mergedAt"] if merged else None,
                    "draft": state["draft"],
                    "base": {"ref": node["baseRefName"], "sha": node["baseRefOid"]},
                    "head": {"ref": node["headRefName"], "sha": None if changed_after else node["headRefOid"]},
                    "requested_reviewers": [{"login": login} for login in state["reviewers"]],
                    "html_url": html,
                }
                if changed_after:
                    self.drops["github: files of a pull request changed after T"] += 1
                else:
                    record["files"] = files
                record["reviews"] = reviews
                record["review_comments"] = review_comments
            elif state["closed"]:
                record["ctxpipe"]["closedBy"] = [n["url"] for n in node["closedByPullRequestsReferences"]["nodes"] if n["url"] in self.github_kept]
            write(self.store / "github" / self.owner / repo / f"{node['number']}.json", record)
            if self.jira_key:
                self.github_jira_keys.update(self.jira_key.findall(json.dumps(record, ensure_ascii=False)))
            count += 1
        return count

    # Confluence

    def confluence(self):
        pages = {}
        for path in sorted((self.raw / "confluence" / "pages").glob("*.json")):
            page = json.loads(path.read_text())
            if page["space"]["key"] not in self.spaces:
                continue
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
                # A historical version has its own content id in its links:
                # the page keeps its id and its web link.
                version.update(id=page["id"], status="current", _links=page["_links"])
                page = version
            pages[page["id"]] = page
        for page in pages.values():
            keep = ("id", "type", "status", "title", "space", "version", "history", "ancestors", "body", "metadata", "_links")
            page = {key: page.get(key) for key in keep}
            page["_links"] = {"webui": page["_links"]["webui"]}
            page["space"] = {"key": page["space"]["key"], "name": page["space"]["name"]}
            page["history"] = {"createdDate": page["history"]["createdDate"], "createdBy": page["history"]["createdBy"]}
            # A parent can be a folder of Cloud, or a page that the store leaves out.
            page["ancestors"] = [ancestor for ancestor in page["ancestors"] if ancestor["id"] in pages]
            write(self.store / "confluence" / "pages" / f"{page['id']}.json", page)
            self.pages_kept.add(f"{self.sites['confluence']}/pages/viewpage.action?pageId={page['id']}")
            self.pages_kept.add(f"{self.sites['confluence']}{page['_links']['webui']}")
        for key in self.spaces:
            space = json.loads((self.raw / "confluence" / f"space-{key}.json").read_text())
            home = space.get("homepage")
            write(self.store / "confluence" / "spaces" / f"{key}.json", {"key": space["key"], "name": space["name"], **({"homepage": {"id": home["id"], "title": home["title"]}} if home else {}), "description": space.get("description")})
        return len(pages)

    # Mail

    def mail(self):
        folder = self.raw / "mail" / "dev@flink.apache.org"
        out = self.store / "mail" / "dev@flink.apache.org"
        messages = {}
        for path in sorted((folder / "messages").glob("*.json")):
            message = json.loads(path.read_text())
            # The pull keeps only human mail; an automatic notice is left out here too.
            if "id" not in message or is_automatic(message):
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
        # GitHub and Confluence first: the Jira remote links keep only their items.
        counts = {"github": self.github(), "confluence": self.confluence()}
        counts["jira"] = self.jira()
        counts["mail"] = self.mail()
        repos = json.loads((self.raw / "repos.json").read_text())
        write(self.store / "repos.json", repos)
        write(self.store / "manifest.json", {
            "org": "flink",
            "about": "the Apache Flink open-source project (a stream processing framework)",
            "snapshotT": self.t_text,
            "builtAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "sites": SITES,
            "jira": {"projects": ["FLINK"], "scope": self.scope},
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
    # 18 months before T: the pull window of the GitHub items and the mail.
    parser.add_argument("--jira-since", default="2025-03-15")
    args = parser.parse_args()
    freeze = Freeze(args.root, args.snapshot_t, args.jira_since)
    print(json.dumps({"counts": freeze.run(), "drops": dict(sorted(freeze.drops.items()))}, indent=1))


if __name__ == "__main__":
    main()
