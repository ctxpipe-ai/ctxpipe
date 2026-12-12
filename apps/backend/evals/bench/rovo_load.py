"""The Jira and Confluence of a store on a real Atlassian Cloud site, for the arm `tools-rovo` (CTX-2075).

The arm `tools-rovo` reads Jira and Confluence through Atlassian's hosted
Rovo MCP server, over a Cloud site that holds the Jira issues and the
Confluence pages of the store of the twin, and no other data (README.md,
"The arm tools-rovo"). This script loads the site from the store and checks
it. Run the steps in this order:

  python3 rovo_load.py plan --store STORE --out DIR          (no credentials)
  python3 rovo_load.py check --out DIR
  python3 rovo_load.py jira-setup --store STORE --out DIR
  python3 rovo_load.py confluence --store STORE --out DIR
  python3 rovo_load.py jira-csv --store STORE --out DIR      (no network)
  -- the admin CSV import of Jira imports DIR/jira-N.csv (DIR/jira-import.md) --
  python3 rovo_load.py jira-after --store STORE --out DIR
  python3 rovo_load.py probe --out DIR [--page ID --issue KEY]

The credentials are in the env file (`--env`, default
~/.config/ctxpipe-bench/rovo.env, mode 600): ATLASSIAN_SITE, ATLASSIAN_EMAIL,
ATLASSIAN_API_TOKEN (the REST calls of the load, a Jira admin) and
ROVO_MCP_API_TOKEN (the probe: a scoped token with read scopes only). This
script reads the file itself, and it never prints, logs or writes a token.

DIR/site.json holds the state of the load: the site, the Cloud id of each
page (by its page id in the store), the key of each Cloud issue id, and the
tool names of the server. It is private (it names the site), so it stays in
the cache, never in git. Each step can run again: it skips what is done.

Only the issue key keeps its form: the CSV import keeps the key of a row,
and nothing else can set a key or a creation date. A page gets a new id on
Cloud, so `vendor_citations` maps the Cloud forms of an answer to the Apache
forms before the grader reads it (record.py).
"""

import argparse
import base64
import collections
import concurrent.futures
import csv
import datetime
import hashlib
import html
import itertools
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zoneinfo
from pathlib import Path

ENV = Path("~/.config/ctxpipe-bench/rovo.env").expanduser()
# The text fields of Jira Cloud hold at most 32,767 characters. A longer
# description or comment goes into parts of at most this size.
PART = 30_000
CWIKI = "https://cwiki.apache.org/confluence"
JIRA = "https://issues.apache.org/jira"


# The store


def read_json(path):
    return json.loads(Path(path).read_text())


def parse_store_time(text):
    """A time of the store: the Jira form (`2014-06-08T16:28:31.000+0000`) or ISO 8601 with `Z`."""
    return datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))


class Store:
    """The Jira issues, the Jira project and the Confluence pages of a store."""

    def __init__(self, root):
        root = Path(root).expanduser()
        self.manifest = read_json(root / "manifest.json")
        self.t = parse_store_time(self.manifest["snapshotT"])
        (self.project_key,) = self.manifest["jira"]["projects"]
        (self.space_key,) = self.manifest["confluence"]["spaces"]
        self.project = read_json(root / "jira" / "projects" / f"{self.project_key}.json")
        self.issues = {p.stem: read_json(p) for p in sorted((root / "jira" / "issues" / self.project_key).glob("*.json"))}
        self.space = read_json(root / "confluence" / "spaces" / f"{self.space_key}.json")
        self.pages = {p.stem: read_json(p) for p in sorted((root / "confluence" / "pages").glob("*.json"))}
        self.titles = {page["title"]: page_id for page_id, page in self.pages.items()}

    def page_order(self):
        """The page ids, each parent before its children: the order of the creation."""
        return sorted(self.pages, key=lambda page_id: (len(self.pages[page_id].get("ancestors") or []), int(page_id)))

    def parent(self, page_id):
        """The page id of the parent of a page in the store, or None for a page at the root (or with its parent not in the store)."""
        ancestors = self.pages[page_id].get("ancestors") or []
        return ancestors[-1]["id"] if ancestors and ancestors[-1]["id"] in self.pages else None

    def links(self):
        """The issue links of the store, once each: (link id, type, inward key, outward key) of the links whose two issues are in the store."""
        found = {}
        for key, issue in self.issues.items():
            for link in issue["fields"].get("issuelinks") or []:
                if "outwardIssue" in link:
                    inward, outward = key, link["outwardIssue"]["key"]
                else:
                    inward, outward = link["inwardIssue"]["key"], key
                if inward in self.issues and outward in self.issues:
                    # The freeze made a few links with no id of Jira.
                    link_id = link.get("id") or f"{inward}:{link['type']['name']}:{outward}"
                    found[link_id] = (link_id, link["type"], inward, outward)
        return [found[i] for i in sorted(found)]


# The text of the site


