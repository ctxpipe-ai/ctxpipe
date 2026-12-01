"""Pull the GitLab twin of OrgBench from gitlab.com (CTX-1912, ADR-075).

The twin keeps what the GitLab GraphQL API returns: the work items (issues,
tasks, epics) and the merge requests of the projects in SCOPE, each with all
its discussions and notes. The REST notes endpoints need a token; GraphQL
serves the public notes without one. The pull keeps the live state (also the
activity after T): `freeze` makes the view at T from it, and the miner reads
the activity after T.

  python3 mine_gitlab.py pull --scope gitlab-scope.json --out DIR
  python3 mine_gitlab.py closure --scope gitlab-scope.json --out DIR
  python3 mine_gitlab.py labels --scope gitlab-scope.json --out DIR
  python3 mine_gitlab.py freeze --scope gitlab-scope.json --out DIR

`pull` writes each item to DIR/raw/items/<kind>/<project path with "__">/<iid>.json.
Each request is cached under DIR/raw/http, so a second run makes no request.
`closure` pulls each item of a scoped project or of the epic group that a
pulled item references and the pull did not get (one hop: the label filter
and the window leave such items out).
`labels` writes DIR/labels.json (the label ids of the system notes to titles).
`freeze` writes the view at T of each item created at or before T to
DIR/raw/frozen/ in the same shape, and DIR/raw/frozen/report.json with the
counts. `translate.py` writes the store (the vendor shapes of the store spec)
from it.
"""

import argparse
import collections
import html
import json
import re
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from gitlab_api import BudgetExhausted, Client

NOTE = """id body system internal createdAt updatedAt url
  author { username }
  position { filePath newPath oldPath newLine oldLine positionType }
  systemNoteMetadata { action descriptionVersion { id description } }"""
DISCUSSIONS = f"""pageInfo {{ hasNextPage endCursor }}
  nodes {{ id resolved notes(first: 50) {{ pageInfo {{ hasNextPage endCursor }} nodes {{ {NOTE} }} }} }}"""

WORK_ITEM = f"""id iid title state createdAt updatedAt closedAt webUrl confidential
  author {{ username }}
  workItemType {{ name }}
  namespace {{ fullPath }}
  widgets {{
    type
    ... on WorkItemWidgetDescription {{ description lastEditedAt lastEditedBy {{ username }} }}
    ... on WorkItemWidgetLabels {{ labels {{ nodes {{ title }} }} }}
    ... on WorkItemWidgetAssignees {{ assignees {{ nodes {{ username }} }} }}
    ... on WorkItemWidgetMilestone {{ milestone {{ title dueDate }} }}
    ... on WorkItemWidgetStartAndDueDate {{ startDate dueDate }}
    ... on WorkItemWidgetHierarchy {{
      parent {{ iid webUrl workItemType {{ name }} }}
      children(first: 100) {{ nodes {{ iid webUrl workItemType {{ name }} }} }}
    }}
    ... on WorkItemWidgetLinkedItems {{ linkedItems(first: 100) {{ nodes {{ linkType workItem {{ iid webUrl }} }} }} }}
    ... on WorkItemWidgetNotes {{ discussions(first: 30) {{ {DISCUSSIONS} }} }}
  }}"""

MERGE_REQUEST = f"""id iid title description state draft createdAt updatedAt mergedAt closedAt webUrl
  sourceBranch targetBranch mergeCommitSha
  author {{ username }} mergeUser {{ username }}
  reviewers {{ nodes {{ username }} }} approvedBy {{ nodes {{ username }} }} assignees {{ nodes {{ username }} }}
  labels {{ nodes {{ title }} }} milestone {{ title }}
  diffStats {{ path additions deletions }}
  discussions(first: 30) {{ {DISCUSSIONS} }}"""

LIST_ARGS = "first: 20, after: $after, updatedAfter: $since, updatedBefore: $until, sort: UPDATED_ASC"

PROJECT_WORK_ITEMS = f"""query($path: ID!, $after: String, $since: Time, $until: Time, $labels: [String!]) {{
  project(fullPath: $path) {{ workItems({LIST_ARGS}, labelName: $labels) {{
    pageInfo {{ hasNextPage endCursor }} nodes {{ {WORK_ITEM} }} }} }} }}"""
