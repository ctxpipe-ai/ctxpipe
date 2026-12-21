"""Write the store of the GitLab twin from the view at T (CTX-1912).

`mine_gitlab.py freeze` writes the GitLab view at T to DIR/raw/frozen. This
script translates it into the vendor shapes of the store spec
(RUNNER.md, "The vendor-JSON store", which comes with the Flink twin), so the mocks and the
converters of the shared layer read GitLab data as they read Flink data:

- the issues, tasks and incidents of each project, and the epics of the group,
  become Jira issues (one Jira project for each GitLab project, the GitLab iid
  as the issue number: `gitaly#123` is `GITALY-123`);
- the merge requests become GitHub pull requests (`charts/gitlab!45` is
  `gitlab-org/charts-gitlab#45`);
- the handbook design documents, and each other handbook page that an item
  links, become Confluence pages of one space.

Each cross-reference (`#1`, `!2`, `&3`, a path form, a gitlab.com URL, a
handbook URL) is rewritten to the form of the target system. A reference to
something outside the store stays as written. Markdown becomes Jira wiki
markup and Confluence storage XHTML through pandoc.

  python3 translate_gitlab.py --scope gitlab-scope.json --dir DIR --handbook CLONE
"""

import argparse
import collections
import hashlib
import json
import re
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path

import gitlab_refs
from mine_gitlab import home_of, in_group, label_change, login, notes_of, ref_kind, widget_of

JIRA = "https://jira.gitlab-twin.example"
WIKI = "https://wiki.gitlab-twin.example"
GITHUB = "https://github.com"
SPACE = "HB"
EPIC_KEY = "EPIC"
EPIC_LINK = "customfield_10100"
EPIC_NAME = "customfield_10101"
BOT = re.compile(r"(^|[-_])bot($|[-_\d])|^project_\d+_bot|^group_\d+_bot|^GitLabDuo$|^duo-|^gitlab-dependency|renovate", re.I)
DESIGN_DOCS = "content/handbook/engineering/architecture/design-documents"

# GitLab type labels and priority labels to the Jira names.
TYPES = {"type::bug": "Bug", "type::feature": "New Feature", "type::maintenance": "Improvement"}
PRIORITIES = {"priority::1": "Critical", "priority::2": "Major", "priority::3": "Minor", "priority::4": "Trivial"}
IN_PROGRESS = ("workflow::in dev", "workflow::in review", "workflow::verification", "workflow::ready for review")


def epic_jira_keys(root, groups):
    """The Jira project key of the epics of each group: the root group is
    `EPIC`, a subgroup `E` + its last path segment (`gitlab-org/build`: `EBUILD`)."""
    keys = {}
    for group in groups:
        if group == root:
            key = EPIC_KEY
        else:
            key = "E" + re.sub(r"[^A-Z0-9]", "", group.rsplit("/", 1)[-1].upper())[:9]
        base, n = key, 2
        while key in keys.values():
            key, n = f"{base[: 10 - len(str(n))]}{n}", n + 1
        keys[group] = key
    return keys


def jira_time(iso):
    if not iso:
        return None
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).strftime("%Y-%m-%dT%H:%M:%S.000+0000")


def numeric_id(gid):
    return gid.rsplit("/", 1)[1]


def user(username):
    return {"login": username, "type": "Bot" if BOT.search(username) else "User"}


def jira_user(username):
    return {"name": username, "key": username, "displayName": username} if username else None


