"""Mine the decision-trail candidates of the OrgBench Flink twin (CTX-1911, ADR-075 revision 2026-12-02).

A candidate is a post-T event, in (T, END], whose text links pre-T records
of the store: a Jira issue made after T, a dev@ thread started after T, or
a pull request opened after T. Its trail is each pre-T record that the text
links, and one more link hop from those records (as the T5 family of the
Zulip twin). A candidate is kept when its trail holds two sources or more
(GitHub pull requests and issues are one source), or GitHub records of two
repositories or more. A pull request anchor also needs a wiki page or a
mail thread in its trail, or two repositories: a pull request and the Jira
issue that it fixes is a fix, not a decision trail. Each record of the
trail is a path of the context repo, with its text and its vendor URL (the
Jira browse URL, the cwiki page URL, the lists.apache.org thread URL, or the
GitHub URL), so that the drafter and the judge panel can pick the gold (3 to
4 records) from it. The refs map gives the store ref of each path, and the
store ref gives the vendor URL. The front matter of a context document holds
the URL of its mirror shape (Linear, Slack), not the vendor URL.

The links that the miner follows:
- `FLINK-123`, and a Jira browse URL: the Jira issue (Linear shape);
- `FLIP-123`: the Confluence page of that FLIP, and the [DISCUSS] threads
  of dev@ whose subject names it;
- a cwiki URL (`pageId=`, `/spaces/FLINK/pages/ID`, `/display/FLINK/Title`):
  the Confluence page;
- a lists.apache.org thread URL: the dev@ thread (Slack shape);
- a github.com/apache/REPO/pull/N or issues/N URL: the pull request or issue.

The gold comes only from the scope of the store (flink_freeze.py keeps a
part of Jira FLINK): each record of a trail must be a record of the refs
map and a file of the context repo, else the miner stops.

The script reads only local files (raw/, store/ and the context repo), and it
makes no request. Its output stays local: it holds the raw text of the
events. The real public logins stay (CTO decision, 2026-12-01); each mail
address becomes `[email]`.

Usage:
  python3 mine_flink.py --root ~/.cache/ctxpipe-bench/flink \
    --context ~/.cache/ctxpipe-bench/flink/context \
    --refs ~/.cache/ctxpipe-bench/flink/refs.json --out candidates.json
"""

import argparse
import collections
import datetime
import json
import re
import urllib.parse
from pathlib import Path

from flink_pull import github_nodes, is_automatic

BENCH = Path(__file__).resolve().parent
PLAN = json.loads((BENCH.parent / "knowledge" / "fixtures" / "orgbench-flink-v1.plan.json").read_text())
# The URL forms of the twin, which taskset.ts reads too: a context path
# pattern and its vendor URL, and the thread URL of a mail message id.
TASKSET = json.loads((BENCH / "arms.json").read_text())["twins"]["flink-v1"]["taskset"]
T = PLAN["cutoff"]
# The end of the window of the post-T events: the end of the day of the
# last pull (2 Dec in Melbourne). The last pull ended at 2026-12-01T14:45Z,
# so no pulled event is after it.
END = "2026-12-03T00:00:00Z"
LIST = "dev@flink.apache.org"
# A release vote or its result: each release has one, and it links no decision.
ROUTINE = re.compile(r"\b(release candidate|\[RESULT\]\s*\[VOTE\]\s*release|\[ANNOUNCE\])", re.I)
# A Jira issue of a test failure or of release testing: no decision trail.
ROUTINE_LABELS = {"test-stability", "release-testing"}
ROUTINE_SUMMARY = re.compile(r"^\s*release testing", re.I)
# The wiki pages that a template links in many records (the CI guide of
# each test failure report): no trail goes through them.
BOILERPLATE = re.compile(r"/azure-pipelines--\d+\.md$")
EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\b[\w.+-]+@[\w-]+\.\.\.")


