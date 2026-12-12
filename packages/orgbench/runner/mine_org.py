"""Mine the decision-trail candidates of a user org from its records (CTX-2118).

A candidate is an issue or a pull request of GitHub, or an issue of Jira, that
a person opened after T, and whose text links records from before T. Its trail
is each record that the text links, and one more link hop from those records,
as the T5 family of the other twins (mine_flink.py). A candidate is kept when
its trail has three records or more, of two kinds (issue, pull request, Jira
issue, wiki page): the draft step wants two kinds of source.

The links that the miner follows: the URL of an issue or a pull request,
`owner/repo#N`, `repo#N` for a repository of the org, `#N` for the repository
of the text, the key of a Jira issue, and the URL of a Confluence page (by its
id, or the short form `/wiki/x/…`). The gold comes only from the refs map of
the store, so a record from after T is never gold.

The module reads only local files. Its output stays on this host: it holds
the text of the events.
"""

import base64
import json
import re

from flink_freeze import project_of
from flink_pull import github_nodes
from mine_flink import EMAIL, kind, moment

# A backport repeats the trail of its first pull request.
BACKPORT = re.compile(r"^\s*\[(?:BP|backport|v?\d+(?:\.(?:\d+|x))*)\b|\bbackport(?:ed|s)?\b", re.I)
# A template comment and a code block hold numbers that are no links.
NO_LINKS = re.compile(r"<!--.*?-->|```.*?```|\{(code|noformat)[^}]*\}.*?\{\1\}", re.S)


def page_of(short):
    """The page id of the short form of a page URL: base64 of the id, its lowest byte first, with `-` for `/` and `_` for `+`."""
    text = short.replace("-", "/").replace("_", "+")
    return str(int.from_bytes(base64.b64decode(text.ljust(-len(text) % 4 + len(text), "A")), "little"))


class Links:
    """The records that a text names, as the refs of the store, in the order of the text."""

    def __init__(self, org):
        self.owner = org["owner"]
        atlassian = org["atlassian"]
        names = "|".join(sorted(map(re.escape, org["repos"]), key=len, reverse=True))
        own = re.escape(self.owner)
        forms = [
            rf"github\.com/{own}/(?P<url>{names})/(?:issues|pull)/(?P<n1>\d+)",
            rf"(?<![\w./-])(?:{own}/)?(?P<name>{names})#(?P<n2>\d+)\b",
            r"(?<![\w/&#])#(?P<n3>\d{1,6})\b",
        ]
        if atlassian["jira"]:
            forms.append(rf"(?<![\w-])(?P<key>(?:{'|'.join(atlassian['jira'])})-\d+)\b")
        if atlassian["confluence"]:
            wiki = re.escape(f"{atlassian['site']}/wiki")
            forms.append(rf"{wiki}/(?:spaces/[^/\s]+/pages/|[^\s)\]>|]*?[?&]pageId=)(?P<page>\d+)|{wiki}/x/(?P<short>[\w-]+)")
        self.forms = re.compile("|".join(forms), re.I)
        self.repos = {name.lower(): name for name in org["repos"]}

    def __call__(self, text, repo=None):
        """The refs of `text`, a text of the repository `repo` or of no repository."""
        out = []
        for match in self.forms.finditer(NO_LINKS.sub(" ", text)):
            found = match.groupdict()
            name = found["url"] or found["name"]
            if found.get("key"):
                ref = f"jira:{found['key'].upper()}"
            elif found.get("page") or found.get("short"):
                ref = f"confluence:{found.get('page') or page_of(found['short'])}"
            elif name or repo:
                ref = f"github:{self.owner}/{self.repos[name.lower()] if name else repo}#{int(found['n1'] or found['n2'] or found['n3'])}"
            else:
                continue
            if ref not in out:
                out.append(ref)
        return out


def github_events(root, org):
    """Each issue and pull request of a person after T."""
    nodes = [(repo, section, node) for repo, section, node in github_nodes(root / "raw", org["owner"], org["since"]) if node["createdAt"] > org["t"]]
    for repo, section, node in nodes:
        if (node["author"] or {}).get("__typename") == "Bot" or BACKPORT.search(node["title"]):
            continue
        people = [c["body"] for c in node["comments"]["nodes"] if (c.get("author") or {}).get("__typename") != "Bot"]
        yield {
            "ref": f"github:{org['owner']}/{repo}#{node['number']}", "repo": repo, "id": f"{re.sub(r'[^a-z0-9]+', '-', repo.lower())}-{node['number']}",
            "pull": section == "pulls", "at": node["createdAt"], "url": node["url"], "title": node["title"], "body": node.get("body") or "", "comments": people,
        }