class Store:
    def __init__(self, scope, base, handbook):
        self.base = Path(base)
        self.frozen = self.base / "raw" / "frozen"
        self.out = self.base / "store"
        self.handbook = Path(handbook).resolve()
        self.T = scope["T"]
        self.projects = {p["path"]: p for p in scope["projects"]}
        self.epic_group = scope["epic_group"]
        self.counts = collections.Counter()
        self.items = {}  # (kind, path, iid) -> frozen item
        for path in sorted(self.frozen.glob("*/*/*.json")):
            kind = path.parent.parent.name
            item = json.loads(path.read_text())
            home = home_of(item)
            kind = ref_kind(kind)
            in_scope = in_group(home, self.epic_group) if kind == "epic" else home in self.projects
            if item.get("confidential"):
                # The freeze leaves them out; a frozen file of another run must not bring one back.
                self.counts["confidential items (left out)"] += 1
                continue
            if not in_scope:
                self.counts["items outside the scope (left out)"] += 1
                continue
            self.items[(kind, home, int(item["iid"]))] = item
        # Each group with epics has its own number space, so its own Jira project.
        self.epic_keys = epic_jira_keys(self.epic_group, sorted({path for kind, path, _ in self.items if kind == "epic"}))
        names_file = self.base / "labels.json"
        self.label_names = json.loads(names_file.read_text()) if names_file.exists() else {}
        self.pages = {}  # handbook page path (no suffix) -> file at T
        # After the items are written, the page set is fixed: a link from a
        # page to a page outside the set stays as written.
        self.pages_fixed = False
        # The redirects of the handbook site at T: (old prefix, new prefix, splat).
        self.redirects = []
        rules = subprocess.run(["git", "-C", str(self.handbook), "show", "HEAD:layouts/index.redirects"], capture_output=True, text=True).stdout
        for line in rules.splitlines():
            match = re.match(r"^/handbook/(\S*?)(\*?) /handbook/(\S*?)(:splat)? 30\d", line)
            if match and match.group(1):
                self.redirects.append((match.group(1).strip("/"), match.group(3).strip("/"), bool(match.group(2))))

    # -- names of the target system ------------------------------------
    def github_repo(self, path):
        return self.projects[path]["github"]

    def jira_key(self, key):
        kind, path, number = key
        if kind == "epic":
            return f"{self.epic_keys[path]}-{number}"
        return f"{self.projects[path]['jira']}-{number}"

    def page_id(self, page):
        return str(int(hashlib.sha256(page.encode()).hexdigest()[:12], 16) % 10**10).rjust(10, "1")

    def target(self, form, key, home):
        """The rewritten text of one reference, or None to keep it as written."""
        kind, path, number = key
        if kind == "handbook":
            page = self.page_of(path)
            if not page:
                return None
            return f"{WIKI}/pages/viewpage.action?pageId={self.page_id(page)}"
        if (kind, path, number) not in self.items:
            return None
        if kind == "mr":
            repo = self.github_repo(path)
            if form == "url":
                return f"{GITHUB}/{repo}/pull/{number}"
            if path == home:
                return f"#{number}"
            return f"{repo}#{number}"
        jira_key = self.jira_key(key)
        return f"{JIRA}/browse/{jira_key}" if form == "url" else jira_key

    def rewrite(self, text, home, is_group=False, mr_home=None):
        """Rewrite each reference of a Markdown text. `mr_home` is the
        project of a merge request body: `#N` there is a pull request."""
        if not text:
            return text
        parts, last = [], 0
        for form, key, start, end in gitlab_refs.refs(text, home, is_group):
            new = self.target(form, key, mr_home)
            self.counts[f"references {form} {key[0]}: {'rewritten' if new else 'kept (outside the store)'}"] += 1
            if new is None:
                continue
            parts.append(text[last:start])
            parts.append(new)
            last = end
        parts.append(text[last:])
        text = "".join(parts)
        # Code links of the scoped repositories.
        for path, project in self.projects.items():
            text = re.sub(
                rf"https?://gitlab\.com/{re.escape(path)}/-/(commit|blob|tree)/",
                lambda m: f"{GITHUB}/{project['github']}/{m.group(1)}/",
                text,
            )
        return text

    # -- handbook ---------------------------------------------------------
    def page_of(self, page, hops=0):
        """The handbook file at T of a handbook URL path (after the site redirects), or None."""
        page = re.sub(r"\.html$", "", page.strip("/"))
        if page in self.pages:
            return page
        if self.pages_fixed:
            return None
        root = (self.handbook / "content" / "handbook").resolve()
        for candidate in (f"{page}.md", f"{page}/_index.md", f"{page}/index.md"):
            path = (root / candidate).resolve()
            # A URL of an item text (`../../x`) must not reach a file outside the handbook pages.
            if path.is_relative_to(root) and path.is_file():
                self.pages[page] = path
                return page
        for old, new, splat in self.redirects if hops < 3 else []:
            if page == old or (splat and page.startswith(old + "/")):
                return self.page_of(new + page[len(old) :], hops + 1)
        return None