def split(text, size=PART):
    """`text` in parts of at most `size` characters, cut at a line break when one is near."""
    parts = []
    while len(text) > size:
        cut = text.rfind("\n", size // 2, size)
        cut = cut if cut > 0 else size
        parts.append(text[:cut])
        text = text[cut:].lstrip("\n")
    return parts + [text]


def page_url(site, cloud_id):
    return f"https://{site}/wiki/spaces/FLINK/pages/{cloud_id}"


def rewrite_links(text, site, store, pages):
    """`text` with each link to a record of the store as a link of the Cloud site, and the page ids of the store that `pages` (store id: Cloud id) does not hold yet.

    A real team that moves to Cloud gets its links between Jira and
    Confluence on its own site, and the Teamwork Graph reads such a link as
    an edge. A link to a record that is not in the store stays as it is.
    """
    missing = set()

    def page(page_id, match):
        if page_id not in store.pages:
            return match.group(0)
        if page_id in pages:
            return page_url(site, pages[page_id]) + (match.group("rest") or "")
        missing.add(page_id)
        return match.group(0)

    # A title or a page slug ends before trailing punctuation, as in the
    # citation forms of the grader.
    end = r"(?=[.,;:!]*(?:[\s\"'<>#|\]?)]|$))"
    by_id = re.compile(r"https?://cwiki\.apache\.org/confluence/(?:pages/viewpage\.action\?pageId=|spaces/FLINK/pages/)(\d+)(?:/[^\s\"'<>#|\])]*?" + end + r")?(?P<rest>#[^\s\"'<>|\])]*)?")
    text = by_id.sub(lambda m: page(m.group(1), m), text)
    titled = re.compile(r"https?://cwiki\.apache\.org/confluence/display/FLINK/([^\s\"'<>#|\]?)]+?)" + end + r"(?P<rest>#[^\s\"'<>|\])]*)?")
    text = titled.sub(lambda m: page(store.titles.get(urllib.parse.unquote_plus(m.group(1)), ""), m), text)
    browse = re.compile(r"https?://issues\.apache\.org/jira/browse/([A-Z][A-Z0-9]*-\d+)\b")
    text = browse.sub(lambda m: f"https://{site}/browse/{m.group(1)}" if m.group(1) in store.issues else m.group(0), text)
    return text, missing


def jira_macros(body, server_id):
    """A storage body with each Jira macro on the Jira of the site: the server id of the site, or none (the macro then uses the Jira of the site)."""

    def macro(match):
        block = re.sub(r'<ac:parameter ac:name="server">[^<]*</ac:parameter>', "" if server_id is None else '<ac:parameter ac:name="server">System Jira</ac:parameter>', match.group(0))
        return re.sub(r'<ac:parameter ac:name="serverId">[^<]*</ac:parameter>', "" if server_id is None else f'<ac:parameter ac:name="serverId">{server_id}</ac:parameter>', block)

    return re.sub(r'<ac:structured-macro ac:name="jira".*?</ac:structured-macro>', macro, body, flags=re.S)


def page_header(page):
    """The first paragraph of a page: its author and its times on the Apache wiki, which Cloud cannot set."""
    created, edited = page["history"], page["version"]
    created_by = (created.get("createdBy") or {}).get("displayName") or "unknown"
    edited_by = (edited.get("by") or {}).get("displayName") or "unknown"
    text = f"Created by {created_by} on {created['createdDate'][:10]}. Last edited by {edited_by} on {edited['when'][:10]} (version {edited['number']})."
    return f"<p><em>{html.escape(text)}</em></p>"


def page_body(page, site, store, pages, server_id):
    """The storage body of a page on the site, and the page ids that its links name and `pages` does not hold yet."""
    body, missing = rewrite_links(page["body"]["storage"]["value"], site, store, pages)
    return page_header(page) + jira_macros(body, server_id), missing


def people_line(fields):
    """The people of an issue as text: Cloud has no account for them."""
    names = [f"{label}: {fields[name]['displayName']}." for label, name in (("Reporter", "reporter"), ("Assignee", "assignee")) if fields.get(name)]
    return " ".join(names)


def csv_date(text, zone):
    """A time of the store in the time zone of the account that imports the CSV file."""
    return parse_store_time(text).astimezone(zone).strftime("%Y-%m-%d %H:%M:%S")


def import_shift(text, zone):
    """The seconds that the CSV import adds to a time of the store.

    The CSV file gives a local time with no offset. In the hour that comes
    twice at the end of daylight saving, the import reads the time as the
    second one.
    """
    local = parse_store_time(text).astimezone(zone)
    return (local.utcoffset() - local.replace(fold=1).utcoffset()).total_seconds()


def issue_row(issue, store, site, pages, account_id, zone):
    """The CSV values of one issue, and the parts of its comments (each `date;account;body`)."""
    fields = issue["fields"]
    parent = (fields.get("parent") or {}).get("key")
    issue_type = fields["issuetype"]["name"]
    lines = []
    # In the classic project of the site, only a sub-task can have a parent,
    # and only a parent in the same import. A sub-task whose parent is not in
    # the store becomes a Task; an issue of another type keeps its type. The
    # text of each names the parent. The import refuses a sub-task with no
    # parent, so it becomes a Task too.
    if parent and (issue_type != "Sub-task" or parent not in store.issues):
        where = "" if parent in store.issues else " (not on this site)"
        lines.append(f"Sub-task of {parent}{where}." if issue_type == "Sub-task" else f"Parent: {parent}{where}.")
        issue_type, parent = ("Task" if issue_type == "Sub-task" else issue_type), None
    elif issue_type == "Sub-task" and not parent:
        lines.append("Sub-task with no parent.")
        issue_type = "Task"
    if people := people_line(fields):
        lines.append(people)
    description, _ = rewrite_links(fields.get("description") or "", site, store, pages)
    description_parts = split("\n\n".join(lines + [description]).strip())
    environment = split(fields.get("environment") or "")
    comments = []
    created = csv_date(fields["created"], zone)
    for label, parts in (("Description", description_parts), ("Environment", environment)):
        for index, part in enumerate(parts[1:], 2):
            comments.append(f"{created};{account_id};{label}, part {index} of {len(parts)}.\n\n{part}")
    for comment in fields["comment"]["comments"]:
        body, _ = rewrite_links(comment.get("body") or "", site, store, pages)
        author = (comment.get("author") or {}).get("displayName") or "unknown"
        parts = split(f"Author: {author}\n\n{body}")
        for index, part in enumerate(parts, 1):
            label = f"(Part {index} of {len(parts)}.)\n\n" if len(parts) > 1 and index > 1 else ""
            comments.append(f"{csv_date(comment['created'], zone)};{account_id};{label}{part}")
    resolution = (fields.get("resolution") or {}).get("name") or ""
    return {
        "Issue Key": issue["key"],
        "Issue Id": issue["id"],
        "Parent Id": store.issues[parent]["id"] if parent else "",
        "Issue Type": issue_type,
        "Summary": fields["summary"].strip(),
        "Status": fields["status"]["name"],
        "Resolution": resolution,
        "Priority": (fields.get("priority") or {}).get("name") or "",
        "Date Created": created,
        # Jira Cloud does not keep this column (README.md, the fidelity gaps),
        # but the saved configuration of the import maps it, and the files
        # that are on the site have it: it stays, so each file is the same.
        "Date Modified": csv_date(fields["updated"], zone),
        # Jira imports a resolution date only with a resolution.
        "Date Resolved": csv_date(fields["resolutiondate"], zone) if resolution and fields.get("resolutiondate") else "",
        "Description": description_parts[0],
        "Environment": environment[0],
        "Labels": list(fields.get("labels") or []),
        "Component": [c["name"] for c in fields.get("components") or []],
        "Fix Version": [v["name"] for v in fields.get("fixVersions") or []],
        "Affects Version": [v["name"] for v in fields.get("versions") or []],
        "Comment": comments,
    }


REPEATED = ("Labels", "Component", "Fix Version", "Affects Version", "Comment")


def csv_files(store, size=2000):
    """The issue keys of each CSV file: a parent and its sub-tasks in one file (a sub-task names its parent by the row id of that file), at most about `size` rows in a file.

    The first file is small: one family of each case (a parent with
    sub-tasks, an issue whose parent is not in the store, a text that goes
    into parts), so that a person checks the field map on it before the large
    files.
    """
    number = lambda key: int(key.split("-")[1])
    families = collections.defaultdict(list)
    for key in sorted(store.issues, key=number):
        fields = store.issues[key]["fields"]
        parent = (fields.get("parent") or {}).get("key")
        # Only a sub-task keeps its parent on the site (`issue_row`).
        families[parent if parent in store.issues and fields["issuetype"]["name"] == "Sub-task" else key].append(key)
    fields_of = lambda key: store.issues[key]["fields"]
    cases = {
        "subtask": lambda keys: len(keys) > 1,
        "orphan": lambda keys: bool((fields_of(keys[0]).get("parent") or {}).get("key")) and len(keys) == 1,
        "split": lambda keys: any(len(fields_of(k).get("description") or "") > PART or any(len(c.get("body") or "") > PART for c in fields_of(k)["comment"]["comments"]) for k in keys),
    }
    found = [next((root for root, keys in families.items() if case(keys)), None) for case in cases.values()]
    test = [root for root in found if root is not None]
    files = [[key for root in dict.fromkeys(test) for key in families[root]]]
    current = []
    for root, keys in families.items():
        if root in test:
            continue
        if current and len(current) + len(keys) > size:
            files.append(current)
            current = []
        current += keys
    return files + [current] if current else files


def write_csv(rows, path, widths):
    """The rows as one CSV file: a column of each name for each value of a repeated field, as the Jira import reads them. `widths` (the most values of each repeated field in the import) gives each file of an import the same columns."""
    single = [name for name in rows[0] if name not in REPEATED]
    header = single + [name for name in REPEATED for _ in range(widths[name])]
    with open(path, "w", newline="", encoding="utf-8") as file:
        writer = csv.writer(file, quoting=csv.QUOTE_ALL)
        writer.writerow(header)
        for row in rows:
            writer.writerow([row[name] for name in single] + [value for name in REPEATED for value in row[name] + [""] * (widths[name] - len(row[name]))])
    return header


# The answers of the arm


def vendor_citations(text, site):
    """An answer of the arm `tools-rovo` with each record of the Cloud site in the form of the Apache site.

    The grader and the judge then read it as they read an answer of the arm
    `tools`: a Cloud page URL or page ARI becomes the cwiki URL of its page id
    in the store, a Cloud issue URL or ARI the Apache Jira URL, and each other
    URL of the site the base of its Apache site. Thus the judge does not see
    the site. A name of a tool of the server becomes `[tool]` (only a
    camelCase name: `search` is also a word).
    """
    host = re.escape(site["site"])
    pages = {cloud: page_id for page_id, cloud in site.get("pages", {}).items()}

    def page(match):
        page_id = pages.get(match.group("id"))
        return f"{CWIKI}/pages/viewpage.action?pageId={page_id}" if page_id else match.group(0)

    # A cwiki URL keeps its page id: an Apache id can be the number of a
    # Cloud id too.
    text = re.sub(rf"(?:https?://{host}/wiki|(?<!cwiki\.apache\.org/confluence))/(?:spaces/FLINK/pages/|pages/viewpage\.action\?pageId=)(?P<id>\d+)(?:/[^\s\"'<>#|\])]*)?", page, text)
    text = re.sub(r"(?<![/\w?])pageId=(?P<id>\d+)", page, text)
    text = re.sub(r"ari:cloud:confluence:[\w-]+:(?:page|content)/(?P<id>\d+)", page, text)
    issues = site.get("issues", {})
    text = re.sub(r"ari:cloud:jira:[\w-]+:issue/(\d+)", lambda m: f"{JIRA}/browse/{issues[m.group(1)]}" if m.group(1) in issues else m.group(0), text)
    text = re.sub(rf"https?://{host}/wiki", CWIKI, text)
    text = re.sub(rf"https?://{host}", JIRA, text)
    tools = [name for name in site.get("tools", []) if re.search(r"[a-z][A-Z]", name)]
    if tools:
        text = re.sub(rf"\b(?:{'|'.join(map(re.escape, tools))})\b", "[tool]", text)
    return text


# The site


def read_env(path):
    """The KEY=VALUE lines of the env file (a value can be quoted)."""
    values = {}
    for line in Path(path).expanduser().read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            values[key.removeprefix("export ").strip()] = value.strip().strip("'\"")
    return values


def basic_auth_header(email, token):
    return "Basic " + base64.b64encode(f"{email}:{token}".encode()).decode()


def scoped_auth(env):
    """The Basic header of the scoped token of the MCP server (read scopes only): the probe proves it, and run.py gives it to the proxy."""
    return basic_auth_header(env["ATLASSIAN_EMAIL"], env["ROVO_MCP_API_TOKEN"])


def proof_of(auth, url):
    """The write proof of the probe (`writeRefused` in site.json): a SHA-256 fingerprint of the auth header and the URL of the server, so that a new token or another server needs a new proof."""
    return {"key": hashlib.sha256(auth.encode()).hexdigest(), "url": url}


class SiteError(Exception):
    pass


def paged(name, fetch, cap=1000):
    """Each item of the list `name`. `fetch(cursor)` gives the items of one page and the cursor of the next page (None at the end); the first page has the cursor None.

    A cursor that the list sent before, or more than `cap` pages, stops the
    list with an error that names it: a list of an outside API can send its
    pages again (lessons-learned, paging loops).
    """
    cursor, seen = None, set()
    for _ in range(cap):
        items, cursor = fetch(cursor)
        yield from items
        if cursor is None:
            return
        if cursor in seen:
            raise SiteError(f"the list {name} sent the cursor {cursor!r} again: it stops")
        seen.add(cursor)
    raise SiteError(f"the list {name} has more than {cap} pages: it stops")


class Site:
    """The REST APIs of the Cloud site, with the API token of the load."""

    def __init__(self, env):
        self.host = re.sub(r"^https?://|/+$", "", env["ATLASSIAN_SITE"])
        self.auth = basic_auth_header(env["ATLASSIAN_EMAIL"], env["ATLASSIAN_API_TOKEN"])

    def call(self, method, path, body=None, query=None):
        """One request; it waits and sends again after a 429 or a 5xx (at most 6 times). A 404 of a GET gives None; a 404 of a write is an error, so the step does not count the write as done."""
        url = f"https://{self.host}{path}" + ("?" + urllib.parse.urlencode(query, doseq=True) if query else "")
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Authorization": self.auth, "Accept": "application/json", "User-Agent": "orgbench-loader/1"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        for attempt in range(7):
            request = urllib.request.Request(url, data, headers, method=method)
            try:
                with urllib.request.urlopen(request, timeout=120) as response:
                    text = response.read().decode()
                    return json.loads(text) if text.strip() else {}
            except urllib.error.HTTPError as error:
                detail = error.read().decode(errors="replace")[:500]
                if error.code == 404 and method == "GET":
                    return None
                if (error.code == 429 or error.code >= 500) and attempt < 6:
                    time.sleep(float(error.headers.get("Retry-After") or 2**attempt))
                    continue
                raise SiteError(f"{method} {path}: HTTP {error.code}: {detail}") from None
            except OSError:
                if attempt < 6:
                    time.sleep(2**attempt)
                    continue
                raise
        raise AssertionError("unreachable")

    def each(self, path, query, key):
        """Each item of a paged GET: Confluence v2 (`_links.next`), the Jira search (`nextPageToken`) or another Jira list (`startAt`, `isLast`). The cursor of a page is the query of the next page."""

        def fetch(cursor):
            current = dict(cursor or query)
            data = self.call("GET", path, query=current) or {}
            items = data.get(key, [])
            if (data.get("_links") or {}).get("next"):
                following = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(data["_links"]["next"]).query))
            elif data.get("nextPageToken"):
                following = {**current, "nextPageToken": data["nextPageToken"]}
            elif "startAt" in data and not data.get("isLast", True) and items:
                following = {**current, "startAt": data["startAt"] + len(items)}
            else:
                following = None
            return items, following and tuple(sorted(following.items()))

        return paged(path, fetch)