# A group query costs more (complexity limit 200): pages of 10.
GROUP_EPICS = f"""query($path: ID!, $after: String, $since: Time, $until: Time, $labels: [String!]) {{
  group(fullPath: $path) {{ workItems({LIST_ARGS.replace("first: 20", "first: 10")}, labelName: $labels, types: [EPIC], includeDescendants: true) {{
    pageInfo {{ hasNextPage endCursor }} nodes {{ {WORK_ITEM} }} }} }} }}"""
MERGE_REQUESTS = f"""query($path: ID!, $after: String, $since: Time, $until: Time, $labels: [String!]) {{
  project(fullPath: $path) {{ mergeRequests({LIST_ARGS}, labels: $labels) {{
    pageInfo {{ hasNextPage endCursor }} nodes {{ {MERGE_REQUEST} }} }} }} }}"""

# Items by iid, for the references of the pulled items (`closure`).
PROJECT_WORK_ITEMS_BY_IID = f"""query($path: ID!, $iids: [String!]) {{
  project(fullPath: $path) {{ workItems(first: 10, iids: $iids) {{
    pageInfo {{ hasNextPage endCursor }} nodes {{ {WORK_ITEM} }} }} }} }}"""
GROUP_WORK_ITEMS_BY_IID = f"""query($path: ID!, $iids: [String!]) {{
  group(fullPath: $path) {{ workItems(first: 10, iids: $iids) {{
    pageInfo {{ hasNextPage endCursor }} nodes {{ {WORK_ITEM} }} }} }} }}"""
MERGE_REQUESTS_BY_IID = f"""query($path: ID!, $iids: [String!]) {{
  project(fullPath: $path) {{ mergeRequests(first: 10, iids: $iids) {{
    pageInfo {{ hasNextPage endCursor }} nodes {{ {MERGE_REQUEST} }} }} }} }}"""

# The next page of the discussions of one item, and of the notes of one discussion.
MORE_WORK_ITEM_DISCUSSIONS = f"""query($path: ID!, $iid: String!, $after: String) {{
  namespace(fullPath: $path) {{ workItem(iid: $iid) {{ widgets {{ type
    ... on WorkItemWidgetNotes {{ discussions(first: 30, after: $after) {{ {DISCUSSIONS} }} }} }} }} }} }}"""
MORE_MR_DISCUSSIONS = f"""query($path: ID!, $iid: String!, $after: String) {{
  project(fullPath: $path) {{ mergeRequest(iid: $iid) {{ discussions(first: 30, after: $after) {{ {DISCUSSIONS} }} }} }} }}"""
# GitLab GraphQL has no `node(id:)`: the rest of a long thread comes from its
# first note (`note(id:)`) and the discussion of that note.
MORE_NOTES = f"""query($id: NoteID!, $after: String) {{
  note(id: $id) {{ discussion {{ notes(first: 100, after: $after) {{
    pageInfo {{ hasNextPage endCursor }} nodes {{ {NOTE} }} }} }} }} }}"""


GROUP_LABELS = """query($path: ID!, $after: String) {
  group(fullPath: $path) { labels(first: 100, after: $after, includeDescendantGroups: true, onlyGroupLabels: false) {
    pageInfo { hasNextPage endCursor } nodes { id title } } } }"""
PROJECT_LABELS = """query($path: ID!, $after: String) {
  project(fullPath: $path) { labels(first: 100, after: $after, includeAncestorGroups: false) {
    pageInfo { hasNextPage endCursor } nodes { id title } } } }"""


def dig(data, *path):
    for key in path:
        data = data[key]
    return data