def pandoc(texts, to):
    """Convert many Markdown texts in one pandoc call."""
    out = []
    for start in range(0, len(texts), 400):
        batch = texts[start : start + 400]
        marks = [f"SPLITMARK{start + i:09d}" for i in range(len(batch))]
        source = "\n\n".join(f"{m}\n\n{clean_markdown(t or '')}" for m, t in zip(marks, batch))
        result = subprocess.run(["pandoc", "-f", "gfm", "-t", to, "--wrap=none"], input=source, capture_output=True, text=True, check=True).stdout
        pieces = re.split(r"(?:<p>)?SPLITMARK\d{9}(?:</p>)?\n?", result)[1:]
        out += [re.sub(r"\{anchor:[^}]*\}", "", p).strip() for p in pieces]
    return out


def clean_markdown(text):
    # pandoc drops raw HTML blocks with their text in Jira output: keep the text.
    text = re.sub(r"</?(details|summary|div|span|p|br|sup|sub)\b[^>]*>", "\n", text)
    return re.sub(r"\[\[_TOC_\]\]", "", text)


def action(note):
    return (note.get("systemNoteMetadata") or {}).get("action")


def milestone_at(item, current):
    """The milestone at T: the last milestone note at or before T when one changed it after T."""
    if "milestone_changed_after_T" not in item["twin"]["flags"]:
        return current
    last = None
    for discussion in notes_of(item)["nodes"]:
        for note in discussion["notes"]["nodes"]:
            if action(note) == "milestone":
                match = re.search(r'%"([^"]+)"', note["body"]) or re.search(r"%(\S+)", note["body"])
                last = None if note["body"].startswith("removed") else (match.group(1) if match else None)
    return last


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--scope", required=True)
    parser.add_argument("--dir", required=True)
    parser.add_argument("--handbook", required=True, help="the handbook checkout at T")
    args = parser.parse_args()
    scope = json.loads(Path(args.scope).read_text())
    store = Store(scope, args.dir, args.handbook)
    if store.out.exists():
        shutil.rmtree(store.out)
    write_jira(store)
    write_github(store)
    write_confluence(store)
    write_manifest(store, scope)
    (store.base / "notes").mkdir(exist_ok=True)
    (store.base / "notes" / "translate-report.json").write_text(json.dumps(dict(sorted(store.counts.items())), indent=1))
    print(json.dumps(dict(sorted(store.counts.items())), indent=1))


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=1, ensure_ascii=False))


# -- Jira ----------------------------------------------------------------
def write_jira(store):
    work_items = [(key, item) for key, item in store.items.items() if key[0] in ("issue", "epic")]
    # One pandoc pass for each body and each comment.
    bodies, slots = [], []
    for key, item in work_items:
        is_group = key[0] == "epic"
        bodies.append(store.rewrite((widget_of(item, "DESCRIPTION") or {}).get("description"), key[1], is_group))
        slots.append((key, None))
        for discussion in notes_of(item)["nodes"]:
            for note in discussion["notes"]["nodes"]:
                if not note["system"]:
                    bodies.append(store.rewrite(note["body"], key[1], is_group))
                    slots.append((key, note["id"]))
    converted = dict(zip(slots, pandoc(bodies, "jira")))
    by_key = dict(work_items)
    versions = collections.defaultdict(dict)
    components = collections.defaultdict(set)
    for key, item in work_items:
        issue = jira_issue(store, key, item, converted, by_key)
        project = issue["fields"]["project"]["key"]
        for version in issue["fields"]["fixVersions"]:
            versions[project][version["name"]] = version
        components[project].update(c["name"] for c in issue["fields"]["components"])
        write_json(store.out / "jira" / "issues" / project / f"{issue['key']}.json", issue)
        store.counts[f"jira issues {project}"] += 1
    projects = [(key, group) for group, key in store.epic_keys.items()] + [(p["jira"], p["path"]) for p in store.projects.values()]
    epic_projects = set(store.epic_keys.values())
    for number, (key, name) in enumerate(projects, 10000):
        write_json(
            store.out / "jira" / "projects" / f"{key}.json",
            {
                "id": str(number),
                "key": key,
                "name": name,
                "description": f"The epics of the gitlab.com group {name}" if key in epic_projects else f"The issues of gitlab.com/{name}",
                "lead": None,
                "components": [{"id": str(i), "name": c} for i, c in enumerate(sorted(components[key]), 1)],
                "versions": sorted(versions[key].values(), key=lambda v: v["name"]),
                "issueTypes": [{"id": str(i), "name": n, "subtask": n == "Sub-task"} for i, n in enumerate(["Bug", "Improvement", "New Feature", "Task", "Sub-task", "Epic"], 1)],
            },
        )
    write_json(
        store.out / "jira" / "fields.json",
        [
            {"id": EPIC_LINK, "name": "Epic Link", "custom": True, "schema": {"type": "any", "custom": "com.pyxis.greenhopper.jira:gh-epic-link"}},
            {"id": EPIC_NAME, "name": "Epic Name", "custom": True, "schema": {"type": "string", "custom": "com.pyxis.greenhopper.jira:gh-epic-label"}},
        ],
    )


