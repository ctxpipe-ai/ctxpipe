"""Mine the decision-trail candidates of a user org from its GitHub records (CTX-2118).

A candidate is an issue or a pull request that a person opened after T, whose
text links records from before T. Its trail is each record that the text
links, and one more link hop from those records, as the T5 family of the
other twins (mine_flink.py). A candidate is kept when its trail has three
records or more, of two kinds (issue, pull request) or of two repositories.

The links that the miner follows: the URL of an issue or a pull request,
`owner/repo#N`, `repo#N` for a repository of the org, and `#N` for the
repository of the text. The gold comes only from the refs map of the store,
so a record from after T is never gold.

The module reads only local files. Its output stays on this host: it holds
the text of the events.
"""

import json
import re

from flink_pull import github_nodes

EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
# A backport repeats the trail of its first pull request.
BACKPORT = re.compile(r"^\s*\[(?:BP|backport|v?\d+(?:\.(?:\d+|x))*)\b|\bbackport(?:ed|s)?\b", re.I)
# A template comment and a code block hold numbers that are no links.
NO_LINKS = re.compile(r"<!--.*?-->|```.*?```", re.S)


def links(text, repo, owner, repos):
    """The issues and pull requests that `text` (a text of `repo`) names, as (repository, number), in the order of the text."""
    names = "|".join(sorted(map(re.escape, repos), key=len, reverse=True))
    own = re.escape(owner)
    found = re.finditer(
        rf"github\.com/{own}/(?P<url>{names})/(?:issues|pull)/(?P<n1>\d+)"
        rf"|(?<![\w./-])(?:{own}/)?(?P<name>{names})#(?P<n2>\d+)\b"
        r"|(?<![\w/&#])#(?P<n3>\d{1,6})\b",
        NO_LINKS.sub(" ", text), re.I,
    )
    case = {name.lower(): name for name in repos}
    out = []
    for match in found:
        name = match["url"] or match["name"]
        ref = (case[name.lower()] if name else repo, int(match["n1"] or match["n2"] or match["n3"]))
        if ref not in out:
            out.append(ref)
    return out


def event_text(node, end):
    """The text of an event: its body and the comments that people wrote on it."""
    people = [c["body"] for c in node["comments"]["nodes"] if (c.get("author") or {}).get("__typename") != "Bot" and c["createdAt"] <= end]
    return "\n\n".join([node["title"], NO_LINKS.sub(" ", node.get("body") or "").strip(), *people])


def mine(root, twin_name, owner, repos, since, t):
    """The candidates of the org below `root` (raw/, context/ and refs.json), with the counts of each step."""
    refs = json.loads((root / "refs.json").read_text())
    paths = {}
    for ref, path in refs.items():
        repo, number = re.fullmatch(r"github:[^/]+/([^#]+)#(\d+)", ref).groups()
        paths[(repo, int(number))] = path
    nodes = [(repo, kind, node) for repo, kind, node in github_nodes(root / "raw", owner, since) if node["createdAt"] > t]
    end = max((node["createdAt"] for _, _, node in nodes), default=t)
    events = {
        (repo, node["number"]): (kind, node) for repo, kind, node in nodes
        if (node["author"] or {}).get("__typename") != "Bot" and not BACKPORT.search(node["title"])
    }
    counts = {"events": len(events), "withLink": 0, "older": 0, "sameAsIssue": 0, "sameTrail": 0}
    texts = {}

    def text_of(ref):
        if ref not in texts:
            texts[ref] = (root / "context" / paths[ref]).read_text()
        return texts[ref]

    candidates = {}
    for key, (kind, node) in events.items():
        repo, number = key
        text = event_text(node, end)
        named = links(text, repo, owner, repos)
        direct = [ref for ref in named if ref in paths]
        if not direct:
            counts["older"] += any(ref not in events and ref != key for ref in named)
            continue
        counts["withLink"] += 1
        trail = list(direct)
        for ref in direct:
            trail += [hop for hop in links(text_of(ref), ref[0], owner, repos) if hop in paths and hop not in trail]
        kinds = {paths[ref].split("/")[1] for ref in trail}
        if len(trail) < 3 or (len(kinds) < 2 and len({name for name, _ in trail}) < 2):
            continue
        candidates[key] = {
            "named": named,
            "id": f"{twin_name}-t5-{re.sub(r'[^a-z0-9]+', '-', repo.lower())}-{number}",
            "family": "T5",
            "baseTime": node["createdAt"],
            "events": [node["url"]],
            "titles": [EMAIL.sub("[email]", node["title"])],
            "text": EMAIL.sub("[email]", text),
            "evidence": [
                {"ref": paths[ref], "kind": paths[ref].split("/")[1], "url": f"https://github.com/{owner}/{ref[0]}/{'pull' if '/pulls/' in paths[ref] else 'issues'}/{ref[1]}", "text": EMAIL.sub("[email]", text_of(ref))}
                for ref in trail
            ],
            "gold": {"records": [paths[ref] for ref in trail]},
        }
    # An issue and the pull request that fixes it ask about the same trail: the issue stays.
    issues = {key for key in candidates if events[key][0] == "issues"}
    for key, candidate in list(candidates.items()):
        if key not in issues and issues & set(candidate["named"]):
            counts["sameAsIssue"] += 1
            del candidates[key]
    # Two questions on the same records are not two independent tasks: the first one stays, an issue before a pull request.
    trails = set()
    for key in sorted(candidates, key=lambda key: key not in issues):
        trail = frozenset(candidates[key]["gold"]["records"])
        if trail in trails:
            counts["sameTrail"] += 1
            del candidates[key]
        trails.add(trail)
    for candidate in candidates.values():
        del candidate["named"]
    counts["candidates"] = len(candidates)
    return {"T": t, "end": end, "candidates": list(candidates.values())}, counts