class Puller:
    def __init__(self, out, budget=None):
        self.out = Path(out)
        self.client = Client(self.out / "raw" / "http", budget)
        self.errors = []

    def query(self, text, **variables):
        body = self.client.graphql(text, **variables)
        if body.get("errors"):
            raise RuntimeError(json.dumps(body["errors"])[:500])
        return body["data"]

    def listing(self, text, root, field, **variables):
        after = None
        while True:
            data = self.query(text, after=after, **variables)
            page = dig(data, root, field)
            yield from page["nodes"]
            if not page["pageInfo"]["hasNextPage"]:
                return
            after = page["pageInfo"]["endCursor"]

    def complete_notes(self, discussion):
        notes = discussion["notes"]
        while notes["pageInfo"]["hasNextPage"]:
            first = notes["nodes"][0]["id"]
            more = self.query(MORE_NOTES, id=first, after=notes["pageInfo"]["endCursor"])["note"]["discussion"]["notes"]
            notes["nodes"] += more["nodes"]
            notes["pageInfo"] = more["pageInfo"]

    def complete_discussions(self, discussions, more):
        """Read the rest of a discussions page: `more(after)` gives the next page."""
        while discussions["pageInfo"]["hasNextPage"]:
            page = more(discussions["pageInfo"]["endCursor"])
            discussions["nodes"] += page["nodes"]
            discussions["pageInfo"] = page["pageInfo"]
        for discussion in discussions["nodes"]:
            self.complete_notes(discussion)

    def work_item(self, node):
        path = node["namespace"]["fullPath"]
        for widget in node["widgets"]:
            if widget["type"] == "NOTES" and "discussions" in widget:

                def more(after):
                    data = self.query(MORE_WORK_ITEM_DISCUSSIONS, path=path, iid=node["iid"], after=after)
                    return next(w for w in data["namespace"]["workItem"]["widgets"] if w["type"] == "NOTES")["discussions"]

                self.complete_discussions(widget["discussions"], more)
        kind = "epics" if node["workItemType"]["name"] == "Epic" else "work_items"
        self.save(kind, path, node)

    def merge_request(self, path, node):
        def more(after):
            return self.query(MORE_MR_DISCUSSIONS, path=path, iid=node["iid"], after=after)["project"]["mergeRequest"]["discussions"]

        self.complete_discussions(node["discussions"], more)
        self.save("merge_requests", path, node)

    def save(self, kind, path, node):
        target = self.out / "raw" / "items" / kind / path.replace("/", "__") / f"{node['iid']}.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(node, indent=1))

    def run_list(self, job, since, until):
        kind, path, labels = job
        count = 0
        variables = dict(path=path, since=since, until=until, labels=labels)
        try:
            if kind == "merge_requests":
                for node in self.listing(MERGE_REQUESTS, "project", "mergeRequests", **variables):
                    self.merge_request(path, node)
                    count += 1
            else:
                text, root = (GROUP_EPICS, "group") if kind == "epics" else (PROJECT_WORK_ITEMS, "project")
                for node in self.listing(text, root, "workItems", **variables):
                    self.work_item(node)
                    count += 1
        except Exception as error:  # keep the other lists; report this one
            self.errors.append((job, f"{type(error).__name__}: {error}"))
            print("error", job, error, file=sys.stderr, flush=True)
        print(kind, path, labels, count, "requests", self.client.requests, flush=True)
        return count


def texts_of(node):
    """The texts of an item that can hold a reference: its description, its
    notes, and the URLs of its parent, children and linked items."""
    if node.get("description"):
        yield node["description"]
    for widget in node.get("widgets", []):
        if widget.get("description"):
            yield widget["description"]
        for field in ("parent",):
            if widget.get(field):
                yield widget[field]["webUrl"]
        for child in (widget.get("children") or {}).get("nodes", []):
            yield child["webUrl"]
        for linked in (widget.get("linkedItems") or {}).get("nodes", []):
            yield linked["workItem"]["webUrl"]
    for discussion in notes_of(node)["nodes"]:
        for note in discussion["notes"]["nodes"]:
            yield note["body"]


