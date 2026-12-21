"""Pull the GitLab twin of OrgBench from gitlab.com (CTX-1912, ADR-075).

The twin keeps what the GitLab GraphQL API returns: the work items (issues,
tasks, epics) and the merge requests of the projects in SCOPE, each with all
its discussions and notes. GraphQL serves the public notes to an anonymous
reader (the REST notes endpoints do not). The pull is anonymous only
(gitlab_api.Client), so it holds only public text. It keeps the live state
(also the activity after T): `freeze` makes the view at T from it, and the
miner reads the activity after T.

  python3 mine_gitlab.py pull --scope gitlab-scope.json --out DIR
  python3 mine_gitlab.py closure --scope gitlab-scope.json --out DIR
  python3 mine_gitlab.py visibility --scope gitlab-scope.json --out DIR
  python3 mine_gitlab.py authors --scope gitlab-scope.json --out DIR
  python3 mine_gitlab.py labels --scope gitlab-scope.json --out DIR
  python3 mine_gitlab.py confidential --scope gitlab-scope.json --out DIR
  python3 mine_gitlab.py freeze --scope gitlab-scope.json --out DIR

`pull` writes each item to DIR/raw/items/<kind>/<project path with "__">/<iid>.json.
Each request is cached under DIR/raw/http, so a second run makes no request.
`closure` pulls each item of a scoped project or of the epic group that a
pulled item references and the pull did not get (one hop: the label filter
and the window leave such items out).
`visibility` asks gitlab.com again, not from the cache, what the public sees
of each namespace of the pulled items (the visibility, and the access level
of the issues and the merge requests of a project): DIR/visibility.json. The
freeze and the miner keep only the items of a namespace that the public sees
now.
`authors` gives the GitLab login of each handbook commit that the translation
names (DIR/notes/handbook-commits.json): DIR/handbook-authors.json.
`labels` writes DIR/labels.json (the label ids of the system notes to titles).
`confidential` reads the confidential flag of each pulled work item and epic
again, not from the cache, and writes DIR/confidential.json; the freeze runs
only when that file is newer than each pulled item.
`freeze` writes the view at T of each item created at or before T to
DIR/raw/frozen/ in the same shape, and DIR/raw/frozen/report.json with the
counts. `translate_gitlab.py` writes the store (the vendor shapes of the store spec)
from it.
"""