class State:
    """DIR/site.json: the state of the load. Each change is written at once."""

    def __init__(self, folder):
        self.path = Path(folder).expanduser() / "site.json"
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.data = read_json(self.path) if self.path.is_file() else {}

    def assert_ours(self, kind, key, exists):
        """Stop the load when the site has the project or space `key` and this load did not make it (`made`): the load changes nothing that it did not make."""
        if exists and kind not in self.data.get("made", []):
            raise SystemExit(f"the site has a {kind} {key} that this load did not make: the load stops, so that it changes nothing that it did not make")

    def save(self):
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(json.dumps(self.data, indent=1, sort_keys=True))
        os.chmod(temporary, 0o600)
        os.replace(temporary, self.path)


# The steps


def plan(store, out):
    """The counts and sizes of the load, and the fidelity gaps that the data shows. No credentials."""
    links = store.links()
    all_links = sum(len(issue["fields"].get("issuelinks") or []) for issue in store.issues.values())
    comments = [c for issue in store.issues.values() for c in issue["fields"]["comment"]["comments"]]
    long_texts = sum(len(issue["fields"].get(name) or "") > PART for issue in store.issues.values() for name in ("description", "environment")) + sum(len(c.get("body") or "") > PART for c in comments)
    parents = {k: (i["fields"].get("parent") or {}).get("key") for k, i in store.issues.items()}
    orphans = sorted(k for k, parent in parents.items() if parent not in store.issues and store.issues[k]["fields"]["issuetype"]["name"] == "Sub-task")
    other_children = sorted(k for k, parent in parents.items() if parent and store.issues[k]["fields"]["issuetype"]["name"] != "Sub-task")
    after_t = [k for k, i in store.issues.items() if parse_store_time(i["fields"]["created"]) > store.t]
    after_t += [p for p, page in store.pages.items() if parse_store_time(page["version"]["when"]) > store.t]
    after_t += [c["id"] for c in comments if parse_store_time(c["created"]) > store.t]
    jira_bytes = sum(len((i["fields"].get(f) or "").encode()) for i in store.issues.values() for f in ("summary", "description", "environment")) + sum(len((c.get("body") or "").encode()) for c in comments)
    body_bytes = sum(len(p["body"]["storage"]["value"].encode()) for p in store.pages.values())
    result = {
        "snapshotT": store.manifest["snapshotT"],
        "recordsAfterT": len(after_t),
        "jira": {
            "project": store.project_key,
            "issues": len(store.issues),
            "keyRange": [min(int(k.split("-")[1]) for k in store.issues), max(int(k.split("-")[1]) for k in store.issues)],
            "comments": len(comments),
            "textBytes": jira_bytes,
            "linksInStore": len(links),
            "linkSidesOutsideStore": sum(1 for i in store.issues.values() for link in i["fields"].get("issuelinks") or [] if (link.get("outwardIssue") or link.get("inwardIssue"))["key"] not in store.issues),
            "linkSides": all_links,
            "remoteLinks": sum(len(i.get("remotelinks") or []) for i in store.issues.values()),
            "subtasksWithNoParentInStore": len(orphans),
            "otherTypesWithParent": len(other_children),
            "epicFields": sum(1 for i in store.issues.values() for name, value in i["fields"].items() if name.startswith("customfield_") and value),
            "attachments": sum(len(i["fields"].get("attachment") or []) for i in store.issues.values()),
            "textsSplit": long_texts,
            "changelogEntries": sum(len((i.get("changelog") or {}).get("histories") or []) for i in store.issues.values()),
            "people": len(({(i["fields"].get(f) or {}).get("displayName") for i in store.issues.values() for f in ("reporter", "assignee")} | {(c.get("author") or {}).get("displayName") for c in comments}) - {None}),
            "types": dict(collections.Counter(i["fields"]["issuetype"]["name"] for i in store.issues.values())),
            "statuses": dict(collections.Counter(i["fields"]["status"]["name"] for i in store.issues.values())),
            "versions": len(store.project.get("versions") or []),
            "components": len(store.project.get("components") or []),
        },
        "confluence": {
            "space": store.space_key,
            "pages": len(store.pages),
            "bodyBytes": body_bytes,
            "labels": sum(len(((p.get("metadata") or {}).get("labels") or {}).get("results") or []) for p in store.pages.values()),
            "jiraMacros": sum(len(re.findall(r'<ac:structured-macro ac:name="jira"', p["body"]["storage"]["value"])) for p in store.pages.values()),
            "attachmentRefs": sum(p["body"]["storage"]["value"].count("<ri:attachment ") for p in store.pages.values()),
        },
    }
    (Path(out).expanduser() / "plan.json").parent.mkdir(parents=True, exist_ok=True)
    (Path(out).expanduser() / "plan.json").write_text(json.dumps(result, indent=1))
    print(json.dumps(result, indent=1))
    return 0 if not after_t else 1