def missing_references(out, scope):
    """The references of the pulled items to an item of a scoped project or of
    the epic group that the pull did not get: {(kind, path): {iid}}."""
    from gitlab_refs import refs

    items = Path(out) / "raw" / "items"
    have = set()
    texts = []
    for path in items.glob("*/*/*.json"):
        kind = {"merge_requests": "mr", "epics": "epic"}.get(path.parent.parent.name, "issue")
        home = path.parent.name.replace("__", "/")
        node = json.loads(path.read_text())
        have.add((kind, home, int(node["iid"])))
        texts.append(("\n".join(texts_of(node)), home, kind == "epic"))
    scoped = {p["path"] for p in scope["projects"]}
    wanted = collections.defaultdict(set)
    for text, home, in_group in texts:
        for _, key, *_ in refs(text, home, in_group):
            kind, path, number = key
            if key in have:
                continue
            if (kind in ("issue", "mr") and path in scoped) or (kind == "epic" and (path == scope["epic_group"] or path.startswith(scope["epic_group"] + "/"))):
                wanted[(kind, path)].add(number)
    return wanted


def pull_closure(puller, scope):
    wanted = missing_references(puller.out, scope)
    jobs = []
    for (kind, path), numbers in wanted.items():
        numbers = sorted(numbers)
        # A query by iid costs more than a list page (complexity limit 200): 10 at a time.
        size = 10
        for start in range(0, len(numbers), size):
            jobs.append((kind, path, [str(n) for n in numbers[start : start + size]]))
    print("closure:", {f"{k} {p}": len(n) for (k, p), n in wanted.items()}, flush=True)

    def run(job):
        kind, path, iids = job
        try:
            if kind == "mr":
                for node in dig(puller.query(MERGE_REQUESTS_BY_IID, path=path, iids=iids), "project", "mergeRequests")["nodes"]:
                    puller.merge_request(path, node)
            else:
                text, root = (GROUP_WORK_ITEMS_BY_IID, "group") if kind == "epic" else (PROJECT_WORK_ITEMS_BY_IID, "project")
                for node in dig(puller.query(text, path=path, iids=iids), root, "workItems")["nodes"]:
                    puller.work_item(node)
        except Exception as error:
            puller.errors.append((job, f"{type(error).__name__}: {error}"))
            print("error", job, error, file=sys.stderr, flush=True)

    return jobs, run


def jobs_of(scope):
    """The lists of the scope. The label lists of a project with labels (the
    main project) go last: they are the slowest queries."""
    jobs = []
    for project in sorted(scope["projects"], key=lambda p: bool(p.get("labels"))):
        for labels in project.get("labels") or [None]:
            label_list = [labels] if labels else None
            jobs.append(("work_items", project["path"], label_list))
            jobs.append(("merge_requests", project["path"], label_list))
    for labels in scope["epic_labels"]:
        jobs.append(("epics", scope["epic_group"], [labels]))
    return jobs


def pull_labels(puller, scope):
    """The id and the title of each label of the group and the projects."""
    labels = {}
    sources = [(GROUP_LABELS, "group", scope["epic_group"])]
    sources += [(PROJECT_LABELS, "project", project["path"]) for project in scope["projects"]]
    for text, root, path in sources:
        for node in puller.listing(text, root, "labels", path=path):
            labels[node["id"].rsplit("/", 1)[1]] = node["title"]
    return labels


# The view at T. The pull holds the live item; the twin may hold only what a
# reader saw at T. The system notes tell what changed after T.
LABEL_IDS = re.compile(r"~(\d+)")
STATE_ACTIONS = {"closed": "closed", "opened": "opened", "merged": "merged"}


def login(node):
    """The login of the author of a node; GitLab shows a deleted user as `ghost`."""
    return (node.get("author") or {}).get("username") or "ghost"


def notes_of(item):
    """The discussions of an item (a merge request, or the notes widget of a work item)."""
    if "discussions" in item:
        return item["discussions"]
    for widget in item.get("widgets", []):
        if widget["type"] == "NOTES" and "discussions" in widget:
            return widget["discussions"]
    return {"nodes": []}


def widget_of(item, kind):
    return next((w for w in item.get("widgets", []) if w["type"] == kind), None)


def code_text(fragment):
    return html.unescape(re.sub(r"<[^>]+>", "", fragment))