def jira_issue(store, key, item, converted, by_key):
    kind, path, number = key
    labels = [label["title"] for label in (widget_of(item, "LABELS") or {}).get("labels", {}).get("nodes", [])]
    type_name = item["workItemType"]["name"]
    parent = (widget_of(item, "HIERARCHY") or {}).get("parent")
    if type_name == "Epic":
        issuetype = "Epic"
    elif type_name == "Task" and parent and parent["workItemType"]["name"] != "Epic":
        issuetype = "Sub-task"
    elif type_name == "Incident":
        issuetype = "Bug"
    else:
        issuetype = next((TYPES[l] for l in labels if l in TYPES), "Task")
    closed = item["state"] == "CLOSED"
    if closed:
        status = {"name": "Closed", "statusCategory": {"key": "done"}}
    elif any(l in IN_PROGRESS for l in labels):
        status = {"name": "In Progress", "statusCategory": {"key": "indeterminate"}}
    else:
        status = {"name": "Open", "statusCategory": {"key": "new"}}
    milestone = milestone_at(item, ((widget_of(item, "MILESTONE") or {}).get("milestone") or {}).get("title"))
    jira_key = store.jira_key(key)
    project_key = jira_key.rsplit("-", 1)[0]
    assignees = [a["username"] for a in (widget_of(item, "ASSIGNEES") or {}).get("assignees", {}).get("nodes", [])]
    comments = []
    for discussion in notes_of(item)["nodes"]:
        for note in discussion["notes"]["nodes"]:
            if note["system"]:
                continue
            comments.append(
                {
                    "id": numeric_id(note["id"]),
                    "author": jira_user(login(note)),
                    "body": converted[(key, note["id"])],
                    "created": jira_time(note["createdAt"]),
                    "updated": jira_time(note["createdAt"]),
                }
            )
    fields = {
        "summary": item["title"],
        "description": converted[(key, None)] or None,
        "issuetype": {"name": issuetype, "subtask": issuetype == "Sub-task"},
        "status": status,
        "resolution": {"name": "Done"} if closed else None,
        "priority": next(({"name": PRIORITIES[l]} for l in labels if l in PRIORITIES), None),
        "project": {"key": project_key, "name": path},
        "components": [{"name": l.split("::", 1)[1]} for l in labels if l.startswith("group::")],
        "fixVersions": [{"name": milestone, "released": False, "releaseDate": None}] if milestone else [],
        "versions": [],
        "labels": [l.replace(" ", "_") for l in labels],
        "reporter": jira_user(login(item)),
        "creator": jira_user(login(item)),
        "assignee": jira_user(assignees[0]) if assignees else None,
        "created": jira_time(item["createdAt"]),
        "updated": jira_time(item["updatedAt"]),
        "resolutiondate": jira_time(item.get("closedAt")) if closed else None,
        "subtasks": [],
        "issuelinks": [],
        "comment": {"comments": comments, "total": len(comments), "maxResults": len(comments), "startAt": 0},
        EPIC_LINK: None,
    }
    if issuetype == "Epic":
        fields[EPIC_NAME] = item["title"]
    # The hierarchy: an epic parent is the epic link; another parent is the parent of a sub-task.
    if parent:
        parent_key = key_of_url(store, parent["webUrl"])
        if parent_key in by_key:
            if parent["workItemType"]["name"] == "Epic" and issuetype != "Epic":
                fields[EPIC_LINK] = store.jira_key(parent_key)
            elif issuetype == "Sub-task":
                fields["parent"] = {"key": store.jira_key(parent_key)}
            else:
                fields["issuelinks"].append(link(store, "Hierarchy", "is child of", "is parent of", parent_key, by_key, outward=False))
    for child in (widget_of(item, "HIERARCHY") or {}).get("children", {}).get("nodes", []):
        child_key = key_of_url(store, child["webUrl"])
        if child_key not in by_key:
            continue
        child_item = by_key[child_key]
        if child["workItemType"]["name"] == "Task" and issuetype != "Epic":
            fields["subtasks"].append({"key": store.jira_key(child_key), "fields": {"summary": child_item["title"], "status": {"name": "Closed" if child_item["state"] == "CLOSED" else "Open"}, "issuetype": {"name": "Sub-task", "subtask": True}}})
        elif issuetype == "Epic" and child["workItemType"]["name"] == "Epic":
            fields["issuelinks"].append(link(store, "Hierarchy", "is child of", "is parent of", child_key, by_key, outward=True))
    for linked in (widget_of(item, "LINKED_ITEMS") or {}).get("linkedItems", {}).get("nodes", []):
        other = key_of_url(store, linked["workItem"]["webUrl"])
        if other not in by_key:
            continue
        # A blocked item holds its blocker as the inward issue.
        name, inward, outward_text = ("Blocks", "is blocked by", "blocks") if linked["linkType"] in ("blocks", "is_blocked_by") else ("Relates", "relates to", "relates to")
        fields["issuelinks"].append(link(store, name, inward, outward_text, other, by_key, outward=linked["linkType"] != "is_blocked_by"))
    return {
        "id": numeric_id(item["id"]),
        "key": jira_key,
        "self": f"{JIRA}/rest/api/2/issue/{numeric_id(item['id'])}",
        "fields": fields,
        "changelog": {"histories": changelog(item, store.label_names)},
        "remotelinks": remotelinks(store, key, item),
    }