def check(site, store, state, allow_other):
    """The account, its time zone, the cloud id and the people of the site go to site.json, with the other content of the site (the search noise of the arm).

    The scoped token of the arm reads the whole site, so the agent reads its
    other content too: the check stops on other content unless
    `allow_other` (a site that the bench may share). The load never changes
    or deletes content that it did not make: it refuses a project or a space
    with the key of the store that it did not make (`made` in site.json).
    """
    me = site.call("GET", "/rest/api/3/myself")
    tenant = site.call("GET", "/_edge/tenant_info")
    state.data.update(site=site.host, cloudId=tenant["cloudId"], accountId=me["accountId"], timeZone=me.get("timeZone") or "UTC")

    def users(start):
        page = site.call("GET", "/rest/api/3/users/search", query={"startAt": start or 0, "maxResults": 100}) or []
        return page, ((start or 0) + len(page) if len(page) == 100 else None)

    # The account id (also in the form of a personal space key, with no `:`
    # and no `-`), the name and the visible email of each person of the site
    # (not of an app): the MCP proxy of the arm keeps them from the agent.
    people = [me] + [u for u in paged("users", users) if u.get("accountType") == "atlassian"]
    values = (v for u in people for v in (u.get("accountId"), re.sub(r"[:-]", "", u.get("accountId") or ""), u.get("displayName"), u.get("emailAddress")))
    state.data["people"] = sorted({str(v) for v in values if v})
    projects = {p["key"]: p["id"] for p in site.each("/rest/api/3/project/search", {"maxResults": 50}, "values")}
    other = {f"project {key}": sum(1 for _ in site.each("/rest/api/3/search/jql", {"jql": f"project = {key}", "fields": "key", "maxResults": 100}, "issues")) for key in projects if key != store.project_key}
    confluence = site.call("GET", "/wiki/api/v2/spaces", query={"limit": 1}) is not None
    spaces = {s["key"]: s["id"] for s in site.each("/wiki/api/v2/spaces", {"limit": 100}, "results")} if confluence else {}
    for key, space_id in spaces.items():
        if key != store.space_key:
            other[f"space {key}"] = sum(1 for _ in site.each(f"/wiki/api/v2/spaces/{space_id}/pages", {"limit": 250, "status": "current"}, "results"))
    state.data.update(otherContent=other, allowOtherContent=allow_other)
    state.save()
    print(f"site: account time zone {state.data['timeZone']}; Confluence {'on' if confluence else 'NOT on'} the site; other content (records): {other or 'none'}")
    state.assert_ours("project", store.project_key, store.project_key in projects)
    state.assert_ours("space", store.space_key, store.space_key in spaces)
    if other and not allow_other:
        print("the site has other content, which the agent reads too: give --allow-other-content when the bench may share this site")
        return 1
    return 0