def title_at(item, after):
    """The title at T: the `from` text of the first title change after T."""
    for note in after:
        if note["systemNoteMetadata"]["action"] == "title":
            codes = re.findall(r"<code[^>]*>(.*?)</code>", note["body"], re.S)
            if codes:
                return code_text(codes[0])
    return item["title"]


def labels_at(current, after, names):
    """The labels at T: the current labels with each label change after T undone."""
    labels = set(current)
    for note in reversed(after):
        if note["systemNoteMetadata"]["action"] != "label":
            continue
        added, _, removed = note["body"].partition(" and removed ")
        if added.startswith("removed "):
            added, removed = "", added
        for label_id in LABEL_IDS.findall(added):
            labels.discard(names.get(label_id, f"~{label_id}"))
        for label_id in LABEL_IDS.findall(removed):
            labels.add(names.get(label_id, f"~{label_id}"))
    return sorted(labels)


def freeze_item(item, kind, T, names, counts):
    """The item as a reader saw it at T, or None when it did not exist at T."""
    if item["createdAt"] > T:
        return None
    frozen = json.loads(json.dumps(item))
    discussions = notes_of(frozen)
    notes = sorted((n for d in discussions["nodes"] for n in d["notes"]["nodes"]), key=lambda n: n["createdAt"])
    before = [n for n in notes if n["createdAt"] <= T]
    after = [n for n in notes if n["createdAt"] > T and n["system"] and n.get("systemNoteMetadata")]
    flags = []
    # Notes: drop each note after T, and each comment that was edited after T.
    kept = []
    for discussion in discussions["nodes"]:
        nodes = []
        for note in discussion["notes"]["nodes"]:
            if note["createdAt"] > T:
                continue
            if not note["system"] and note["updatedAt"] > T and note["updatedAt"][:16] != note["createdAt"][:16]:
                # The body may have changed after T; GitLab keeps no note history.
                counts["comments edited after T (dropped)"] += 1
                continue
            nodes.append(note)
        if nodes:
            discussion["notes"]["nodes"] = nodes
            kept.append(discussion)
    discussions["nodes"] = kept
    # Description: the last version at or before T.
    edits = [n for n in notes if n.get("systemNoteMetadata") and n["systemNoteMetadata"]["action"] == "description"]
    if any(n["createdAt"] > T for n in edits):
        versions = [n for n in edits if n["createdAt"] <= T and (n["systemNoteMetadata"].get("descriptionVersion") or {}).get("description") is not None]
        if versions:
            text = versions[-1]["systemNoteMetadata"]["descriptionVersion"]["description"]
            counts["descriptions restored to the version at T"] += 1
        else:
            # The first edit was after T: GitLab gives no note for the original text.
            text = None
            flags.append("description_unknown_at_T")
            counts["descriptions unknown at T (dropped)"] += 1
        if kind == "merge_requests":
            frozen["description"] = text
        else:
            widget_of(frozen, "DESCRIPTION")["description"] = text
    # Title, state and labels.
    frozen["title"] = title_at(item, after)
    # The state at T. GitLab writes no system note for a merge, so a merge
    # request is merged at T when its merge time is at or before T. A close or
    # reopen note at or before T gives the rest; with no such note, the item
    # was open at T unless it is closed now and its close time is at or before T.
    states = [n for n in before if n.get("systemNoteMetadata") and n["systemNoteMetadata"]["action"] in STATE_ACTIONS]
    if item.get("mergedAt") and item["mergedAt"] <= T:
        state = "merged"
    elif states:
        state = STATE_ACTIONS[states[-1]["systemNoteMetadata"]["action"]]
    elif item.get("closedAt") and item["closedAt"] <= T and item["state"] in ("closed", "CLOSED"):
        state = "closed"
    else:
        state = "opened"
    if kind == "merge_requests":
        frozen["state"] = state
        if (item.get("mergedAt") or "") > T:
            frozen["mergedAt"] = frozen["mergeUser"] = frozen["mergeCommitSha"] = None
        if (item.get("closedAt") or "") > T:
            frozen["closedAt"] = None
        approvers = []
        for note in before:
            action = (note.get("systemNoteMetadata") or {}).get("action")
            if action == "approved" and login(note) not in approvers:
                approvers.append(login(note))
            elif action in ("unapproved", "approvals_reset"):
                approvers = [] if action == "approvals_reset" else [a for a in approvers if a != login(note)]
        frozen["approvedBy"] = {"nodes": [{"username": a} for a in approvers]}
        if any(n["systemNoteMetadata"]["action"] == "commit" for n in after):
            frozen["diffStats"] = None
            flags.append("diff_changed_after_T")
        current_labels = [label["title"] for label in item["labels"]["nodes"]]
        frozen["labels"] = {"nodes": [{"title": t} for t in labels_at(current_labels, after, names)]}
    else:
        frozen["state"] = "OPEN" if state == "opened" else "CLOSED"
        if (item.get("closedAt") or "") > T:
            frozen["closedAt"] = None
        widget = widget_of(frozen, "LABELS")
        if widget:
            current_labels = [label["title"] for label in widget["labels"]["nodes"]]
            widget["labels"]["nodes"] = [{"title": t} for t in labels_at(current_labels, after, names)]
        if any(n["systemNoteMetadata"]["action"] in ("relate", "unrelate", "relate_to_child", "relate_to_parent", "unrelate_from_child", "unrelate_from_parent") for n in after):
            # The hierarchy and the links have no history in the API: keep the
            # links that a note at or before T made, and flag the item.
            flags.append("links_changed_after_T")
    if any(n["systemNoteMetadata"]["action"] == "milestone" for n in after):
        flags.append("milestone_changed_after_T")
    frozen["updatedAt"] = max([item["createdAt"]] + [n["createdAt"] for n in before])
    frozen["twin"] = {"T": T, "flags": flags}
    for flag in flags:
        counts[flag] += 1
    return frozen