def moment(value) -> str:
    """An ISO time in UTC (Z) of a Jira time, a GitHub time or an epoch."""
    if isinstance(value, (int, float)) or (isinstance(value, str) and value.isdigit()):
        return datetime.datetime.fromtimestamp(int(value), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    parsed = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    return parsed.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def in_window(value) -> bool:
    return value is not None and T < moment(value) <= END


def frontmatter(text: str) -> dict:
    head = text.split("---")[1]
    return {k: v.strip().strip('"') for k, v in re.findall(r"^(\w+): (.*)$", head, re.M)}


class Context:
    """The pre-T records of the store, as paths of the context repo (the
    `--refs` map of store-to-context.ts)."""

    def __init__(self, root: Path, clone: Path, refs: dict):
        self.clone = clone
        # The first ref of a path is its root: store-to-context.ts writes the
        # root of a mail thread first, then each reply.
        self.urls = {}
        for ref, path in refs.items():
            self.urls.setdefault(path, vendor_url(ref, path))
        store = root / "store"
        self.jira = {ref[5:]: path for ref, path in refs.items() if ref.startswith("jira:")}
        self.pages = {ref[11:]: path for ref, path in refs.items() if ref.startswith("confluence:")}
        self.threads = {ref.split("/", 1)[1]: path for ref, path in refs.items() if ref.startswith(f"mail:{LIST}/")}
        self.github = {}
        for ref, path in refs.items():
            match = re.fullmatch(r"github:apache/([\w.-]+)#(\d+)", ref)
            if match:
                self.github[(match.group(1), int(match.group(2)))] = path
        self.page_titles, self.flips = {}, {}
        for path in (store / "confluence" / "pages").glob("*.json"):
            page = json.loads(path.read_text())
            if page["id"] not in self.pages:
                continue
            self.page_titles[page["title"].lower()] = page["id"]
            flip = re.match(r"\s*FLIP[- ](\d+)\b", page["title"], re.I)
            if flip:
                self.flips.setdefault(flip.group(1), page["id"])
        # The [DISCUSS] threads of each FLIP: its vote and result threads hold no reasons.
        self.flip_threads = collections.defaultdict(set)
        for node in json.loads((store / "mail" / LIST / "threads.json").read_text()):
            subject = node.get("subject") or ""
            if node["tid"] in self.threads and re.search(r"\[DISCUSS\]", subject, re.I):
                for flip in re.findall(r"FLIP[- ]?(\d+)", subject, re.I):
                    self.flip_threads[flip].add(self.threads[node["tid"]])

    def links(self, text: str, own: str | None = None) -> list[str]:
        """The context paths of the pre-T records that `text` links."""
        found = set()
        for key in re.findall(r"\bFLINK-\d+\b", text):
            if key != own and key in self.jira:
                found.add(self.jira[key])
        for flip in re.findall(r"\bFLIP[- ](\d+)\b", text, re.I):
            if flip in self.flips:
                found.add(self.pages[self.flips[flip]])
            found |= self.flip_threads.get(flip, set())
        for page_id in re.findall(r"cwiki\.apache\.org/confluence/(?:[^\s)\]>]*?[?&]pageId=|spaces/FLINK/pages/)(\d+)", text):
            if page_id in self.pages:
                found.add(self.pages[page_id])
        for title in re.findall(r"cwiki\.apache\.org/confluence/display/FLINK/([^\s)\]>?#]+)", text):
            page_id = self.page_titles.get(urllib.parse.unquote(title.replace("+", " ")).lower())
            if page_id:
                found.add(self.pages[page_id])
        for mid in re.findall(r"lists\.apache\.org/thread/([a-z0-9]+)", text):
            if mid in self.threads:
                found.add(self.threads[mid])
        for repo, number in re.findall(r"github\.com/apache/([\w.-]+)/(?:pull|issues)/(\d+)", text):
            path = self.github.get((repo, int(number)))
            if path:
                found.add(path)
        return sorted(ref for ref in found if not BOILERPLATE.search(ref))

    def text(self, ref: str) -> str:
        return (self.clone / ref).read_text()


def kind(ref: str) -> str:
    """The source kind of a context path: jira, wiki, mail, pulls or issues."""
    top = ref.split("/")[0]
    if top == "github":
        return ref.split("/")[1]
    return {"linear": "jira", "confluence": "wiki", "slack": "mail"}[top]


def repo_of(ref: str) -> str | None:
    return ref.split("/")[3] if ref.startswith("github/") else None


def vendor_url(ref: str, path: str) -> str:
    """The URL at its vendor of a store ref, whose context path is `path`:
    by the URL forms of the twin (arms.json), or the GitHub URL."""
    prefix, _, key = ref.partition(":")
    if prefix == "mail":
        return TASKSET["refs"]["threadUrl"].replace("$1", key.split("/", 1)[1])
    for pattern, url in TASKSET["urls"]:
        if re.fullmatch(pattern, path):
            return re.sub(pattern, url.replace("$1", r"\1"), path)
    if prefix != "github":
        raise SystemExit(f"The twin flink-v1 has no URL form for {path}")
    repo, number = re.fullmatch(r"([\w.-]+/[\w.-]+)#(\d+)", key).groups()
    return f"https://github.com/{repo}/{'pull' if path.startswith('github/pulls/') else 'issues'}/{number}"


def trail(context: Context, records: list[str], anchor_ref: str | None) -> list[str]:
    """The records and one more link hop from each of them."""
    found = list(records)
    for ref in records:
        own = frontmatter(context.text(ref)).get("identifier") if ref.startswith("linear/") else None
        for hop in context.links(context.text(ref), own):
            if hop not in found and hop != anchor_ref:
                found.append(hop)
    return found


def jira_anchors(root: Path):
    for path in sorted((root / "raw" / "jira" / "issues").glob("*.json")):
        issue = json.loads(path.read_text())
        fields = issue["fields"]
        if not in_window(fields["created"]):
            continue
        if ROUTINE_LABELS & set(fields.get("labels") or []) or ROUTINE_SUMMARY.search(fields.get("summary") or ""):
            continue
        comments = [c for c in (fields.get("comment") or {}).get("comments", []) if in_window(c["created"])]
        text = "\n\n".join([
            f"Summary: {fields.get('summary') or ''}",
            fields.get("description") or "",
            *(f"Comment by {(c.get('author') or {}).get('name', '?')}:\n{c.get('body') or ''}" for c in comments),
        ])
        yield {
            "key": issue["key"],
            "own": issue["key"],
            "at": moment(fields["created"]),
            "url": f"https://issues.apache.org/jira/browse/{issue['key']}",
            "title": fields.get("summary") or "",
            "text": text,
        }


def mail_anchors(root: Path):
    folder = root / "raw" / "mail" / LIST / "messages"
    messages = [json.loads(p.read_text()) for p in sorted(folder.glob("*.json"))]
    messages = [m for m in messages if "id" in m and not is_automatic(m)]
    by_message_id = {m.get("message-id", "").strip(): m for m in messages}
    threads = collections.defaultdict(list)
    for message in messages:
        # The root of a message: its first known ancestor of the references.
        refs = re.findall(r"<[^>]+>", (message.get("references") or "") + " " + (message.get("in-reply-to") or ""))
        top = next((by_message_id[r] for r in refs if r in by_message_id), message)
        while True:
            parents = re.findall(r"<[^>]+>", (top.get("in-reply-to") or ""))
            parent = by_message_id.get(parents[0]) if parents else None
            if not parent or parent is top:
                break
            top = parent
        threads[top["id"]].append(message)
    for root_id, items in threads.items():
        items.sort(key=lambda m: int(m["epoch"]))
        first = items[0]
        if not in_window(first["epoch"]) or ROUTINE.search(first.get("subject") or ""):
            continue
        within = [m for m in items if in_window(m["epoch"])]
        text = "\n\n".join(f"Mail from {m.get('from')}, subject {m.get('subject')}:\n{m.get('body') or ''}" for m in within)
        yield {
            "key": root_id,
            "own": None,
            "at": moment(first["epoch"]),
            "url": f"https://lists.apache.org/thread/{root_id}",
            "title": first.get("subject") or "",
            "text": text,
        }


def github_anchors(root: Path):
    for repo, section, node in github_nodes(root / "raw"):
        # A backport repeats the trail of its first pull request.
        if section != "pulls" or not in_window(node["createdAt"]) or re.match(r"\s*\[BP[- ]", node["title"]):
            continue
        comments = [c.get("body") or "" for c in node.get("comments", {}).get("nodes", []) if in_window(c.get("createdAt"))]
        yield {
            "key": f"{repo}-{node['number']}",
            "own": None,
            "at": moment(node["createdAt"]),
            "url": node["url"],
            "title": node["title"],
            "text": "\n\n".join([f"Pull request {node['title']}", node.get("body") or "", *comments]),
        }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True, help="the Flink folder: raw/ and store/")
    parser.add_argument("--context", type=Path, required=True, help="the context repo at T")
    parser.add_argument("--refs", type=Path, required=True, help="the store ref → context path map (store-to-context.ts --refs)")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    context = Context(args.root, args.context, json.loads(args.refs.read_text()))
    candidates = []
    stats = collections.Counter()
    for source, anchors in (("jira", jira_anchors(args.root)), ("mail", mail_anchors(args.root)), ("pulls", github_anchors(args.root))):
        for anchor in anchors:
            stats[f"{source}: anchors"] += 1
            records = context.links(anchor["text"], anchor["own"])
            if not records:
                continue
            stats[f"{source}: with a link"] += 1
            anchor_ref = context.jira.get(anchor["own"]) if anchor["own"] else None
            found = trail(context, records, anchor_ref)
            kinds = {kind(ref) for ref in found}
            # GitHub pull requests and issues are one source.
            systems = {"github" if k in ("pulls", "issues") else k for k in kinds}
            repos = {repo_of(ref) for ref in found} - {None}
            if len(systems) < 2 and len(repos) < 2:
                continue
            # A pull request and the Jira issue that it fixes is a fix, not a
            # decision trail: a pull request needs a wiki page or a thread.
            if source == "pulls" and not kinds & {"wiki", "mail"} and len(repos) < 2:
                continue
            stats[f"{source}: trail of two sources or repos"] += 1
            evidence = []
            for ref in found:
                text = context.text(ref)
                evidence.append({"ref": ref, "kind": kind(ref), "url": context.urls[ref], "text": EMAIL.sub("[email]", text)})
            candidates.append({
                "id": f"flink-t5-{source}-{anchor['key'].lower()}",
                "family": "T5",
                "baseTime": anchor["at"],
                "events": [anchor["url"]],
                # The title of the event: the drafter must not copy it.
                "titles": [EMAIL.sub("[email]", anchor["title"])],
                "text": EMAIL.sub("[email]", anchor["text"]),
                "evidence": evidence,
                "gold": {"records": found, "direct": records, "kinds": sorted(kinds), "repos": sorted(repos)},
            })
    # The gold of a task must be in the scope of the store, which the mocks
    # and the context repo serve.
    scoped = set(json.loads(args.refs.read_text()).values())
    outside = sorted({ref for c in candidates for ref in c["gold"]["records"] if ref not in scoped or not (args.context / ref).is_file()})
    if outside:
        raise SystemExit(f"{len(outside)} gold records are outside the scope of the store, for example {outside[:3]}")
    scope = json.loads((args.root / "store" / "manifest.json").read_text())["jira"].get("scope")
    args.out.write_text(json.dumps({"T": T, "end": END, "jiraScope": scope, "candidates": candidates}, indent=1))
    print(json.dumps(dict(sorted(stats.items())), indent=1))
    trail_sizes = collections.Counter(min(len(c["gold"]["records"]), 10) for c in candidates)
    print(json.dumps({"candidates": len(candidates), "trailSize": dict(sorted(trail_sizes.items()))}))


if __name__ == "__main__":
    main()