def find_or_create(site, items, name, path, body):
    """The id of the item named `name` in `items` (a list of the site), else of a new one."""
    for item in items:
        if item["name"].lower() == name.lower():
            return item["id"]
    return site.call("POST", path, body)["id"]


def jira_setup(site, store, state):
    """The Jira project of the store, with the schemes and values of Apache Jira: the issue types, the classic workflow (Open, In Progress, Resolved, Reopened, Closed), the priorities, the resolutions, the link types, the versions and the components."""
    types = sorted({i["fields"]["issuetype"]["name"] for i in store.issues.values()} | {"Task"})
    existing = site.call("GET", "/rest/api/3/issuetype")
    type_ids = {}
    for name in types:
        subtask = name == "Sub-task"
        type_ids[name] = find_or_create(site, [t for t in existing if t.get("subtask", False) == subtask and not t.get("scope")], name, "/rest/api/3/issuetype", {"name": name, "type": "subtask" if subtask else "standard"})
    # A new priority needs an icon: each takes the icon and the color of the
    # Cloud priority of its rank.
    icons = {p["name"]: p for p in site.call("GET", "/rest/api/3/priority")}
    ranks = {"Blocker": "Highest", "Critical": "High", "Major": "Medium", "Minor": "Low", "Trivial": "Lowest", "Not a Priority": "Lowest"}
    for name in sorted({(i["fields"].get("priority") or {}).get("name") for i in store.issues.values()} - {None}):
        icon = icons.get(ranks.get(name, "Medium")) or next(iter(icons.values()))
        find_or_create(site, site.call("GET", "/rest/api/3/priority"), name, "/rest/api/3/priority", {"name": name, "statusColor": icon["statusColor"], "iconUrl": icon["iconUrl"]})
    for name in sorted({(i["fields"].get("resolution") or {}).get("name") for i in store.issues.values()} - {None}):
        find_or_create(site, site.call("GET", "/rest/api/3/resolution"), name, "/rest/api/3/resolution", {"name": name, "description": ""})
    # The link types by exact name: Apache Jira has `dependent` and
    # `Dependent`, two types. When the site refuses a name that differs from
    # another only in case, the type gets the name `<name> (2)`.
    on_site = {t["name"] for t in site.call("GET", "/rest/api/3/issueLinkType")["issueLinkTypes"]}
    link_names = state.data.setdefault("linkTypes", {})
    for _, link_type, _, _ in store.links():
        name = link_type["name"]
        if name in link_names:
            continue
        if name not in on_site:
            try:
                site.call("POST", "/rest/api/3/issueLinkType", {"name": name, "inward": link_type["inward"], "outward": link_type["outward"]})
            except SiteError:
                name = f"{name} (2)"
                if name not in on_site:
                    site.call("POST", "/rest/api/3/issueLinkType", {"name": name, "inward": link_type["inward"], "outward": link_type["outward"]})
            on_site.add(name)
        link_names[link_type["name"]] = name
        state.save()
    project = site.call("GET", f"/rest/api/3/project/{store.project_key}")
    state.assert_ours("project", store.project_key, project is not None)
    if project is None:
        schemes = site.call("GET", "/rest/api/3/issuetypescheme", query={"maxResults": 50})["values"]
        scheme = next((s["id"] for s in schemes if s["name"] == "OrgBench issue types"), None) or site.call(
            "POST", "/rest/api/3/issuetypescheme", {"name": "OrgBench issue types", "defaultIssueTypeId": type_ids["Bug"], "issueTypeIds": list(type_ids.values())}
        )["issueTypeSchemeId"]
        workflows = site.call("GET", "/rest/api/3/workflowscheme", query={"maxResults": 50})["values"]
        workflow = next((w["id"] for w in workflows if w["name"] == "OrgBench classic workflow"), None) or site.call(
            "POST", "/rest/api/3/workflowscheme", {"name": "OrgBench classic workflow", "defaultWorkflow": "jira"}
        )["id"]
        me = site.call("GET", "/rest/api/3/myself")["accountId"]
        project = site.call("POST", "/rest/api/3/project", {
            "key": store.project_key, "name": store.project["name"], "projectTypeKey": "software", "leadAccountId": me,
            "assigneeType": "UNASSIGNED", "issueTypeScheme": int(scheme), "workflowScheme": int(workflow),
            "description": store.project.get("description") or "",
        })
        state.data.setdefault("made", []).append("project")
        state.save()
    project_id = project["id"]
    versions = {v["name"]: v for v in site.call("GET", f"/rest/api/3/project/{store.project_key}/versions")}
    for version in store.project.get("versions") or []:
        if version["name"] in versions:
            continue
        body = {"projectId": int(project_id), "name": version["name"], "description": version.get("description") or "", "released": bool(version.get("released"))}
        if version.get("releaseDate"):
            body["releaseDate"] = version["releaseDate"]
        created = site.call("POST", "/rest/api/3/version", body)
        if version.get("archived"):
            site.call("PUT", f"/rest/api/3/version/{created['id']}", {"archived": True})
    components = {c["name"] for c in site.call("GET", f"/rest/api/3/project/{store.project_key}/components")}
    for component in store.project.get("components") or []:
        if component["name"] not in components:
            site.call("POST", "/rest/api/3/component", {"project": store.project_key, "name": component["name"], "description": component.get("description") or ""})
    print(f"project {store.project_key}: {len(type_ids)} issue types, {len(store.project.get('versions') or [])} versions, {len(store.project.get('components') or [])} components")
    return 0