def jira_events(root, org):
    """Each Jira issue of a person after T."""
    atlassian = org["atlassian"]
    for path in sorted((root / "raw" / "jira" / "issues").glob("*.json")):
        issue = json.loads(path.read_text())
        fields = issue["fields"]
        if project_of(path.stem) not in atlassian["jira"] or moment(fields["created"]) <= org["t"] or (fields["creator"] or {}).get("accountType") == "app":
            continue
        people = [c["body"] for c in fields["comment"]["comments"] if (c.get("author") or {}).get("accountType") != "app"]
        yield {
            "ref": f"jira:{issue['key']}", "repo": None, "id": f"jira-{issue['key'].lower()}", "pull": False, "at": moment(fields["created"]),
            "url": f"{atlassian['site']}/browse/{issue['key']}", "title": fields["summary"], "body": fields["description"] or "", "comments": people,
        }


def vendor_url(ref, path, org):
    """The URL of a record at its vendor."""
    source, key = ref.split(":", 1)
    if source == "jira":
        return f"{org['atlassian']['site']}/browse/{key}"
    if source == "confluence":
        return f"{org['atlassian']['site']}/wiki/pages/viewpage.action?pageId={key}"
    repo, number = key.split("#")
    return f"https://github.com/{repo}/{'pull' if '/pulls/' in path else 'issues'}/{number}"


def mine(root, twin_name, org):
    """The candidates of the org below `root` (raw/, context/ and refs.json), with the counts of each step."""
    paths = json.loads((root / "refs.json").read_text())
    links = Links(org)
    events = {event["ref"]: event for event in (*github_events(root, org), *jira_events(root, org))}
    counts = {"events": len(events), "withLink": 0, "older": 0}
    texts = {}

    def text_of(ref):
        if ref not in texts:
            texts[ref] = (root / "context" / paths[ref]).read_text()
        return texts[ref]

    candidates = {}
    for ref, event in events.items():
        text = "\n\n".join([event["title"], NO_LINKS.sub(" ", event["body"]).strip(), *event["comments"]])
        named = [other for other in links(text, event["repo"]) if other != ref]
        direct = [other for other in named if other in paths]
        if not direct:
            counts["older"] += any(other not in events for other in named)
            continue
        counts["withLink"] += 1
        trail = list(direct)
        for record in direct:
            repo = re.fullmatch(r"github:[^/]+/([^#]+)#\d+", record)
            trail += [hop for hop in links(text_of(record), repo and repo[1]) if hop in paths and hop not in trail]
        if len(trail) < 3 or len({kind(paths[record]) for record in trail}) < 2:
            continue
        candidates[ref] = {
            "named": named,
            "id": f"{twin_name}-t5-{event['id']}",
            "family": "T5",
            "baseTime": event["at"],
            "events": [event["url"]],
            "titles": [EMAIL.sub("[email]", event["title"])],
            "text": EMAIL.sub("[email]", text),
            "evidence": [
                {"ref": paths[record], "kind": kind(paths[record]), "url": vendor_url(record, paths[record], org), "text": EMAIL.sub("[email]", text_of(record))}
                for record in trail
            ],
            "gold": {"records": [paths[record] for record in trail]},
        }
    # An issue and the pull request that fixes it ask about the same trail: the issue stays.
    issues = {ref for ref in candidates if not events[ref]["pull"]}
    for ref, candidate in list(candidates.items()):
        if ref not in issues and issues & set(candidate["named"]):
            del candidates[ref]
    # Two questions on the same records are not two independent tasks: the first one stays, an issue before a pull request.
    trails = set()
    for ref in sorted(candidates, key=lambda ref: ref not in issues):
        trail = frozenset(candidates[ref]["gold"]["records"])
        if trail in trails:
            del candidates[ref]
        trails.add(trail)
    for candidate in candidates.values():
        del candidate["named"]
    counts["candidates"] = len(candidates)
    return {"T": org["t"], "end": max((event["at"] for event in events.values()), default=org["t"]), "candidates": list(candidates.values())}, counts