def key_of_url(store, url):
    found = gitlab_refs.refs(url, store.epic_group)
    return found[0][1] if found else None


def link(store, name, inward, outward_text, other, by_key, outward=True):
    """A Jira issue link to `other`, which is the outward issue when `outward` is true."""
    other_item = by_key[other]
    target = {"key": store.jira_key(other), "fields": {"summary": other_item["title"], "status": {"name": "Closed" if other_item["state"] == "CLOSED" else "Open"}}}
    entry = {"type": {"name": name, "inward": inward, "outward": outward_text}}
    entry["outwardIssue" if outward else "inwardIssue"] = target
    return entry


def changelog(item, names):
    """The status and label changes at or before T, as Jira history entries.
    A label entry holds the label set before and after the change, as Jira does."""
    histories = []
    entries = []
    for discussion in notes_of(item)["nodes"]:
        for note in discussion["notes"]["nodes"]:
            if action(note) in ("closed", "opened", "label"):
                entries.append(note)
    entries.sort(key=lambda n: n["createdAt"])
    # The label set at T, undone change by change back to the first change.
    labels = set(l["title"].replace(" ", "_") for l in ((widget_of(item, "LABELS") or {}).get("labels") or {}).get("nodes", []))
    sets = {}
    for note in reversed(entries):
        if action(note) != "label":
            continue
        # A Jira label has no space.
        added, removed = ({label.replace(" ", "_") for label in titles} for titles in label_change(note["body"], names))
        after = sorted(labels)
        labels = (labels - added) | removed
        sets[note["id"]] = (sorted(labels), after)
    for note in entries:
        if action(note) == "label":
            before, after = sets[note["id"]]
            entry = {"field": "labels", "fieldtype": "jira", "from": None, "fromString": " ".join(before), "to": None, "toString": " ".join(after)}
        else:
            to = "Closed" if action(note) == "closed" else "Reopened"
            entry = {"field": "status", "fieldtype": "jira", "from": None, "fromString": None, "to": None, "toString": to}
        histories.append({"id": numeric_id(note["id"]), "author": jira_user(login(note)), "created": jira_time(note["createdAt"]), "items": [entry]})
    return histories