def update_page(site, cloud_id, title, body):
    """A new version of a page of the site, with `title` and the storage `body`."""
    current = site.call("GET", f"/wiki/api/v2/pages/{cloud_id}")
    site.call("PUT", f"/wiki/api/v2/pages/{cloud_id}", {"id": cloud_id, "status": "current", "title": title, "body": {"representation": "storage", "value": body}, "version": {"number": current["version"]["number"] + 1}})


def jira_server_id(site):
    """The id of the Jira of the site in a Jira macro of Confluence, or None (a macro with no id uses the Jira of the site)."""
    servers = site.call("GET", "/wiki/rest/jiraanywhere/1.0/servers")
    return next((s.get("id") for s in servers or [] if s.get("selected") or len(servers) == 1), None)


def confluence(site, store, state):
    """The space and its pages, each parent before its children, with their labels. Pages whose links name a page that came later get a second version."""
    space = next(iter(site.each("/wiki/api/v2/spaces", {"keys": store.space_key}, "results")), None)
    state.assert_ours("space", store.space_key, space is not None)
    if space is None:
        description = {"value": store.space["description"]["plain"]["value"], "representation": "plain"}
        space = site.call("POST", "/wiki/api/v2/spaces", {"key": store.space_key, "name": store.space["name"], "description": description})
        state.data.setdefault("made", []).append("space")
        state.save()
    state.data.setdefault("pages", {})
    if "jiraServerId" not in state.data:
        state.data["jiraServerId"] = jira_server_id(site)
    state.save()
    pages, server_id = state.data["pages"], state.data["jiraServerId"]
    later = state.data.setdefault("pagesWithLaterLinks", [])
    home = store.space.get("homepage", {}).get("id")

    def create(page_id):
        """One page with its labels: its Cloud id, and whether its links name a page that has no Cloud id yet."""
        page = store.pages[page_id]
        with lock:
            known = dict(pages)
        body, missing = page_body(page, site.host, store, known, server_id)
        if page_id == home and space.get("homepageId"):
            # The homepage of the store is the homepage of the new space.
            cloud = str(space["homepageId"])
            update_page(site, cloud, page["title"], body)
        else:
            parent = store.parent(page_id)
            request = {"spaceId": space["id"], "status": "current", "title": page["title"], "body": {"representation": "storage", "value": body}}
            if parent:
                request["parentId"] = known[parent]
            try:
                created = site.call("POST", "/wiki/api/v2/pages", request, query=None if parent else {"root-level": "true"})
            except SiteError as error:
                # A page made by a run that stopped before it saved the id.
                found = next(iter(site.each("/wiki/api/v2/pages", {"space-id": space["id"], "title": page["title"]}, "results")), None)
                if found is None:
                    raise error
                created = found
            cloud = str(created["id"])
        labels = [{"prefix": "global", "name": label["name"]} for label in ((page.get("metadata") or {}).get("labels") or {}).get("results") or []]
        if labels:
            site.call("POST", f"/wiki/rest/api/content/{cloud}/label", labels)
        return page_id, cloud, bool(missing)

    # The pages of one depth do not need each other: four at a time.
    lock = threading.Lock()
    for _, level in itertools.groupby(store.page_order(), key=lambda page_id: len(store.pages[page_id].get("ancestors") or [])):
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            for page_id, cloud, has_missing in pool.map(create, [page_id for page_id in level if page_id not in pages]):
                with lock:
                    pages[page_id] = cloud
                if has_missing:
                    later.append(page_id)
                state.save()
    for page_id in list(later):
        body, _ = page_body(store.pages[page_id], site.host, store, pages, server_id)
        update_page(site, pages[page_id], store.pages[page_id]["title"], body)
        later.remove(page_id)
        state.save()
    clashes = set(pages.values()) & set(store.pages)
    print(f"space {store.space_key}: {len(pages)} of {len(store.pages)} pages; Jira macro server id {'found' if server_id else 'none'}" + (f"; WARNING: Cloud ids equal to store ids: {sorted(clashes)}" if clashes else ""))
    return 0 if len(pages) == len(store.pages) and not clashes else 1


def jira_csv(store, state, out):
    """DIR/jira-N.csv: each issue of the store as one row of the admin CSV import, in the files of `csv_files`, with the field map in DIR/jira-import.md. No network.

    It needs the Cloud id of each page (`confluence` first): a link to a
    page names its Cloud id (`rewrite_links`).
    """
    if len(state.data.get("pages", {})) < len(store.pages):
        raise SystemExit("load the pages first (`confluence`): a link of an issue to a page names the Cloud id of the page")
    zone = zoneinfo.ZoneInfo(state.data["timeZone"])
    rows = {key: issue_row(store.issues[key], store, state.data["site"], state.data["pages"], state.data["accountId"], zone) for key in store.issues}
    widths = {name: max(len(row[name]) for row in rows.values()) or 1 for name in REPEATED}
    out = Path(out).expanduser()
    files = csv_files(store)
    for index, keys in enumerate(files, 1):
        header = write_csv([rows[key] for key in keys], out / f"jira-{index}.csv", widths)
    fields = {
        "Issue Key": "Work item key", "Issue Id": "Work item ID", "Parent Id": "Parent", "Issue Type": "Work type",
        "Summary": "Summary", "Status": "Status", "Resolution": "Resolution", "Priority": "Priority",
        "Date Created": "Created", "Date Modified": "Updated", "Date Resolved": "Resolved", "Description": "Description",
        "Environment": "Environment", "Labels": "Labels", "Component": "Component/s", "Fix Version": "Fix Version/s",
        "Affects Version": "Affects Version/s", "Comment": "Comment Body",
    }
    lines = [
        "# The import of the Jira issues",
        "",
        f"Jira settings > System > External System Import > CSV, as a Jira admin. Files jira-1.csv to jira-{len(files)}.csv, in order ({', '.join(str(len(k)) for k in files)} rows; {len(header)} columns each). Check the issues of jira-1.csv before the next file. Save the configuration of the first import, and use it for each next file. Encoding UTF-8, delimiter `,`.",
        f"Import into the existing project {store.project_key}. Date format: `yyyy-MM-dd HH:mm:ss` (the times are in the time zone of the account, {state.data['timeZone']}).",
        "Map no reporter, assignee or user field: the importer would make an account for each name. The names are in the text.",
        "Map the values of Issue Type, Status, Resolution and Priority to the values of the same name. Do not map other values.",
        "",
        "| Column | Jira field |",
        "| --- | --- |",
        *[f"| {column} | {field} |" for column, field in fields.items()],
        "",
    ]
    (out / "jira-import.md").write_text("\n".join(lines))
    print(f"{len(files)} files of {', '.join(str(len(k)) for k in files)} issues in {out}; the field map is in {out / 'jira-import.md'}")
    return 0


def visible(text):
    """The text as the Cloud import keeps it: with no control character (a summary of the store can start with a backspace), and with no space at its ends."""
    return re.sub(r"[\x00-\x1f\x7f]", "", text).strip()


