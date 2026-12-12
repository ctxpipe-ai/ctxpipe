"""Check the vendor-JSON store of an org twin (ADR-075, revision 2026-12-02).

The store is the contract between the freeze step of each org and the
readers: the mocks of the arm `tools` and the converters into the ctxpipe
mirror shapes (RUNNER.md, "The vendor-JSON store"). This script checks the
required fields, the forms of the keys and ids, and that no item, comment,
version or message is after T. It prints the counts and each problem, and
exits 1 when it finds a problem.

  python store_check.py ~/.cache/ctxpipe-bench/<org>/store
"""

import argparse
import datetime
import json
import re
import sys
from pathlib import Path

JIRA_KEY = re.compile(r"^[A-Z][A-Z0-9]{0,9}-\d+$")


def when(value):
    """A datetime of an ISO time (`Z`, an offset, or the Jira form `+0000`), or of epoch seconds."""
    if isinstance(value, (int, float)):
        return datetime.datetime.fromtimestamp(value, datetime.timezone.utc)
    text = value.replace("Z", "+00:00")
    text = re.sub(r"([+-]\d\d)(\d\d)$", r"\1:\2", text)
    return datetime.datetime.fromisoformat(text)


class Check:
    def __init__(self, store):
        self.store = store
        self.problems = []
        self.counts = {}
        manifest = json.loads((store / "manifest.json").read_text())
        for key in ("org", "about", "snapshotT", "sites"):
            if key not in manifest:
                self.problem("manifest.json", f"no `{key}`")
        self.manifest = manifest
        self.t = when(manifest["snapshotT"])

    def problem(self, path, text):
        self.problems.append(f"{path}: {text}")

    def after_t(self, path, what, value):
        if value is not None and when(value) > self.t:
            self.problem(path, f"{what} {value} is after T")

    def need(self, path, obj, fields, what):
        for field in fields:
            if field not in obj:
                self.problem(path, f"{what} has no `{field}`")

    def repos(self):
        path = self.store / "repos.json"
        if not path.exists():
            return
        for repo in json.loads(path.read_text()):
            self.need("repos.json", repo, ("fullName", "url", "commit", "defaultBranch"), "a repository")
            if not re.fullmatch(r"[0-9a-f]{40}", repo.get("commit", "")):
                self.problem("repos.json", f"{repo.get('fullName')}: commit is not a full SHA")
        self.counts["repos"] = len(json.loads(path.read_text()))

    def github(self):
        files = sorted((self.store / "github").glob("*/*/*.json"))
        for path in files:
            rel = path.relative_to(self.store)
            record = json.loads(path.read_text())
            self.need(rel, record, ("issue", "pull", "comments", "reviews", "review_comments", "files"), "the record")
            issue = record.get("issue") or {}
            self.need(rel, issue, ("id", "number", "title", "body", "state", "user", "labels", "created_at", "updated_at", "closed_at", "html_url"), "`issue`")
            if str(issue.get("number")) != path.stem:
                self.problem(rel, "the file name is not the issue number")
            self.after_t(rel, "created_at", issue.get("created_at"))
            self.after_t(rel, "updated_at", issue.get("updated_at"))
            self.after_t(rel, "closed_at", issue.get("closed_at"))
            pull = record.get("pull")
            if pull is not None:
                self.need(rel, pull, ("number", "state", "merged", "merged_at", "draft", "base", "head", "html_url"), "`pull`")
                self.after_t(rel, "merged_at", pull.get("merged_at"))
                if "pull_request" not in issue:
                    self.problem(rel, "a pull request whose issue has no `pull_request`")
            for comment in record.get("comments", []):
                self.need(rel, comment, ("id", "user", "body", "created_at"), "a comment")
                self.after_t(rel, "a comment", comment.get("created_at"))
                self.after_t(rel, "an edit of a comment", comment.get("updated_at"))
            for review in record.get("reviews", []):
                self.need(rel, review, ("id", "user", "state", "body", "submitted_at"), "a review")
                self.after_t(rel, "a review", review.get("submitted_at"))
                self.after_t(rel, "an edit of a review", review.get("updated_at"))
            for comment in record.get("review_comments", []):
                self.need(rel, comment, ("id", "user", "body", "path", "created_at"), "a review comment")
                self.after_t(rel, "a review comment", comment.get("created_at"))
                self.after_t(rel, "an edit of a review comment", comment.get("updated_at"))
        self.counts["github"] = len(files)

    def jira(self):
        ids = {}
        files = sorted((self.store / "jira" / "issues").glob("*/*.json"))
        fields_file = self.store / "jira" / "fields.json"
        if not fields_file.exists():
            self.problem(fields_file.relative_to(self.store), "a store with Jira needs jira/fields.json (store spec v2)")
        names = {f["name"]: f["id"] for f in json.loads(fields_file.read_text())} if fields_file.exists() else {}
        epic_field = names.get("Epic Link")
        for path in files:
            rel = path.relative_to(self.store)
            issue = json.loads(path.read_text())
            key = issue.get("key", "")
            if not JIRA_KEY.match(key):
                self.problem(rel, f"key {key!r} is not of the form ABC-123")
            if path.stem != key or path.parent.name != key.split("-")[0]:
                self.problem(rel, "the path is not jira/issues/<KEY>/<KEY>-<n>.json")
            if not str(issue.get("id", "")).isdigit():
                self.problem(rel, "id is not a numeric string")
            elif issue["id"] in ids:
                self.problem(rel, f"id {issue['id']} is also the id of {ids[issue['id']]}")
            ids[issue.get("id")] = key
            fields = issue.get("fields", {})
            self.need(rel, fields, ("summary", "description", "issuetype", "status", "resolution", "priority", "project", "components", "fixVersions", "versions", "labels", "reporter", "assignee", "created", "updated", "resolutiondate", "subtasks", "issuelinks", "comment"), "`fields`")
            if epic_field and epic_field not in fields:
                self.problem(rel, f"`fields` has no epic link field {epic_field}")
            for name in ("created", "updated", "resolutiondate"):
                self.after_t(rel, name, fields.get(name))
            for comment in (fields.get("comment") or {}).get("comments", []):
                self.need(rel, comment, ("id", "author", "body", "created", "updated"), "a comment")
                self.after_t(rel, "a comment", comment.get("created"))
                self.after_t(rel, "an edit of a comment", comment.get("updated"))
            for history in (issue.get("changelog") or {}).get("histories", []):
                self.after_t(rel, "a changelog entry", history.get("created"))
            if "remotelinks" not in issue:
                self.problem(rel, "no `remotelinks`")
        self.counts["jira"] = len(files)

    def confluence(self):
        titles = {}
        files = sorted((self.store / "confluence" / "pages").glob("*.json"))
        ids = {path.stem for path in files}
        for path in files:
            rel = path.relative_to(self.store)
            page = json.loads(path.read_text())
            if not str(page.get("id", "")).isdigit() or page.get("id") != path.stem:
                self.problem(rel, "id is not numeric, or is not the file name")
            self.need(rel, page, ("type", "status", "title", "space", "version", "history", "ancestors", "body", "_links"), "the page")
            body = (page.get("body") or {}).get("storage") or {}
            if "value" not in body:
                self.problem(rel, "no body.storage.value")
            self.after_t(rel, "version.when", (page.get("version") or {}).get("when"))
            self.after_t(rel, "history.createdDate", (page.get("history") or {}).get("createdDate"))
            space = (page.get("space") or {}).get("key")
            title = (space, page.get("title"))
            if title in titles:
                self.problem(rel, f"the title {page.get('title')!r} is also the title of page {titles[title]}")
            titles[title] = page.get("id")
            for ancestor in page.get("ancestors", []):
                if ancestor.get("id") not in ids:
                    self.problem(rel, f"ancestor {ancestor.get('id')} is not in the store")
        self.counts["confluence"] = len(files)

    def mail(self):
        total = 0
        for folder in sorted((self.store / "mail").glob("*")):
            files = sorted((folder / "messages").glob("*.json"))
            mids = {path.stem for path in files}
            for path in files:
                rel = path.relative_to(self.store)
                message = json.loads(path.read_text())
                self.need(rel, message, ("id", "message-id", "in-reply-to", "subject", "from", "epoch", "body"), "the message")
                self.after_t(rel, "epoch", int(message.get("epoch", 0)))
            threads = json.loads((folder / "threads.json").read_text()) if (folder / "threads.json").exists() else None
            if threads is None:
                self.problem(folder.relative_to(self.store), "no threads.json")
            else:
                seen = set()

                def walk(node):
                    seen.add(node["tid"])
                    for child in node.get("children", []):
                        walk(child)

                for node in threads:
                    walk(node)
                for missing in sorted(seen - mids)[:5]:
                    self.problem(folder.relative_to(self.store), f"threads.json names {missing}, which has no message file")
                if mids - seen:
                    self.problem(folder.relative_to(self.store), f"{len(mids - seen)} messages are in no thread")
            total += len(files)
        self.counts["mail"] = total

    def run(self):
        self.repos()
        if (self.store / "github").exists():
            self.github()
        if (self.store / "jira").exists():
            self.jira()
        if (self.store / "confluence").exists():
            self.confluence()
        if (self.store / "mail").exists():
            self.mail()
        return self


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("store", type=Path)
    parser.add_argument("--max-problems", type=int, default=50)
    args = parser.parse_args()
    check = Check(args.store).run()
    print(json.dumps({"org": check.manifest.get("org"), "snapshotT": check.manifest.get("snapshotT"), "counts": check.counts, "problems": len(check.problems)}))
    for line in check.problems[: args.max_problems]:
        print(line)
    sys.exit(1 if check.problems else 0)


if __name__ == "__main__":
    main()