def remotelinks(store, key, item):
    """The merge requests that mention the issue, as Jira remote links (the dev panel of a GitHub integration)."""
    links, seen = [], set()
    for discussion in notes_of(item)["nodes"]:
        for note in discussion["notes"]["nodes"]:
            if action(note) != "cross_reference":
                continue
            for form, ref, *_ in gitlab_refs.refs(note["body"], key[1], key[0] == "epic"):
                if ref[0] == "mr" and ref in store.items and ref not in seen:
                    seen.add(ref)
                    repo = store.github_repo(ref[1])
                    url = f"{GITHUB}/{repo}/pull/{ref[2]}"
                    links.append({"id": len(links) + 1, "object": {"url": url, "title": f"{repo}#{ref[2]}: {store.items[ref]['title']}"}})
    return links


# -- GitHub --------------------------------------------------------------
def write_github(store):
    mrs = [(key, item) for key, item in store.items.items() if key[0] == "mr"]
    for key, item in mrs:
        path, number = key[1], key[2]
        repo = store.github_repo(path)
        html_url = f"{GITHUB}/{repo}/pull/{number}"
        merged = item["state"] == "merged"
        closed_at = item.get("mergedAt") if merged else (item.get("closedAt") if item["state"] == "closed" else None)
        comments, reviews, review_comments, unapprovals = [], [], [], []
        for discussion in notes_of(item)["nodes"]:
            first = None
            for note in discussion["notes"]["nodes"]:
                kind = action(note)
                author = user(login(note))
                if note["system"]:
                    if kind in ("approved", "requested_changes"):
                        reviews.append({"id": int(numeric_id(note["id"])), "user": author, "state": "APPROVED" if kind == "approved" else "CHANGES_REQUESTED", "body": "", "submitted_at": note["createdAt"]})
                    elif kind == "unapproved":
                        unapprovals.append((note["createdAt"], author))
                    continue
                body = store.rewrite(note["body"], path, mr_home=path)
                note_id = int(numeric_id(note["id"]))
                if note.get("position"):
                    if first is None:
                        first = note_id
                        reviews.append({"id": note_id, "user": author, "state": "COMMENTED", "body": "", "submitted_at": note["createdAt"]})
                    position = note["position"]
                    review_comments.append(
                        {
                            "id": note_id,
                            "pull_request_review_id": first,
                            "in_reply_to_id": None if first == note_id else first,
                            "user": author,
                            "body": body,
                            "path": position.get("newPath") or position.get("filePath") or position.get("oldPath"),
                            "line": position.get("newLine"),
                            "original_line": position.get("newLine") or position.get("oldLine"),
                            "created_at": note["createdAt"],
                        }
                    )
                elif first is not None:
                    # A reply in a diff thread.
                    review_comments.append({"id": note_id, "pull_request_review_id": first, "in_reply_to_id": first, "user": author, "body": body, "path": review_comments[-1]["path"], "line": review_comments[-1]["line"], "original_line": review_comments[-1]["original_line"], "created_at": note["createdAt"]})
                else:
                    comments.append({"id": note_id, "user": author, "body": body, "created_at": note["createdAt"], "updated_at": note["createdAt"], "html_url": f"{html_url}#issuecomment-{note_id}"})
        # A withdrawn approval: GitHub shows the approval as a dismissed review.
        for when, author in sorted(unapprovals, key=lambda u: u[0]):
            given = [r for r in reviews if r["user"] == author and r["state"] == "APPROVED" and r["submitted_at"] <= when]
            if given:
                max(given, key=lambda r: r["submitted_at"])["state"] = "DISMISSED"
        record = {
            "issue": {
                "id": int(numeric_id(item["id"])),
                "number": number,
                "title": item["title"],
                "body": store.rewrite(item.get("description"), path, mr_home=path),
                "state": "open" if item["state"] == "opened" else "closed",
                "state_reason": None,
                "user": user(login(item)),
                "labels": [{"name": label["title"]} for label in item["labels"]["nodes"]],
                "assignees": [{"login": a["username"]} for a in item["assignees"]["nodes"]],
                "created_at": item["createdAt"],
                "updated_at": item["updatedAt"],
                "closed_at": closed_at,
                "html_url": html_url,
                "pull_request": {"html_url": html_url},
            },
            "pull": {
                "id": int(numeric_id(item["id"])),
                "number": number,
                "state": "open" if item["state"] == "opened" else "closed",
                "merged": merged,
                "merged_at": item.get("mergedAt") if merged else None,
                "draft": bool(item.get("draft")),
                "base": {"ref": item["targetBranch"], "sha": None},
                "head": {"ref": item["sourceBranch"], "sha": None},
                "merge_commit_sha": item.get("mergeCommitSha") if merged else None,
                "requested_reviewers": [{"login": r["username"]} for r in item["reviewers"]["nodes"]] if item["state"] == "opened" else [],
                "html_url": html_url,
            },
            "comments": comments,
            "reviews": sorted(reviews, key=lambda r: r["submitted_at"]),
            "review_comments": review_comments,
            "files": [{"filename": f["path"], "status": "modified", "previous_filename": None, "additions": f["additions"], "deletions": f["deletions"]} for f in item.get("diffStats") or []],
            "ctxpipe": {"closedBy": []},
        }
        owner, name = repo.split("/")
        write_json(store.out / "github" / owner / name / f"{number}.json", record)
        store.counts[f"github pulls {repo}"] += 1