def jira_after(site, store, state):
    """After the CSV import: the check of each issue (key, type, summary, status, resolution, created; the comments of a sample), the issue links and the remote links of the store.

    The CSV import gives each issue the time of the import as its `updated`
    time, and so does each link of this step: Cloud cannot set it (README.md,
    the fidelity gaps).
    """
    found, ids = {}, {}
    query = {"jql": f"project = {store.project_key} ORDER BY key ASC", "fields": "summary,issuetype,status,resolution,created", "maxResults": 100}
    for issue in site.each("/rest/api/3/search/jql", query, "issues"):
        found[issue["key"]], ids[issue["id"]] = issue["fields"], issue["key"]
    state.data["issues"] = ids
    state.save()
    zone = zoneinfo.ZoneInfo(state.data["timeZone"])
    rows = {key: issue_row(issue, store, site.host, state.data["pages"], "-", zone) for key, issue in store.issues.items()}
    problems = collections.Counter()
    repeated_hour_issues = 0
    for key, issue in store.issues.items():
        fields, cloud = issue["fields"], found.get(key)
        if cloud is None:
            problems["missing"] += 1
            continue
        problems["type"] += cloud["issuetype"]["name"] != rows[key]["Issue Type"]
        problems["summary"] += visible(cloud["summary"]) != visible(fields["summary"])
        problems["status"] += cloud["status"]["name"] != fields["status"]["name"]
        problems["resolution"] += (cloud.get("resolution") or {}).get("name") != (fields.get("resolution") or {}).get("name")
        shift = import_shift(fields["created"], zone)
        problems["created"] += abs((parse_store_time(cloud["created"]) - parse_store_time(fields["created"])).total_seconds() - shift) > 60
        repeated_hour_issues += bool(shift)
    problems["extra"] = len(set(found) - set(store.issues))
    # The comments of a sample of issues: as many as the CSV rows gave.
    for key in sorted(store.issues)[:: max(1, len(store.issues) // 40)]:
        problems["comments"] += (site.call("GET", f"/rest/api/3/issue/{key}/comment", query={"maxResults": 1}) or {}).get("total") != len(rows[key]["Comment"])
    lock = threading.Lock()

    def post_link(type_name, inward, outward):
        site.call("POST", "/rest/api/3/issueLink", {"type": {"name": type_name}, "inwardIssue": {"key": inward}, "outwardIssue": {"key": outward}})

    def link(item):
        """One issue link. The issue that holds the outward side in the store is `inward` here (its link names the other issue as `outwardIssue`)."""
        link_id, link_type, inward, outward = item
        pair = (inward, outward) if state.data["linkOrientation"] != "swapped" else (outward, inward)
        post_link(state.data["linkTypes"][link_type["name"]], *pair)
        with lock:
            state.data["links"].append(link_id)

    # Only the links of issues on the site: a link of an issue that a CSV
    # file has not brought yet waits for the next run of this step.
    todo = [item for item in store.links() if item[0] not in set(state.data.setdefault("links", [])) and item[2] in found and item[3] in found]
    if todo and "linkOrientation" not in state.data:
        # The REST API can name the two sides the other way: the first link
        # is read back once to find the orientation.
        link_id, link_type, inward, outward = todo.pop(0)
        type_name = state.data["linkTypes"][link_type["name"]]
        post_link(type_name, inward, outward)
        links = site.call("GET", f"/rest/api/3/issue/{inward}", query={"fields": "issuelinks"})["fields"]["issuelinks"]
        orientation = "same" if any((other.get("outwardIssue") or {}).get("key") == outward for other in links) else "swapped"
        if orientation == "swapped":
            wrong = next(other for other in links if (other.get("inwardIssue") or {}).get("key") == outward)
            site.call("DELETE", f"/rest/api/3/issueLink/{wrong['id']}")
            post_link(type_name, outward, inward)
        state.data["linkOrientation"] = orientation
        state.data["links"].append(link_id)
        state.save()

    def remote(item):
        key, remote_link = item
        url, _ = rewrite_links(remote_link["object"]["url"], site.host, store, state.data["pages"])
        # The global id of a remote link: a second POST updates the link, so a
        # step that runs again makes no second link.
        site.call("POST", f"/rest/api/3/issue/{key}/remotelink", {"globalId": f"orgbench-{remote_link['id']}", "object": {"url": url, "title": remote_link["object"].get("title") or url}})
        with lock:
            state.data["remoteLinks"].append(str(remote_link["id"]))

    remote_done = set(state.data.setdefault("remoteLinks", []))
    remotes = [(key, r) for key, issue in store.issues.items() if key in found for r in issue.get("remotelinks") or [] if str(r["id"]) not in remote_done]
    # Four at a time; the state is saved after each 20 calls.
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        for count, _ in enumerate(pool.map(lambda job: job[0](job[1]), [(link, item) for item in todo] + [(remote, item) for item in remotes]), 1):
            if count % 20 == 0:
                with lock:
                    state.save()
    # run.py runs the arm only after a check with no problem: an issue that
    # is not in the store, for example, is search noise.
    state.data["loadProblems"] = dict(+problems)
    # A fidelity gap, not a problem: the issues whose creation time the
    # import moved by the hour that comes twice (import_shift).
    state.data["repeatedHourIssues"] = repeated_hour_issues
    state.save()
    print(f"issues: {len(found)} on the site, {len(store.issues)} in the store; problems {dict(+problems) or 'none'}; {len(state.data['links'])} issue links, {len(state.data['remoteLinks'])} remote links")
    return 0 if not +problems else 1


# The probe of the MCP server


class Mcp:
    """A small client of an MCP server over streamable HTTP."""

    def __init__(self, url, auth):
        self.url, self.auth, self.session, self.next_id = url, auth, None, 0

    def send(self, method, params=None, notify=False):
        message = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        if not notify:
            self.next_id += 1
            message["id"] = self.next_id
        headers = {"Authorization": self.auth, "Content-Type": "application/json", "Accept": "application/json, text/event-stream", "User-Agent": "orgbench-probe/1"}
        if self.session:
            headers["Mcp-Session-Id"] = self.session
        request = urllib.request.Request(self.url, json.dumps(message).encode(), headers, method="POST")
        with urllib.request.urlopen(request, timeout=300) as response:
            self.session = response.headers.get("Mcp-Session-Id") or self.session
            text = response.read().decode()
        if notify:
            return None
        replies = [json.loads(line[5:]) for line in text.splitlines() if line.startswith("data:")] if "data:" in text else [json.loads(text)]
        reply = next(r for r in replies if r.get("id") == message["id"])
        if "error" in reply:
            raise SiteError(f"{method}: {reply['error']}")
        return reply["result"]

    def start(self):
        result = self.send("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "orgbench-probe", "version": "1"}})
        self.send("notifications/initialized", notify=True)
        return result

    def tools(self):
        def fetch(cursor):
            result = self.send("tools/list", {"cursor": cursor} if cursor else {})
            return result.get("tools", []), result.get("nextCursor") or None

        return list(paged("tools/list", fetch))

    def call(self, name, arguments):
        result = self.send("tools/call", {"name": name, "arguments": arguments})
        return "\n".join(part.get("text", "") for part in result.get("content", [])), bool(result.get("isError"))


def site_ids(text):
    """The cloud ids of the sites in the answer of getAccessibleAtlassianResources, or none.

    The hosted server answers `{"data": {"resources": [{"cloudId": ...}]}}`.
    The REST API of the same name answers a list of `{"id": ...}`. Another
    shape gives no site, so the check of the probe fails closed.
    """
    try:
        answer = json.loads(text)
        if isinstance(answer, list):
            return sorted(str(resource["id"]) for resource in answer)
        return sorted(str(resource["cloudId"]) for resource in answer["data"]["resources"])
    except (ValueError, TypeError, KeyError):
        return []


def probe(state, store, env, url, page_id, issue_key):
    """The server lists its tools, it refuses a write (the token has read scopes only), and its `search` finds a known page and a known issue (the Rovo index is ready).

    `run.py` runs the arm only when the search found both (`searchReady` in
    site.json): before the index is ready, the arm would score too low.

    The token must reach the bench site alone: `getAccessibleAtlassianResources`
    must list it and no other site (`tokenSites` in site.json). The MCP proxy
    of the arm keeps each tool call on the bench site as a second layer
    (mcp-proxy.yaml, PROXY_SITES).

    The tool list of the server also has its write tools. The proof of the
    read scopes is one write of Confluence and one of Jira, each on a record
    that does not exist (space 0, issue FLINK-0): the server must refuse each
    for the scopes ("Insufficient scopes", a tool error inside an HTTP 200
    answer). A token with a write scope would change nothing either. A write
    tool that is not in the list fails the proof. `run.py` runs the arm only
    after this proof (`writeRefused` in site.json, with a fingerprint of the
    token and the URL of the server: `proof_of`).
    """
    auth = scoped_auth(env)
    client = Mcp(url, auth)
    info = client.start()
    tools = client.tools()
    state.data["tools"] = sorted(tool["name"] for tool in tools)
    print(f"server {info.get('serverInfo', {}).get('name')}: {len(tools)} tools: {', '.join(state.data['tools'])}")
    cloud_id = state.data.get("cloudId", "")
    text, error = client.call("getAccessibleAtlassianResources", {}) if "getAccessibleAtlassianResources" in state.data["tools"] else ("the tool is not in the list", True)
    state.data["tokenSites"] = [] if error else site_ids(text)
    bench_site = state.data["tokenSites"] == [cloud_id]
    print(f"the token reaches the bench site alone: {'yes' if bench_site else 'NO'} ({len(state.data['tokenSites'])} sites)")
    writes = {
        "createConfluenceContent": {"cloudId": cloud_id, "parent": {"spaceId": "0"}, "contentType": "page", "title": "OrgBench scope check", "body": {"representation": "storage", "value": "<p>scope check</p>"}},
        "addOrEditJiraIssueComment": {"cloudId": cloud_id, "issueIdOrKey": f"{store.project_key}-0", "commentBody": "OrgBench scope check"},
    }
    refused = []
    for name, arguments in writes.items():
        text, error = client.call(name, arguments) if name in state.data["tools"] else ("the tool is not in the list", False)
        try:
            refusal = json.loads(text) if error else {}
        except ValueError:
            refusal = {}
        refused.append(isinstance(refusal, dict) and refusal.get("statusCode") == 403 and "Insufficient scopes" in str(refusal.get("message")))
        print(f"the write {name} is refused for the scopes: {'yes' if refused[-1] else 'NO'} ({text[:200]})")
    state.data["writeRefused"] = proof_of(auth, url) if all(refused) else False
    state.data["searchReady"] = False
    state.save()
    if "search" not in state.data["tools"] or not state.data["writeRefused"] or not bench_site:
        print("the server has no tool `search`" if "search" not in state.data["tools"] else "the arm needs a token that reaches the bench site alone, with read scopes only")
        return 1
    page = store.pages[page_id]
    cloud_page = state.data.get("pages", {}).get(page_id, "")
    checks = {
        f"page {page['title']!r}": (page["title"], lambda text: bool(cloud_page) and re.search(rf"\b{cloud_page}\b", text) is not None),
        # Rovo search orders the Jira hits by recency: an older issue can be
        # missing from the first 30 hits of its summary. Its key proves that the index
        # holds it, by a result that links it (not an echo of the query).
        f"issue {issue_key}": (issue_key, lambda text: re.search(rf"/browse/{issue_key}\b", text) is not None),
    }
    failed = 0
    for label, (query, hit) in checks.items():
        text, error = client.call("search", {"cloudId": cloud_id, "query": query})
        ok = not error and hit(text)
        failed += not ok
        print(f"search finds {label}: {'yes' if ok else 'no'}" + (f" (error: {text[:300]})" if error else ""))
    state.data["searchReady"] = not failed
    state.save()
    return 1 if failed else 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("step", choices=["plan", "check", "jira-setup", "confluence", "jira-csv", "jira-after", "probe"])
    parser.add_argument("--store", default="~/.cache/ctxpipe-bench/flink/store", help="the vendor-JSON store of the twin")
    parser.add_argument("--out", default="~/.cache/ctxpipe-bench/flink/rovo", help="the folder of site.json, the CSV file and the plan (private: it names the site)")
    parser.add_argument("--env", default=str(ENV), help="the env file of the site and the tokens (mode 600)")
    parser.add_argument("--url", default=read_json(Path(__file__).parent / "arms.json")["arms"]["tools-rovo"]["rovo"], help="probe: the MCP server (default: `rovo` of the arm in arms.json)")
    parser.add_argument("--page", default="298781093", help="probe: a page id of the store that search must find")
    parser.add_argument("--issue", default="FLINK-25421", help="probe: an issue key of the store that search must find")
    parser.add_argument("--allow-other-content", action="store_true", help="check: the site may hold other content (the agent reads it too: search noise)")
    args = parser.parse_args(argv)
    store = Store(args.store)
    if args.step == "plan":
        return plan(store, args.out)
    state = State(args.out)
    if args.step == "jira-csv":
        return jira_csv(store, state, args.out)
    env = read_env(args.env)
    if args.step == "probe":
        return probe(state, store, env, args.url, args.page, args.issue)
    site = Site(env)
    if args.step != "check" and state.data.get("site") != site.host:
        raise SystemExit("run `check` first: site.json names no site, or another site")
    step = {"check": lambda: check(site, store, state, args.allow_other_content), "jira-setup": lambda: jira_setup(site, store, state), "confluence": lambda: confluence(site, store, state), "jira-after": lambda: jira_after(site, store, state)}
    return step[args.step]()


if __name__ == "__main__":
    sys.exit(main())