import argparse
import collections
import html
import json
import re
import shutil
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from gitlab_api import Client, TryLater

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
  reviewers {{ nodes {{ username }} }} assignees {{ nodes {{ username }} }}
  labels {{ nodes {{ title }} }} milestone {{ title }}
  diffStats {{ path additions deletions }}
  discussions(first: 30) {{ {DISCUSSIONS} }}"""

LIST_ARGS = "first: 20, after: $after, createdAfter: $created, updatedAfter: $since, updatedBefore: $until, sort: UPDATED_ASC"

PROJECT_WORK_ITEMS = f"""query($path: ID!, $after: String, $created: Time, $since: Time, $until: Time, $labels: [String!]) {{
  project(fullPath: $path) {{ workItems({LIST_ARGS}, labelName: $labels) {{
    pageInfo {{ hasNextPage endCursor }} nodes {{ {WORK_ITEM} }} }} }} }}"""
# A group query costs more (complexity limit 200): pages of 10.
GROUP_EPICS = f"""query($path: ID!, $after: String, $created: Time, $since: Time, $until: Time, $labels: [String!]) {{
  group(fullPath: $path) {{ workItems({LIST_ARGS.replace("first: 20", "first: 10")}, labelName: $labels, types: [EPIC], includeDescendants: true) {{
    pageInfo {{ hasNextPage endCursor }} nodes {{ {WORK_ITEM} }} }} }} }}"""
# `not` takes one author (a String, not a list).
MERGE_REQUESTS = f"""query($path: ID!, $after: String, $created: Time, $since: Time, $until: Time, $labels: [String!], $notAuthor: String) {{
  project(fullPath: $path) {{ mergeRequests({LIST_ARGS}, labels: $labels, not: {{ authorUsername: $notAuthor }}) {{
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
# The confidential flag of up to 100 work items of one project or group, read
# fresh just before the freeze. An anonymous reader gets no confidential item.
ITEM_FLAGS = """query($path: ID!, $iids: [String!]) {
  %s(fullPath: $path) { workItems(first: 100, iids: $iids) { nodes { iid confidential } } } }"""
# All the children or linked items of a work item, when the list of the item
# is full (100): the pages of one widget field.
RELATION_FIELDS = {
    "children": ("WorkItemWidgetHierarchy", "iid webUrl workItemType { name }"),
    "linkedItems": ("WorkItemWidgetLinkedItems", "linkType workItem { iid webUrl }"),
}
MORE_RELATIONS = """query($path: ID!, $iid: String!, $after: String) {
  namespace(fullPath: $path) { workItem(iid: $iid) { widgets { ... on %s {
    %s(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { %s } } } } } } }"""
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


# The most pages that the lists of one item read, cached reads included (also
# the notes page that each discussion brings): more is a fault, and the list
# stops with an error. A large merge request has some hundred discussions.
MAX_ITEM_PAGES = 2000


class Pages:
    """The pages that the lists of one item (or one listing) read, cached reads included."""

    def __init__(self, limit):
        self.limit = limit
        self.read = 0
        self.seen = set()

    def next(self, name, page):
        """The cursor after `page` of the list `name`, or None at the end of the
        list. GitLab can answer an empty page with `hasNextPage: true` and no
        cursor: that is the end. Else a cursor that this list sent before (the
        first page has none), or more pages than the limit, is an error, so that
        a paging fault cannot loop on the cache without end."""
        cursor = page["pageInfo"]["endCursor"]
        self.read += 1  # `page`, also its first page and a cached read
        if self.read > self.limit:
            raise RuntimeError(f"paging stopped: list {name}, {self.read} pages read")
        self.seen.add((name, None))
        if not page["pageInfo"]["hasNextPage"] or (not cursor and not page["nodes"]):
            return None
        if (name, cursor) in self.seen or self.read >= self.limit:
            raise RuntimeError(f"paging stopped: list {name}, cursor {cursor}, {self.read} pages read")
        self.seen.add((name, cursor))
        return cursor


def dig(data, *path):
    for key in path:
        data = data[key]
    return data


class Puller:
    def __init__(self, out, budget=None):
        self.out = Path(out)
        self.client = Client(self.out / "raw" / "http", budget)
        self.errors = []
        self.lock = threading.Lock()  # for add_unavailable: the closure runs in threads

    def add_unavailable(self, keys):
        """Add keys to `unavailable`. The file is replaced whole, so a step that
        the loop kills during the write leaves the old file, not a cut one."""
        with self.lock:
            target = unavailable_file(self.out)
            target.parent.mkdir(parents=True, exist_ok=True)
            part = target.with_suffix(".part")
            part.write_text(json.dumps(sorted(keys | unavailable(self.out)), indent=1))
            part.replace(target)

    def query(self, text, fresh=False, **variables):
        body = self.client.graphql(text, fresh, **variables)
        if body.get("errors"):
            raise RuntimeError(json.dumps(body["errors"])[:500])
        return body["data"]

    def listing(self, text, root, field, **variables):
        after, pages = None, Pages(5000)  # 100,000 items: more is a fault
        while True:
            data = self.query(text, after=after, **variables)
            page = dig(data, root, field)
            yield from page["nodes"]
            after = pages.next(field, page)
            if not after:
                return

    def complete_notes(self, discussion, pages):
        notes = page = discussion["notes"]
        while after := pages.next(("notes", discussion["id"]), page):
            page = self.query(MORE_NOTES, id=notes["nodes"][0]["id"], after=after)["note"]["discussion"]["notes"]
            notes["nodes"] += page["nodes"]
            notes["pageInfo"] = page["pageInfo"]

    def complete_discussions(self, discussions, more, pages):
        """Read the rest of a discussions page: `more(after)` gives the next page."""
        page = discussions
        while after := pages.next("discussions", page):
            page = more(after)
            discussions["nodes"] += page["nodes"]
            discussions["pageInfo"] = page["pageInfo"]
        for discussion in discussions["nodes"]:
            self.complete_notes(discussion, pages)

    def work_item(self, node, closure=False, light=False):
        """Complete and save a work item. `closure`: the closure pulled it.
        `light`: keep its first page of discussions (see `light_closure`)."""
        path = node["namespace"]["fullPath"]
        pages = Pages(MAX_ITEM_PAGES)
        for widget in node["widgets"]:
            if widget["type"] == "NOTES" and "discussions" in widget:
                if light:
                    node["partial_discussions"] = more_pages(widget["discussions"])
                    continue

                def more(after):
                    data = self.query(MORE_WORK_ITEM_DISCUSSIONS, path=path, iid=node["iid"], after=after)
                    return next(w for w in data["namespace"]["workItem"]["widgets"] if w["type"] == "NOTES")["discussions"]

                self.complete_discussions(widget["discussions"], more, pages)
        for field, (widget_type, fields) in RELATION_FIELDS.items():
            widget = next((w for w in node["widgets"] if field in w), None)
            if widget and len(widget[field]["nodes"]) >= 100:
                widget[field]["nodes"] = self.all_relations(path, node["iid"], MORE_RELATIONS % (widget_type, field, fields), field, pages)
        kind = "epics" if node["workItemType"]["name"] == "Epic" else "work_items"
        self.save(kind, path, node, closure)

    def all_relations(self, path, iid, text, field, pages):
        nodes, after = [], None
        while True:
            widgets = self.query(text, path=path, iid=iid, after=after)["namespace"]["workItem"]["widgets"]
            page = next(w[field] for w in widgets if field in w)
            nodes += page["nodes"]
            after = pages.next(field, page)
            if not after:
                return nodes

    def merge_request(self, path, node, closure=False, light=False):
        """Complete and save a merge request. `closure`: the closure pulled it.
        `light`: keep its first page of discussions (see `light_closure`)."""

        def more(after):
            return self.query(MORE_MR_DISCUSSIONS, path=path, iid=node["iid"], after=after)["project"]["mergeRequest"]["discussions"]

        if light:
            node["partial_discussions"] = more_pages(node["discussions"])
        else:
            self.complete_discussions(node["discussions"], more, Pages(MAX_ITEM_PAGES))
        self.save("merge_requests", path, node, closure)

    def save(self, kind, path, node, closure=False):
        target = self.out / "raw" / "items" / kind / path.replace("/", "__") / f"{node['iid']}.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        # The mark of this anonymous-only pull: the confidential step hides an item without it.
        # A closure item has the mark `closure`: it is never a source of the closure.
        marks = {"anonymous": True, **({"closure": True} if closure else {})}
        target.write_text(json.dumps({**node, **marks}, indent=1))

    def run_list(self, job, since, until, scope):
        """The items of one list of the scope: created after `created_after`
        and updated between `since` and `until`; no merge request of `exclude_author`."""
        kind, path, labels = job
        count = 0
        variables = dict(path=path, created=scope["created_after"], since=since, until=until, labels=labels)
        try:
            if kind == "merge_requests":
                for node in self.listing(MERGE_REQUESTS, "project", "mergeRequests", notAuthor=scope["exclude_author"], **variables):
                    self.merge_request(path, node)
                    count += 1
            else:
                text, root = (GROUP_EPICS, "group") if kind == "epics" else (PROJECT_WORK_ITEMS, "project")
                for node in self.listing(text, root, "workItems", **variables):
                    self.work_item(node)
                    count += 1
        except Exception as error:  # keep the other lists; report this one
            self.errors.append((job, error))
            print("error", job, error, file=sys.stderr, flush=True)
        print(kind, path, labels, count, "requests", self.client.requests, flush=True)
        return count


def more_pages(discussions):
    """True when a discussions page, or the notes page of one of its
    discussions, has a next page."""
    return discussions["pageInfo"]["hasNextPage"] or any(d["notes"]["pageInfo"]["hasNextPage"] for d in discussions["nodes"])


def light_closure(node, T):
    """True when the closure keeps only the answer by iid of a linked item (its
    first 30 discussions, with `partial_discussions` when more pages exist): the
    item did not change after T, so its state now is its state at T. An item
    that changed after T gets each page, because the freeze needs its notes
    after T to undo them."""
    return node["updatedAt"] <= T


def texts_of(node):
    """The texts of an item that can hold a reference: its description, its
    notes, and the URLs of its parent, children and linked items."""
    if node.get("description"):
        yield node["description"]
    for widget in node.get("widgets", []):
        if widget.get("description"):
            yield widget["description"]
        if widget.get("parent"):
            yield widget["parent"]["webUrl"]
        for child in (widget.get("children") or {}).get("nodes", []):
            yield child["webUrl"]
        for linked in (widget.get("linkedItems") or {}).get("nodes", []):
            yield linked["workItem"]["webUrl"]
    for discussion in notes_of(node)["nodes"]:
        for note in discussion["notes"]["nodes"]:
            if not note.get("internal"):
                yield note["body"]


def missing_references(out, scope):
    """The references of the list items updated after T (the source of the
    trails) to an item of a scoped project or of the epic group that the pull
    did not get: {(kind, path): {iid}}. One hop: a closure item is never a
    source, so a later run does not follow its links."""
    from gitlab_refs import refs

    items = Path(out) / "raw" / "items"
    have = set()
    texts = []
    for path in items.glob("*/*/*.json"):
        kind = ref_kind(path.parent.parent.name)
        node = json.loads(path.read_text())
        home = home_of(node)
        have.add((kind, home, int(node["iid"])))
        if not node.get("closure") and node["updatedAt"] > scope["T"]:
            texts.append(("\n".join(texts_of(node)), home, kind == "epic"))
    have |= unavailable(out)
    scoped = {p["path"] for p in scope["projects"]}
    wanted = collections.defaultdict(set)
    for text, home, is_group in texts:
        for _, key, *_ in refs(text, home, is_group):
            kind, path, number = key
            if key in have:
                continue
            if (kind in ("issue", "mr") and path in scoped) or (kind == "epic" and in_group(path, scope["epic_group"])):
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

    def save_mr(path, node):
        # A reference does not bring back a merge request that the scope leaves out.
        if login(node) != scope["exclude_author"]:
            puller.merge_request(path, node, closure=True, light=light_closure(node, scope["T"]))

    def save_work_item(path, node):
        puller.work_item(node, closure=True, light=light_closure(node, scope["T"]))

    def run(job):
        kind, path, iids = job
        try:
            text, root, field, save = {
                "mr": (MERGE_REQUESTS_BY_IID, "project", "mergeRequests", save_mr),
                "epic": (GROUP_WORK_ITEMS_BY_IID, "group", "workItems", save_work_item),
                "issue": (PROJECT_WORK_ITEMS_BY_IID, "project", "workItems", save_work_item),
            }[kind]
            holder = puller.query(text, path=path, iids=iids)[root]
            # No project or group (null): the anonymous reader does not see it, or it is gone.
            nodes = holder[field]["nodes"] if holder else []
            missing = set(iids) - {node["iid"] for node in nodes}
            if missing:
                puller.add_unavailable({(kind, path, int(iid)) for iid in missing})
            for node in nodes:
                save(path, node)
        except Exception as error:
            puller.errors.append((job, error))
            print("error", job, error, file=sys.stderr, flush=True)

    return jobs, run


def unavailable_file(out):
    return Path(out) / "raw" / "unavailable.json"


def unavailable(out):
    """The linked items that the closure asked for and GitLab did not give to
    the anonymous reader (gone, moved, or hidden): {(kind, path, iid)}. The
    closure does not ask for them again; the pull has no record of them, so no
    gold comes from them."""
    path = unavailable_file(out)
    return {tuple(key) for key in json.loads(path.read_text())} if path.exists() else set()


def jobs_of(scope):
    """The lists of the scope. The label lists of a project with labels (the
    main project) go last: they are the slowest queries. A project with
    `closure_only` has no list: only `closure` pulls its items that a pulled
    item names."""
    jobs = []
    lists = [p for p in scope["projects"] if not p.get("closure_only")]
    for project in sorted(lists, key=lambda p: bool(p.get("labels"))):
        for labels in project.get("labels") or [None]:
            label_list = [labels] if labels else None
            jobs.append(("work_items", project["path"], label_list))
            jobs.append(("merge_requests", project["path"], label_list))
    for labels in scope["epic_labels"]:
        jobs.append(("epics", scope["epic_group"], [labels]))
    return jobs


def recheck_confidential(puller):
    """Read the confidential flag of each pulled work item and epic again, not
    from the cache: an item can become confidential, or public again, after the
    run that pulled it. An item that the anonymous reader no longer gets is
    confidential, and so is an item without the mark `anonymous` (an older
    client saved it, maybe with a token). The saved item gets the fresh flag; its text needs no new read,
    because the pull is anonymous (gitlab_api.Client) and holds only public text.
    DIR/confidential.json (written after this step) tells the freeze that the
    flags are newer than the items."""
    homes = collections.defaultdict(list)
    for path in sorted((puller.out / "raw" / "items").glob("*/*/*.json")):
        if path.parent.parent.name in ("work_items", "epics"):
            root = "group" if path.parent.parent.name == "epics" else "project"
            homes[(root, home_of(json.loads(path.read_text())))].append(path)
    counts = collections.Counter()
    for (root, home), paths in homes.items():
        for start in range(0, len(paths), 100):
            batch = paths[start : start + 100]
            items = [json.loads(path.read_text()) for path in batch]
            found = puller.query(ITEM_FLAGS % root, fresh=True, path=home, iids=[item["iid"] for item in items])[root]
            # No project or group (the anonymous reader no longer sees it): each item is hidden.
            nodes = found["workItems"]["nodes"] if found else []
            flags = {node["iid"]: node["confidential"] for node in nodes}
            for path, item in zip(batch, items):
                counts["checked"] += 1
                confidential = flags.get(item["iid"], True) or not item.get("anonymous")
                if confidential != item["confidential"]:
                    item["confidential"] = confidential
                    path.write_text(json.dumps(item, indent=1))
                    counts["confidential now (left out)" if confidential else "public again"] += 1
    return dict(counts)


def require_confidential_step(out):
    """Stop unless the confidential step ran after the last change of a pulled
    item: the freeze and the miner trust the saved flags only then."""
    checked = Path(out) / "confidential.json"
    newest = max((path.stat().st_mtime for path in (Path(out) / "raw" / "items").glob("*/*/*.json")), default=0)
    if not checked.exists() or checked.stat().st_mtime < newest:
        raise SystemExit("run the confidential step after the last pull")


def pull_labels(puller, scope):
    """The id and the title of each label of the group and the projects. The
    group list has the labels of each project of the group too
    (`includeDescendantGroups`), and the list of a project also gives each label
    of its ancestor groups. So only a project outside the group has its own list."""
    labels = {}
    sources = [(GROUP_LABELS, "group", scope["epic_group"])]
    sources += [(PROJECT_LABELS, "project", p["path"]) for p in scope["projects"] if not in_group(p["path"], scope["epic_group"])]
    for text, root, path in sources:
        for node in puller.listing(text, root, "labels", path=path):
            labels[node["id"].rsplit("/", 1)[1]] = node["title"]
    return labels


def pull_visibility(puller):
    """What an anonymous reader sees of each namespace of the pulled items: the
    visibility of the project or group, and for a project the access level of
    its issues and of its merge requests (a public project can keep them for
    its members)."""
    homes = sorted({home_of(json.loads(path.read_text())) for path in (puller.out / "raw" / "items").glob("*/*/*.json")})
    seen = {}
    for start in range(0, len(homes), 10):
        batch = homes[start : start + 10]
        fields = " ".join(
            f"p{i}: project(fullPath: {json.dumps(h)}) {{ visibility issuesAccessLevel {{ stringValue }} mergeRequestsAccessLevel {{ stringValue }} }}"
            f" g{i}: group(fullPath: {json.dumps(h)}) {{ visibility }}"
            for i, h in enumerate(batch)
        )
        # Access can change, so each run asks again (not from the cache).
        data = puller.query(f"{{ {fields} }}", fresh=True)
        for i, home in enumerate(batch):
            project, group = data.get(f"p{i}"), data.get(f"g{i}")
            if project:
                seen[home] = {
                    "visibility": project["visibility"],
                    "work_items": (project.get("issuesAccessLevel") or {}).get("stringValue"),
                    "merge_requests": (project.get("mergeRequestsAccessLevel") or {}).get("stringValue"),
                }
            elif group:
                seen[home] = {"visibility": group["visibility"], "epics": "PUBLIC"}
    return seen


def home_of(item):
    """The full path of the project or group of an item, from the item itself:
    the folder name of a pulled item can stand for two paths ("a__b")."""
    if item.get("namespace"):
        return item["namespace"]["fullPath"]
    return re.match(r"https://gitlab\.com/(?:groups/)?(.+?)/-/", item["webUrl"]).group(1)


def public(visibility, home, folder):
    """True when an anonymous reader sees the items of `folder` (work_items,
    merge_requests or epics) of the namespace `home` (DIR/visibility.json)."""
    seen = visibility.get(home) or {}
    return seen.get("visibility") == "public" and seen.get(folder) in ("ENABLED", "PUBLIC")


def pull_authors(puller, out):
    """The GitLab login of each handbook commit that the translation names, or None."""
    shas = json.loads((Path(out) / "notes" / "handbook-commits.json").read_text())
    authors = {}
    for start in range(0, len(shas), 20):
        batch = shas[start : start + 20]
        fields = " ".join(f'c{i}: commit(ref: "{sha}") {{ sha author {{ username }} }}' for i, sha in enumerate(batch))
        repository = puller.query(f'{{ project(fullPath: "gitlab-com/content-sites/handbook") {{ repository {{ {fields} }} }} }}')["project"]["repository"]
        for i, sha in enumerate(batch):
            authors[sha] = ((repository.get(f"c{i}") or {}).get("author") or {}).get("username")
    return authors


def ref_kind(folder):
    """The reference kind (`gitlab_refs`) of the items of a folder of raw/items."""
    return {"merge_requests": "mr", "epics": "epic"}.get(folder, "issue")


def in_group(path, root):
    """True for the group `root` and each of its subgroups."""
    return path == root or path.startswith(root + "/")


# The view at T. The pull holds the live item; the twin may hold only what a
# reader saw at T. The system notes tell what changed after T.
LABEL_IDS = re.compile(r"~(\d+)")
# GitLab writes a reopen with the action `opened` (the note body is "reopened").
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


# "marked this merge request as **ready**" (or **draft**): a title note that
# adds or removes the draft prefix of the title.
DRAFT_NOTE = re.compile(r"marked this merge request as \*\*(ready|draft)\*\*")
DRAFT_PREFIX = re.compile(r"^\s*(?:\[draft\]|\(draft\)|draft:)\s*", re.I)


def title_at(item, after):
    """The title at T: the `from` text of the first title change after T, or
    the live title, with each draft or ready note before it undone.

    GraphQL gives the note as HTML (`changed title from <code>OLD</code> to
    <code>NEW</code>`, the changed part in a span). The Markdown form of the
    same note is `changed title from **O{-L-}D** to **N{+E+}W**`: the old
    title keeps the `{- -}` part and leaves out the `{+ +}` part."""
    title, drafts = item["title"], []
    for note in after:
        if note["systemNoteMetadata"]["action"] != "title":
            continue
        draft = DRAFT_NOTE.match(note["body"])
        if draft:
            drafts.append(draft.group(1))
            continue
        codes = re.findall(r"<code[^>]*>(.*?)</code>", note["body"], re.S)
        if codes:
            title = code_text(codes[0])
            break
        markdown = re.search(r"changed title from \*\*(.*?)\*\* to \*\*", note["body"], re.S)
        if markdown:
            old = re.sub(r"\{\+.*?\+\}", "", markdown.group(1), flags=re.S)
            title = re.sub(r"\{-(.*?)-\}", r"\1", old, flags=re.S)
            break
    for made in reversed(drafts):
        # Before "ready" the title had the prefix; before "draft" it did not.
        bare = DRAFT_PREFIX.sub("", title)
        title = f"Draft: {bare}" if made == "ready" else bare
    return title


def label_change(body, names):
    """The label titles that a label system note added and removed."""
    added, _, removed = body.partition(" and removed ")
    if added.startswith("removed "):
        added, removed = "", added

    def titles(text):
        return {names.get(label_id, f"~{label_id}") for label_id in LABEL_IDS.findall(text)}

    return titles(added), titles(removed)


def labels_at(current, after, names):
    """The labels at T: the current labels with each label change after T undone."""
    labels = set(current)
    for note in reversed(after):
        if note["systemNoteMetadata"]["action"] == "label":
            added, removed = label_change(note["body"], names)
            labels = (labels - added) | removed
    return sorted(labels)


def people_at(current, after, action):
    """The people (assignees or reviewers) at T: the current ones with each
    change after T undone. `action` is the system note action (`assignee` or
    `reviewer`). A note that names no person (`removed assignee`) makes the
    value at T unknown: None."""
    people = list(current)
    for note in reversed(after):
        if note["systemNoteMetadata"]["action"] != action:
            continue
        added, removed = [], []
        # `assigned to @a and unassigned @b`, `requested review from @a and removed review request for @b`
        for part in re.split(r"\band (?=unassigned|removed review request)", note["body"]):
            names = re.findall(r"@([\w.-]+)", part)
            if part.startswith(("assigned to", "requested review from")):
                added += names
            elif part.startswith(("unassigned", "removed review request for")):
                removed += names
        if not added and not removed:
            return None
        people = [p for p in people if p not in added] + [p for p in removed if p not in people]
    return people


def relations_at(frozen, home, in_group_text, after):
    """Undo each change of the hierarchy and of the linked items after T.

    The notes name the other item (`added #12 as parent issue`, `removed child
    epic gitlab-org&5`, `marked as related to #9`). A removed parent, child or
    link comes back with the type that the note names."""
    from gitlab_refs import refs

    hierarchy = widget_of(frozen, "HIERARCHY")
    linked = widget_of(frozen, "LINKED_ITEMS")

    def key_of(text):
        found = refs(text, home, in_group_text)
        return found[0][1] if found else None

    def url_of(key):
        kind, path, number = key
        return f"https://gitlab.com/groups/{path}/-/epics/{number}" if kind == "epic" else f"https://gitlab.com/{path}/-/work_items/{number}"

    for note in reversed(after):
        action = note["systemNoteMetadata"]["action"]
        key = key_of(note["body"])
        if key is None or action not in ("relate_to_parent", "unrelate_from_parent", "relate_to_child", "unrelate_from_child", "relate", "unrelate"):
            continue
        type_name = "Epic" if (" epic" in note["body"] or key[0] == "epic") else ("Task" if " task" in note["body"] else "Issue")
        if action == "relate_to_parent" and hierarchy and hierarchy.get("parent") and key_of(hierarchy["parent"]["webUrl"]) == key:
            hierarchy["parent"] = None
        elif action == "unrelate_from_parent" and hierarchy is not None:
            hierarchy["parent"] = {"iid": str(key[2]), "webUrl": url_of(key), "workItemType": {"name": type_name}}
        elif action == "relate_to_child" and hierarchy:
            nodes = hierarchy.get("children", {}).get("nodes", [])
            hierarchy.setdefault("children", {})["nodes"] = [c for c in nodes if key_of(c["webUrl"]) != key]
        elif action == "unrelate_from_child" and hierarchy is not None:
            hierarchy.setdefault("children", {"nodes": []})["nodes"].append({"iid": str(key[2]), "webUrl": url_of(key), "workItemType": {"name": type_name}})
        elif action == "relate" and linked:
            nodes = linked.get("linkedItems", {}).get("nodes", [])
            linked["linkedItems"]["nodes"] = [n for n in nodes if key_of(n["workItem"]["webUrl"]) != key]
        elif action == "unrelate" and linked is not None:
            linked.setdefault("linkedItems", {"nodes": []})["nodes"].append({"linkType": "relates_to", "workItem": {"iid": str(key[2]), "webUrl": url_of(key)}})


# A checklist tick: GitLab writes no description version for it. The note
# escapes Markdown punctuation and gives the item text without its links.
TICK = re.compile(r"marked the checklist item \*\*(.+)\*\* as (completed|incomplete)\s*$", re.S)


def tick(text, note, undo):
    """`text` with the checklist box of a tick note set (or, with `undo`, set
    back), or None when no line of `text` has that item."""
    match = TICK.match(note["body"])
    if not match or text is None:
        return None
    item = re.sub(r"\\([!-/:-@\[-`{-~])", r"\1", match.group(1))
    done = (match.group(2) == "completed") != undo
    line = re.compile(r"^([ \t]*(?:[-*+]|\d+[.)])[ \t]+\[)[ xX~](\][ \t]+" + re.escape(item) + r"[ \t]*\r?)$", re.M)
    text, count = line.subn(lambda m: m.group(1) + ("x" if done else " ") + m.group(2), text, count=1)
    return text if count else None


def description_at(item, live, notes, T):
    """(the body at T, unknown). A description edit after T gives the last
    version at or before T, and the ticks between it and T apply again. With
    no edit after T, each tick after T is undone on the live body. A body
    edited after T with no note that says how (`lastEditedAt`) is unknown."""
    def action(note):
        return (note.get("systemNoteMetadata") or {}).get("action")

    edits = [n for n in notes if action(n) == "description"]
    ticks = [n for n in notes if action(n) == "task"]
    if any(n["createdAt"] > T for n in edits):
        versions = [n for n in edits if n["createdAt"] <= T and (n["systemNoteMetadata"].get("descriptionVersion") or {}).get("description") is not None]
        if not versions:
            # The first edit was after T: GitLab gives no note for the original text.
            return None, True
        text = versions[-1]["systemNoteMetadata"]["descriptionVersion"]["description"]
        for note in ticks:
            if versions[-1]["createdAt"] < note["createdAt"] <= T:
                text = tick(text, note, undo=False)
    elif any(n["createdAt"] > T for n in ticks):
        text = live
        for note in reversed([n for n in ticks if n["createdAt"] > T]):
            text = tick(text, note, undo=True)
    else:
        edited = (widget_of(item, "DESCRIPTION") or {}).get("lastEditedAt") if "widgets" in item else None
        if edited and edited > T:
            return None, True
        return live, False
    return text, text is None


def freeze_item(item, kind, home, T, names, counts):
    """The item as a reader saw it at T, or None when it did not exist at T or
    is not public. `home` is its project (or group) path."""
    if item["createdAt"] > T:
        return None
    if item.get("confidential"):
        # The confidential step found the item hidden from the public.
        counts["confidential items (left out)"] += 1
        return None
    if item.get("partial_discussions") and item["updatedAt"] > T:
        # The view at T needs each note after T; a partial item lacks some.
        counts["partial items changed after T (left out)"] += 1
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
            if note.get("internal"):
                counts["internal notes (left out)"] += 1
                continue
            if not note["system"] and note["updatedAt"] > T:
                # The body may have changed after T; GitLab keeps no note history.
                counts["comments edited after T (dropped)"] += 1
                continue
            nodes.append(note)
        if nodes:
            discussion["notes"]["nodes"] = nodes
            kept.append(discussion)
    discussions["nodes"] = kept
    if item.get("partial_discussions"):
        # The item did not change after T (see above), so its live title, state,
        # description, labels and people are its view at T. Its notes are only
        # the first page: a later note (a reopen, an edit) is not in them, so
        # they must not rebuild the state.
        frozen["twin"] = {"T": T, "flags": ["partial_discussions"]}
        counts["partial_discussions"] += 1
        return frozen
    # Description: the body at T.
    live = item.get("description") if kind == "merge_requests" else (widget_of(item, "DESCRIPTION") or {}).get("description")
    text, unknown = description_at(item, live, notes, T)
    if unknown:
        flags.append("description_unknown_at_T")
        counts["descriptions unknown at T (empty body)"] += 1
    elif text != live:
        counts["descriptions restored to the body at T"] += 1
    if kind == "merge_requests":
        frozen["description"] = text
    elif widget_of(frozen, "DESCRIPTION"):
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
        # GitLab takes the draft state from the title prefix.
        frozen["draft"] = bool(DRAFT_PREFIX.match(frozen["title"]))
        if (item.get("mergedAt") or "") > T:
            frozen["mergedAt"] = frozen["mergeUser"] = frozen["mergeCommitSha"] = None
        if (item.get("closedAt") or "") > T:
            frozen["closedAt"] = None
        for field, action in (("assignees", "assignee"), ("reviewers", "reviewer")):
            people = people_at([p["username"] for p in item[field]["nodes"]], after, action)
            if people is None:
                flags.append(f"{field}_unknown_at_T")
            frozen[field] = {"nodes": [{"username": p} for p in people or []]}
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
        widget = widget_of(frozen, "ASSIGNEES")
        if widget:
            people = people_at([p["username"] for p in widget["assignees"]["nodes"]], after, "assignee")
            if people is None:
                flags.append("assignees_unknown_at_T")
            widget["assignees"]["nodes"] = [{"username": p} for p in people or []]
        relations_at(frozen, home, kind == "epics", after)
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
    # A clean folder: an item that a rule now leaves out must not stay from an earlier run.
    shutil.rmtree(out / "raw" / "frozen", ignore_errors=True)
    visibility = json.loads((out / "visibility.json").read_text())
    require_confidential_step(out)
    largest_iid = collections.Counter()  # (ref kind, project or group path) -> the largest pulled iid
    for path in sorted(items.glob("*/*/*.json")):
        kind = path.parent.parent.name
        item = json.loads(path.read_text())
        home = home_of(item)
        key = (ref_kind(kind), home)
        largest_iid[key] = max(largest_iid[key], int(item["iid"]))
        if not public(visibility, home, kind):
            counts["items that an anonymous reader does not see (left out)"] += 1
            continue
        frozen = freeze_item(item, kind, home, T, names, counts)
        counts[f"{kind}: pulled"] += 1
        if frozen is None:
            counts[f"{kind}: created after T"] += 1
            continue
        counts[f"{kind}: frozen"] += 1
        if frozen.get("partial_discussions"):
            counts[f"partial discussions (first 30 only): {home}"] += 1
        target = out / "raw" / "frozen" / path.relative_to(items)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(frozen, indent=1))
    for ref, project, iid in unavailable(out):
        counts[f"unavailable linked items: {project}"] += 1
        # The link parser reads the text of a Markdown link as a reference, so a
        # job or pipeline number there (`[#15032045514](.../-/jobs/15032045514)`)
        # becomes an iid far above each item of the project (a known limit).
        if iid > largest_iid[(ref, project)] > 0:
            counts["unavailable linked items, not real (iid above the largest pulled iid of its kind and project)"] += 1
        else:
            counts["unavailable linked items, maybe real (hidden, gone, moved, or a wrong kind or project)"] += 1
    report = dict(sorted(counts.items()))
    (out / "raw" / "frozen").mkdir(parents=True, exist_ok=True)
    (out / "raw" / "frozen" / "report.json").write_text(json.dumps(report, indent=1))
    return report


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["pull", "closure", "visibility", "authors", "labels", "confidential", "freeze"])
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
    if args.command == "visibility":
        return write_json(out / "visibility.json", lambda: pull_visibility(puller))
    if args.command == "authors":
        return write_json(out / "handbook-authors.json", lambda: pull_authors(puller, out))
    if args.command == "confidential":
        return write_json(out / "confidential.json", lambda: recheck_confidential(puller))
    if args.command == "labels":
        return write_json(out / "labels.json", lambda: pull_labels(puller, scope))
    if args.command == "closure":
        jobs, run = pull_closure(puller, scope)
        with ThreadPoolExecutor(args.workers) as pool:
            list(pool.map(run, jobs))
        return finish(puller)
    # Then the items updated after `until` (an item of before T can be active
    # later), when the first window is complete. A fixed end keeps the cache key of each page.
    for since, until in ((scope["since"], scope["until"]), (scope["until"], "2100-01-01T00:00:00Z")):
        with ThreadPoolExecutor(args.workers) as pool:
            list(pool.map(lambda job: puller.run_list(job, since, until, scope), jobs_of(scope)))
        if puller.errors:
            break
    return finish(puller)


def write_json(path, make):
    """Write make() to path; exit 75 when TryLater stops it."""
    try:
        path.write_text(json.dumps(make(), indent=1))
    except TryLater:
        return 75
    return 0


def finish(puller):
    """Exit 1 when a list stopped with an error that is not TryLater (a fault
    stops the loop); else exit 75 when TryLater stopped a list (a later run
    continues from the cache)."""
    stopped = [job for job, error in puller.errors if isinstance(error, TryLater)]
    faults = len(puller.errors) - len(stopped)
    print(f"done; requests {puller.client.requests}; stopped to try later {len(stopped)}; other errors {faults}", flush=True)
    if faults:
        return 1
    return 75 if stopped else 0


if __name__ == "__main__":
    sys.exit(main())