# -- Confluence ------------------------------------------------------------
def git(handbook, *args):
    return subprocess.run(["git", "-C", str(handbook), *args], capture_output=True, text=True, check=True).stdout


def page_history(handbook, files):
    """The commits (time, author name, sha) of each file at the checkout, newest first, in one git log."""
    history = collections.defaultdict(list)
    wanted = set(files)
    output = git(handbook, "log", "--format=@%cI\t%an\t%H", "--name-only", "HEAD", "--", *sorted({str(Path(f).parent) for f in files}))
    commit = None
    for line in output.splitlines():
        if line.startswith("@"):
            commit = tuple(line[1:].split("\t", 2))
        elif line in wanted:
            history[line].append(commit)
    return history


def frontmatter(text):
    if not text.startswith("---"):
        return {}, text
    end = text.find("\n---", 3)
    head, body = text[3:end], text[end + 4 :]
    meta = {}
    for line in head.splitlines():
        match = re.match(r"^([A-Za-z_-]+):\s*(.*)$", line)
        if match:
            meta[match.group(1)] = match.group(2).strip().strip("\"'")
    return meta, body


def write_confluence(store):
    root = store.handbook / "content" / "handbook"
    # Each design document page, and each page that the items link (found by rewrite).
    for path in sorted((store.handbook / DESIGN_DOCS).rglob("*.md")):
        # A symlink of the checkout must not bring in a file outside the handbook pages.
        if path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):
            store.counts["handbook files outside the pages (left out)"] += 1
            continue
        relative = str(path.relative_to(root))[:-3]
        page = re.sub(r"/(_index|index)$", "", relative)
        store.pages.setdefault(page, path)
    store.pages_fixed = True
    pages = dict(store.pages)
    titles = collections.Counter()
    records = {}
    sources = []
    for page, path in sorted(pages.items()):
        meta, body = frontmatter(path.read_text())
        title = meta.get("title") or page.rsplit("/", 1)[-1]
        titles[title] += 1
        if titles[title] > 1:
            title = f"{title} ({page.rsplit('/', 2)[-2]})"
        records[page] = {"title": title, "path": path, "meta": meta}
        sources.append(rewrite_handbook_links(store, body, page))
    bodies = pandoc(sources, "html")
    history = page_history(store.handbook, [str(r["path"].relative_to(store.handbook)) for r in records.values()])
    # The GitLab login of each commit (`mine_gitlab.py authors`): git holds only names.
    needed = sorted({c[2] for log in history.values() for c in (log[0], log[-1]) if log})
    (store.base / "notes").mkdir(exist_ok=True)
    (store.base / "notes" / "handbook-commits.json").write_text(json.dumps(needed, indent=1))
    authors_file = store.base / "handbook-authors.json"
    logins = json.loads(authors_file.read_text()) if authors_file.exists() else {}

    def person(commit):
        login = logins.get(commit[2])
        if not login:
            store.counts["handbook commits with no GitLab login"] += 1
        return {"username": login, "displayName": commit[1]}

    for (page, record), body in zip(sorted(records.items()), bodies):
        log = history.get(str(record["path"].relative_to(store.handbook)), [])
        last, first = (log[0], log[-1]) if log else ((store.T, "", ""), (store.T, "", ""))
        when, created = last[0], first[0]
        ancestors = []
        parts = page.split("/")
        for i in range(1, len(parts)):
            parent = "/".join(parts[:i])
            if parent in records:
                ancestors.append({"id": store.page_id(parent), "title": records[parent]["title"]})
        page_id = store.page_id(page)
        slug = re.sub(r"\W+", "+", record["title"]).strip("+")
        write_json(
            store.out / "confluence" / "pages" / f"{page_id}.json",
            {
                "id": page_id,
                "type": "page",
                "status": "current",
                "title": record["title"],
                "space": {"key": SPACE, "name": "GitLab Handbook"},
                "version": {"number": len(log) or 1, "when": utc(when), "by": person(last)},
                "history": {"createdDate": utc(created), "createdBy": person(first)},
                "ancestors": ancestors,
                "body": {"storage": {"value": body, "representation": "storage"}},
                "metadata": {"labels": {"results": [{"name": l} for l in labels_of(record["meta"])]}},
                "_links": {"webui": f"/spaces/{SPACE}/pages/{page_id}/{slug}"},
                "ctxpipe": {"source": f"https://handbook.gitlab.com/handbook/{page}/"},
            },
        )
        store.counts["confluence pages"] += 1
    write_json(store.out / "confluence" / "spaces" / f"{SPACE}.json", {"key": SPACE, "name": "GitLab Handbook", "homepage": None, "description": {"plain": {"value": "The GitLab handbook: the architecture design documents and the pages that the issues link."}}})