def freeze(out, T, names):
    out = Path(out)
    counts = collections.Counter()
    items = out / "raw" / "items"
    for path in sorted(items.glob("*/*/*.json")):
        kind = path.parent.parent.name
        item = json.loads(path.read_text())
        frozen = freeze_item(item, kind, T, names, counts)
        counts[f"{kind}: pulled"] += 1
        if frozen is None:
            counts[f"{kind}: created after T"] += 1
            continue
        counts[f"{kind}: frozen"] += 1
        target = out / "raw" / "frozen" / path.relative_to(items)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(frozen, indent=1))
    report = dict(sorted(counts.items()))
    (out / "raw" / "frozen" / "report.json").write_text(json.dumps(report, indent=1))
    return report


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["pull", "closure", "labels", "freeze"])
    parser.add_argument("--scope", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--workers", type=int, default=12)
    parser.add_argument("--budget", type=int, help="stop after this many requests (exit 75); a cached read is free")
    args = parser.parse_args()
    scope = json.loads(Path(args.scope).read_text())
    out = Path(args.out)
    if args.command == "freeze":
        names = json.loads((out / "labels.json").read_text()) if (out / "labels.json").exists() else {}
        print(json.dumps(freeze(out, scope["T"], names), indent=1))
        return 0
    puller = Puller(args.out, args.budget)
    if args.command == "labels":
        try:
            (out / "labels.json").write_text(json.dumps(pull_labels(puller, scope), indent=1))
        except BudgetExhausted:
            return 75
        return 0
    if args.command == "closure":
        jobs, run = pull_closure(puller, scope)
        with ThreadPoolExecutor(args.workers) as pool:
            list(pool.map(run, jobs))
        return finish(puller)
    with ThreadPoolExecutor(args.workers) as pool:
        list(pool.map(lambda job: puller.run_list(job, scope["since"], scope["until"]), jobs_of(scope)))
    return finish(puller)


def finish(puller):
    """Exit 75 when the budget stopped a list (a later burst resumes from the cache)."""
    stopped = [job for job, error in puller.errors if error.startswith("BudgetExhausted")]
    print(f"done; requests {puller.client.requests}; stopped by the budget {len(stopped)}; other errors {len(puller.errors) - len(stopped)}", flush=True)
    if stopped:
        return 75
    return 1 if puller.errors else 0


if __name__ == "__main__":
    sys.exit(main())