def utc(iso):
    return datetime.fromisoformat(iso).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def labels_of(meta):
    return [re.sub(r"[^\w:.-]+", "_", v.strip("~[] ")) for key in ("owning-stage", "status") for v in [meta.get(key, "")] if v.strip("~[] ")]


def rewrite_handbook_links(store, body, page):
    """Rewrite the handbook links (absolute, relative and Hugo `ref`) and the GitLab references of a page."""
    body = re.sub(r"\{\{<\s*(?:rel)?ref\s+\"([^\"]+)\"\s*>\}\}", lambda m: f"https://handbook.gitlab.com/handbook/{resolve_relative(page, m.group(1))}", body)
    body = re.sub(r"\{\{[<%].*?[>%]\}\}", "", body)

    def relative(match):
        target = match.group(2)
        if re.match(r"^[a-z]+:|^#|^/", target) and not target.startswith("/handbook/"):
            return match.group(0)
        resolved = target[len("/handbook/") :] if target.startswith("/handbook/") else resolve_relative(page, target)
        return f"{match.group(1)}(https://handbook.gitlab.com/handbook/{resolved})"

    body = re.sub(r"(\[[^\]]*\])\(([^)\s]+)\)", relative, body)
    return store.rewrite(body, store.epic_group, is_group=True)


def resolve_relative(page, target):
    target = target.split("#")[0]
    if target.startswith("/handbook/"):
        return target[len("/handbook/") :].strip("/")
    parts = page.split("/")
    for part in target.strip("/").split("/"):
        if part == "..":
            parts = parts[:-1]
        elif part not in (".", ""):
            parts.append(part)
    return re.sub(r"\.md$", "", "/".join(parts))


# -- manifest ----------------------------------------------------------------
def write_manifest(store, scope):
    repos = [{"fullName": p["github"], "url": f"{GITHUB}/{p['github']}", "gitlab": f"https://gitlab.com/{path}", "commit": p.get("commit"), "defaultBranch": p.get("branch")} for path, p in store.projects.items()]
    write_json(store.out / "repos.json", repos)
    counts = {
        "github": sum(1 for _ in (store.out / "github").rglob("*.json")),
        "jira": sum(1 for _ in (store.out / "jira" / "issues").rglob("*.json")),
        "confluence": sum(1 for _ in (store.out / "confluence" / "pages").glob("*.json")),
    }
    write_json(
        store.out / "manifest.json",
        {
            "org": "gitlab",
            "about": "GitLab, the DevOps platform: its delivery, Gitaly, Runner and registry projects",
            "snapshotT": store.T,
            "builtAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "sites": {"github": GITHUB, "jira": JIRA, "confluence": WIKI},
            "jira": {"projects": list(store.epic_keys.values()) + [p["jira"] for p in store.projects.values()]},
            # Extra (readers ignore it): the GitLab origin of each Jira project.
            "gitlab": {"epicGroups": store.epic_keys, "projects": {p["jira"]: path for path, p in store.projects.items()}},
            "confluence": {"spaces": [SPACE]},
            "counts": counts,
        },
    )


if __name__ == "__main__":
    main()
