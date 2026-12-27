"""The source twin of the OrgBench arm `tools` (ADR-075, revision 2026-12-01).

The arm `tools` has the org repositories in its workspace, and reads the
issues, the pull requests and the chat through the vendor tools: the GitHub
MCP server and the Zulip REST API. The real services hold the answers after
T, so this server serves the frozen snapshot instead, in the vendor's JSON
shapes:

- GitHub Enterprise: `/api/v3` (REST) and `/api/graphql` (only the queries
  of the pinned GitHub MCP server that read issues and pull requests),
- Zulip: `/api/v1`.

It reads the Markdown of the context repo at the SHA of B1+ (`github/` and
`chat/` of the corpus), so the content is the content of B1+, and only the
access changes. The frontmatter of each file comes from
CORPUS/frontmatter.json, which twin-frontmatter.ts writes on the host. It
makes no outgoing request. It uses only the standard library, because it runs
in a plain Python image of the trial (see source-tools.yaml). Each request is
counted in OUT/calls.json.

  python source_twin.py --data CORPUS --port 80 [--out DIR]
"""

import argparse
import base64
import collections
import datetime
import hashlib
import html
import http.server
import json
import math
import os
import re
import threading
import urllib.parse
from pathlib import Path

GITHUB_WEB = "https://github.com"
ZULIP_REALM = "https://chat.zulip.org"
# The pinned GitHub MCP server asks for these scopes of a classic token.
SCOPES = "repo, read:org, read:user"
# GitHub returns at most 1,000 results of a search.
SEARCH_LIMIT = 1000


def without_frontmatter(text):
    """The Markdown of a file of the context repo after its frontmatter.

    The twin reads the frontmatter from `frontmatter.json` (twin-frontmatter.ts
    writes it on the host with the YAML parser of the mirrors), so it needs no
    YAML parser in the plain Python image of the trial.
    """
    if not text.startswith("---\n"):
        return text
    return text[text.index("\n---\n", 3) + 5 :]


# The Markdown of the mirrors (`renderGithubIssue`, `renderGithubPullRequest`)
# and of the chat export (`renderZulipChat`).

ISO = r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z"
COMMENT = re.compile(rf"^### ({ISO}) · (.+)$", re.M)
REVIEW = re.compile(rf"^### (.+?) — ([A-Z_]+)\n\n({ISO}|unknown time)\n\n", re.M)
CHAT_MESSAGE = re.compile(rf"^### (.+?) · ({ISO})$", re.M)
LOCATION = re.compile(r"\A`([^`\n]+?)(?::(\d+))?`\n\n")


def actor(line):
    """The login and the type of an actor line (`login`, or `login (bot)`)."""
    line = line.strip()
    return (line[:-6], "Bot") if line.endswith(" (bot)") else (line, "User")


def section(text, name, header):
    """The start of section `name` (its heading is followed by an entry that matches `header`), or None."""
    for match in re.finditer(rf"^## {name}\n\n", text, re.M):
        rest = text[match.end() :]
        rest = re.sub(r"\A_\d+ older comments? (?:is|are) not mirrored\.[^\n]*_\n\n", "", rest)
        if header.match(rest):
            return match.start()
    return None


def entries(text, header):
    """The entries of a section: each match of `header` with the text up to the next one."""
    matches = list(header.finditer(text))
    return [(m, text[m.end() : matches[k + 1].start() if k + 1 < len(matches) else len(text)].strip("\n")) for k, m in enumerate(matches)]


def body_of(text, title):
    """The body of an item: the text after its title heading, with no placeholder."""
    text = text.lstrip("\n")
    heading = f"# {title.strip()}" if title else None
    if heading and text.startswith(heading):
        text = text[len(heading) :]
    elif text.startswith("# "):
        text = text.split("\n", 1)[1] if "\n" in text else ""
    body = text.strip("\n")
    return "" if body in ("_No description._",) else body


def number_of(login):
    """A stable numeric id for an account: the number of a pseudonym, else a hash."""
    match = re.fullmatch(r"person-(\d+)", login)
    return int(match.group(1)) if match else stable_id(login) % 10**8


def stable_id(*parts):
    return int(hashlib.sha256("\0".join(map(str, parts)).encode()).hexdigest()[:12], 16)


def iso(value):
    return value if value is None or isinstance(value, str) else str(value)


def epoch(value):
    return int(datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp())


def parse_github(path, text, meta):
    """One issue or pull request of the mirrors, as a record; `meta` is its frontmatter."""
    rest = without_frontmatter(text)
    if meta.get("type") not in ("issue", "pull_request"):
        return None
    pull = meta["type"] == "pull_request"
    starts = [s for s in (section(rest, "Comments", COMMENT), section(rest, "Reviews", REVIEW), section(rest, "Conversation", COMMENT), section(rest, "Closed by", re.compile(r"^- "))) if s is not None]
    body_text = rest[: min(starts)] if starts else rest
    comments, review_comments, reviews = [], [], []
    for name in ("Comments", "Conversation"):
        start = section(rest, name, COMMENT)
        if start is None:
            continue
        end = min([s for s in starts if s > start] or [len(rest)])
        for match, entry in entries(rest[start:end], COMMENT):
            login, kind = actor(match.group(2))
            location = LOCATION.match(entry + "\n\n")
            item = {"at": match.group(1), "login": login, "type": kind}
            if location and name == "Conversation":
                item.update(path=location.group(1), line=int(location.group(2)) if location.group(2) else None, body=entry[location.end() :].strip("\n") if len(entry) > location.end() else "")
                review_comments.append(item)
            else:
                item["body"] = entry
                comments.append(item)
    start = section(rest, "Reviews", REVIEW)
    if start is not None:
        end = min([s for s in starts if s > start] or [len(rest)])
        for match, entry in entries(rest[start:end], REVIEW):
            login, kind = actor(match.group(1))
            when = match.group(3)
            reviews.append({"at": None if when == "unknown time" else when, "login": login, "type": kind, "state": match.group(2), "body": "" if entry.strip() == "_No review body._" else entry})
    owner, repo = meta["repository"].split("/")
    return {
        "kind": "pull" if pull else "issue",
        "path": path,
        "owner": owner,
        "repo": repo,
        "number": meta["number"],
        "meta": meta,
        "title": meta.get("title") or "",
        "body": body_of(body_text, meta.get("title") or ""),
        "comments": comments,
        "reviewComments": review_comments,
        "reviews": reviews,
    }


def parse_topic(path, text, meta):
    """One chat topic of the export, as a record with its messages; `meta` is its frontmatter."""
    rest = without_frontmatter(text)
    if meta.get("type") != "topic":
        return None
    messages = []
    for match, entry in entries(rest, CHAT_MESSAGE):
        login, _ = actor(match.group(1))
        messages.append({"login": login, "at": match.group(2), "content": entry})
    return {"path": path, "meta": meta, "messages": messages}


# Search: the AND of the words of a query, ranked by BM25 with more weight on
# the title. Zulip matches each form with the same stem; GitHub matches the
# forms of its own word model (`github_word_pattern`).

WORD = re.compile(r"[a-z0-9]+")
SUFFIXES = ("ings", "ing", "ies", "ied", "ers", "er", "edly", "ed", "es", "s", "ly", "ments", "ment", "ions", "ion", "y", "e")


def stem(word):
    for suffix in SUFFIXES:
        if word.endswith(suffix) and len(word) - len(suffix) >= 3:
            return word[: -len(suffix)]
    return word


def word_pattern(word):
    """The forms of `word`: its stem with a short suffix (a word of 1 or 2 letters only as itself)."""
    base = stem(word)
    tail = r"[a-z]{0,5}" if len(base) >= 3 else ""
    return re.compile(rf"(?<![a-z0-9]){re.escape(base)}{tail}(?![a-z0-9])")


# A GitHub query word: letters and digits, also joined by `_` or `.` (an
# identifier or a file name, for example `update_message` or `model.py`).
GITHUB_WORD = re.compile(r"[a-z0-9]+(?:[._][a-z0-9]+)*")


def github_forms(word):
    """The forms of the text that a GitHub query word matches.

    GitHub matches the word itself and, when the word is a base form, its
    inflections and a few derived words: `proxy` matches `proxies` and
    `proxied`, `rename` matches `renamed` and `renaming`, `quick` matches
    `quickly`, `easy` matches `easier`, `duplicate` matches `duplication`.
    An inflection matches only itself (`renamed` does not match `rename`),
    and a word is no prefix (`per` does not match `person`). A replay of
    real queries against GitHub showed this ([CTX-1901](https://linear.app/ctxpipe/issue/CTX-1901)).
    """
    forms = {word, word + "s", word + "es", word + "ed", word + "d", word + "ing", word + "er", word + "ers", word + "est", word + "ly"}
    if word.endswith("e"):
        forms |= {word[:-1] + "ing", word[:-1] + "er"}
    if word.endswith("y"):
        forms |= {word[:-1] + "ies", word[:-1] + "ied", word[:-1] + "ier", word[:-1] + "iest", word[:-1] + "ily"}
    if word.endswith("ate"):
        forms |= {word[:-1] + "ion", word[:-1] + "ions"}
    if re.search(r"[^aeiou][aeiou][bdgklmnprt]$", word):
        forms |= {word + word[-1] + "ed", word + word[-1] + "ing"}
    return forms


def github_form_alternation(word):
    """A regex group of the forms of one GitHub query word. A word with `_` or `.` matches only as itself."""
    if re.search(r"[._]", word):
        return re.escape(word)
    return "(?:" + "|".join(re.escape(f) for f in sorted(github_forms(word), key=len, reverse=True)) + ")"


def github_word_pattern(word):
    """The pattern of one GitHub query word in the text.

    A `_` of the text separates words (`duplicate_counts` holds `duplicate`),
    but a query word with `_` or `.` matches only a whole word of the text.
    """
    edge = "a-z0-9_" if re.search(r"[._]", word) else "a-z0-9"
    return re.compile(rf"(?<![{edge}]){github_form_alternation(word)}(?![{edge}])")


def github_phrase_pattern(phrase):
    """The pattern of a quoted GitHub phrase: its words in order, with any punctuation or space between them.

    `"dm including"` matches `dm-including`, and `"reverse proxy"` matches `reverse-proxies`.
    """
    words = GITHUB_WORD.findall(phrase.lower())
    if not words:
        return None
    return re.compile(r"(?<![a-z0-9])" + r"[^a-z0-9]+".join(github_form_alternation(w) for w in words) + r"(?![a-z0-9])")


def normal(text):
    return re.sub(r"\s+", " ", text.lower())


class Snapshot:
    """The records of the corpus: issues and pull requests by repository and number, chat topics and messages."""

    def __init__(self, data):
        self.items = {}
        self.topics = []
        self.messages = []
        metas = json.loads((data / "frontmatter.json").read_text())
        for file in sorted((data / "github").rglob("*.md")):
            path = str(file.relative_to(data))
            record = parse_github(path, file.read_text(errors="replace"), metas.get(path) or {})
            if record:
                self.items[(record["owner"].lower(), record["repo"].lower(), record["number"])] = record
        for record in self.items.values():
            # The search text of each field, in lower case.
            record["text"] = {
                "title": normal(record["title"]),
                "body": normal(record["body"]),
                "comments": normal(" ".join(c["body"] for c in record["comments"] + record["reviewComments"]) + " " + " ".join(r["body"] for r in record["reviews"])),
            }
        for file in sorted((data / "chat").rglob("*.md")):
            path = str(file.relative_to(data))
            topic = parse_topic(path, file.read_text(errors="replace"), metas.get(path) or {})
            if topic:
                self.topics.append(topic)
        self.assign_message_ids()
        self.channels = {}
        for topic in self.topics:
            meta = topic["meta"]
            self.channels.setdefault(meta["channelId"], {"stream_id": meta["channelId"], "name": str(meta["channel"])})
        self.messages.sort(key=lambda m: m["id"])
        self.message_by_id = {m["id"]: m for m in self.messages}

    def assign_message_ids(self):
        """The id of each message: the real id of the first message of a topic, and an id from the time for each next one.

        The export keeps only the id of the first message. Zulip gives ids in
        the order of time, so each next message gets the id of its time on
        the line between the first messages of the topics, and an id that no
        other message has.
        """
        anchors = sorted((epoch(t["messages"][0]["at"]), t["meta"]["firstMessageId"]) for t in self.topics if t["messages"])
        used = {anchor_id for _, anchor_id in anchors}

        def interpolate(moment):
            if not anchors:
                return 1
            if len(anchors) == 1:
                return anchors[0][1]
            for (t0, i0), (t1, i1) in zip(anchors, anchors[1:]):
                if moment <= t1 or (t1, i1) == anchors[-1]:
                    slope = (i1 - i0) / (t1 - t0) if t1 > t0 else 0
                    return round(i0 + (moment - t0) * slope)
            return anchors[-1][1]

        for topic in self.topics:
            meta = topic["meta"]
            previous = None
            for index, message in enumerate(topic["messages"]):
                if index == 0:
                    message_id = meta["firstMessageId"]
                else:
                    message_id = max(interpolate(epoch(message["at"])), previous + 1)
                    while message_id in used:
                        message_id += 1
                    used.add(message_id)
                previous = message_id
                message.update(id=message_id, topic=str(meta["topic"]), channelId=meta["channelId"], channel=str(meta["channel"]), timestamp=epoch(message["at"]))
                message["text"] = normal(message["content"] + " " + message["topic"])
                self.messages.append(message)


def github_text(record, fields):
    """The search text of a GitHub record in `fields`, after `#NUMBER`: a number of the query matches the number of the item, as on GitHub."""
    return f"#{record['number']} " + " ".join(record["text"][f] for f in fields)


def text_match(joined, words, phrases):
    """Whether each word (any of its alternatives) and each phrase pattern is in the text."""
    return all(any(p.search(joined) for p in alternatives) for alternatives in words) and all(p.search(joined) for p in phrases)


def bm25(records, words, fields, weights):
    """The BM25 score of each record for the words, over the weighted fields."""
    if not records:
        return {}
    lengths = {id(r): sum(weights[f] * len(r["text"][f]) / 6 for f in fields) for r in records}
    average = sum(lengths.values()) / len(records) or 1
    scores = collections.defaultdict(float)
    for alternatives in words:
        counts = {}
        for r in records:
            n = sum(weights[f] * len(p.findall(r["text"][f])) for f in fields for p in alternatives)
            if n:
                counts[id(r)] = n
        idf = math.log(1 + (len(records) - len(counts) + 0.5) / (len(counts) + 0.5))
        for key, n in counts.items():
            scores[key] += idf * n * 2.2 / (n + 1.2 * (0.25 + 0.75 * lengths[key] / average))
    return scores


# GitHub

def query_tokens(q):
    """The tokens of a search query: words, quoted phrases, `key:value` qualifiers, negations and OR.

    As on GitHub, `-` negates only a qualifier (`-label:bug`): before a word
    or a phrase it has no effect, and `NOT` negates the next word or phrase.
    """
    tokens = []
    for match in re.finditer(r'(-?)(?:([\w-]+):)?("([^"]*)"|[^\s()"]+)|"([^"]*)"|[()]', q):
        if match.group(0) in "()":
            continue
        negated, key, value = match.group(1) == "-", match.group(2), match.group(4) if match.group(4) is not None else match.group(3)
        if not key:
            negated = False
        if match.group(5) is not None:
            tokens.append({"phrase": match.group(5), "negated": False})
        elif key:
            tokens.append({"key": key.lower(), "value": value, "negated": negated})
        elif value == "OR":
            tokens.append({"or": True})
        elif value == "NOT":
            tokens.append({"not": True})
        elif value == "AND":
            continue
        elif match.group(3).startswith('"'):
            tokens.append({"phrase": value, "negated": negated})
        else:
            tokens.append({"word": value, "negated": negated})
    # NOT applies to the next token.
    out = []
    for token in tokens:
        if out and out[-1].get("not"):
            out.pop()
            token = {**token, "negated": True}
        out.append(token)
    return [t for t in out if not t.get("not")]


def compare(value, condition):
    """Whether `value` (a time or a number) meets a qualifier condition: `>x`, `>=x`, `<x`, `<=x`, `a..b` or `x`.

    A date names its whole day: the time is cut to the length of the date.
    """
    if value is None:
        return False
    number = isinstance(value, int)
    convert = int if number else str
    cut = (lambda v, other: v) if number else (lambda v, other: v[: len(other)])
    try:
        if ".." in condition:
            low, high = condition.split("..", 1)
            return (low in ("", "*") or cut(value, low) >= convert(low)) and (high in ("", "*") or cut(value, high) <= convert(high))
        for op in (">=", "<=", ">", "<"):
            if condition.startswith(op):
                other = convert(condition[len(op) :])
                v = cut(value, other)
                return {">=": v >= other, "<=": v <= other, ">": v > other, "<": v < other}[op]
        return cut(value, condition) == convert(condition)
    except ValueError:
        return False


class GitHub:
    def __init__(self, snapshot):
        self.snapshot = snapshot
        self.records = list(snapshot.items.values())
        # The API base and the URL of the request in handling: the links of the answers name them.
        self.request = threading.local()

    @property
    def api(self):
        return getattr(self.request, "api", "http://localhost/api/v3")

    # The JSON shapes of the REST API.

    def user(self, login, kind="User"):
        if login is None:
            return None
        return {"login": login, "id": number_of(login), "node_id": f"U_{number_of(login)}", "type": kind, "site_admin": False, "html_url": f"{GITHUB_WEB}/{login}", "url": f"{self.api}/users/{login}"}

    def repo(self, owner, name):
        return {
            "id": stable_id(owner, name) % 10**9,
            "node_id": f"R_{stable_id(owner, name) % 10**9}",
            "name": name,
            "full_name": f"{owner}/{name}",
            "private": False,
            "visibility": "public",
            "owner": self.user(owner, "Organization"),
            "html_url": f"{GITHUB_WEB}/{owner}/{name}",
            "url": f"{self.api}/repos/{owner}/{name}",
            "default_branch": "main",
            "archived": False,
        }

    def labels(self, record):
        return [{"id": stable_id("label", name) % 10**9, "node_id": f"LA_{stable_id('label', name) % 10**9}", "name": name, "color": "ededed", "default": False, "description": None} for name in record["meta"].get("labels") or []]

    def issue_id(self, record):
        """The numeric id of an issue: the id in its old node id (`05:Issue123`), else a hash."""
        meta = record["meta"]
        if record["kind"] == "issue":
            try:
                decoded = base64.b64decode(str(meta["id"])).decode()
                if match := re.fullmatch(r"\d+:Issue(\d+)", decoded):
                    return int(match.group(1))
            except (ValueError, UnicodeDecodeError):
                pass
        return stable_id("issue", record["owner"], record["repo"], record["number"]) % 10**10

    def issue(self, record):
        meta, kind = record["meta"], record["kind"]
        base = f"{self.api}/repos/{record['owner']}/{record['repo']}"
        web = f"{GITHUB_WEB}/{record['owner']}/{record['repo']}/{'pull' if kind == 'pull' else 'issues'}/{record['number']}"
        state = meta.get("state")
        closed_at = meta.get("closedAt") if kind == "issue" else (meta.get("mergedAt") if meta.get("merged") else None)
        data = {
            "url": f"{base}/issues/{record['number']}",
            "repository_url": base,
            "comments_url": f"{base}/issues/{record['number']}/comments",
            "html_url": web,
            "id": self.issue_id(record),
            "node_id": str(meta["id"]) if kind == "issue" else f"PR_{meta['id']}",
            "number": record["number"],
            "title": record["title"],
            "user": self.user(meta.get("author"), "Bot" if meta.get("authorType") == "bot" else "User"),
            "labels": self.labels(record),
            "state": state,
            "state_reason": meta.get("stateReason") if kind == "issue" else None,
            "locked": False,
            "assignee": self.user(meta["assignees"][0]) if meta.get("assignees") else None,
            "assignees": [self.user(login) for login in meta.get("assignees") or []],
            "milestone": None,
            "comments": len(record["comments"]),
            "created_at": iso(meta.get("createdAt")),
            "updated_at": iso(meta.get("updatedAt")),
            "closed_at": iso(closed_at),
            "author_association": "NONE",
            "body": record["body"],
        }
        if kind == "pull":
            data["pull_request"] = {"url": f"{base}/pulls/{record['number']}", "html_url": web, "merged_at": iso(meta.get("mergedAt"))}
            data["draft"] = bool(meta.get("draft"))
        return data

    def pull(self, record):
        meta = record["meta"]
        base = f"{self.api}/repos/{record['owner']}/{record['repo']}"
        web = f"{GITHUB_WEB}/{record['owner']}/{record['repo']}/pull/{record['number']}"
        repo = self.repo(record["owner"], record["repo"])

        def ref(side):
            value = meta.get(side) or {}
            return {"label": f"{record['owner']}:{value.get('ref')}", "ref": value.get("ref"), "sha": value.get("sha"), "repo": repo}

        return {
            "url": f"{base}/pulls/{record['number']}",
            "id": meta["id"],
            "node_id": f"PR_{meta['id']}",
            "html_url": web,
            "issue_url": f"{base}/issues/{record['number']}",
            "number": record["number"],
            "state": meta.get("state"),
            "locked": False,
            "title": record["title"],
            "user": self.user(meta.get("author"), "Bot" if meta.get("authorType") == "bot" else "User"),
            "body": record["body"],
            "labels": self.labels(record),
            "created_at": iso(meta.get("createdAt")),
            "updated_at": iso(meta.get("updatedAt")),
            "closed_at": iso(meta.get("mergedAt")) if meta.get("merged") else None,
            "merged_at": iso(meta.get("mergedAt")),
            "draft": bool(meta.get("draft")),
            "merged": bool(meta.get("merged")),
            "head": ref("head"),
            "base": ref("base"),
            "requested_reviewers": [self.user(login) for login in meta.get("requestedReviewers") or []],
            "comments": len(record["comments"]),
            "review_comments": len(record["reviewComments"]),
            "changed_files": len(meta.get("files") or []),
            "author_association": "NONE",
        }

    def comment(self, record, comment, index):
        web = f"{GITHUB_WEB}/{record['owner']}/{record['repo']}/{'pull' if record['kind'] == 'pull' else 'issues'}/{record['number']}"
        cid = stable_id("comment", record["path"], index) % 10**10
        return {
            "id": cid,
            "node_id": f"IC_{cid}",
            "html_url": f"{web}#issuecomment-{cid}",
            "issue_url": f"{self.api}/repos/{record['owner']}/{record['repo']}/issues/{record['number']}",
            "user": self.user(comment["login"], comment["type"]),
            "created_at": comment["at"],
            "updated_at": comment["at"],
            "author_association": "NONE",
            "body": comment["body"],
        }

    def review_comment(self, record, comment, index):
        # A store record has the vendor ids, so a reply names its thread
        # (`in_reply_to_id`); a Markdown record gets a stable id.
        cid = comment.get("id") or stable_id("review-comment", record["path"], index) % 10**10
        reply = {"in_reply_to_id": comment["inReplyTo"]} if comment.get("inReplyTo") else {}
        return {
            "id": cid,
            "node_id": f"PRRC_{cid}",
            "html_url": f"{GITHUB_WEB}/{record['owner']}/{record['repo']}/pull/{record['number']}#discussion_r{cid}",
            "pull_request_url": f"{self.api}/repos/{record['owner']}/{record['repo']}/pulls/{record['number']}",
            "path": comment["path"],
            "line": comment["line"],
            "original_line": comment["line"],
            "side": "RIGHT",
            "user": self.user(comment["login"], comment["type"]),
            "created_at": comment["at"],
            "updated_at": comment["at"],
            "author_association": "NONE",
            "body": comment["body"],
            **reply,
        }

    def review(self, record, review, index):
        rid = stable_id("review", record["path"], index) % 10**10
        return {
            "id": rid,
            "node_id": f"PRR_{rid}",
            "user": self.user(review["login"], review["type"]),
            "body": review["body"],
            "state": review["state"],
            "html_url": f"{GITHUB_WEB}/{record['owner']}/{record['repo']}/pull/{record['number']}#pullrequestreview-{rid}",
            "submitted_at": review["at"],
            "author_association": "NONE",
        }

    # Search.

    def search(self, q, sort=None, order="desc"):
        """The records of `/search/issues`: the qualifiers filter, the words and phrases match, best match first."""
        filters, words, phrases, negated, negated_phrases = [], [], [], [], []
        fields = ["title", "body", "comments"]
        pending_or = False
        for token in query_tokens(q):
            if token.get("or"):
                pending_or = True
                continue
            if "key" in token:
                key, value = token["key"], token["value"]
                if key == "in":
                    fields = [f for f in ("title", "body", "comments") if f in value.lower()] or fields
                    continue
                if key == "sort":
                    sort, _, direction = value.partition("-")
                    order = direction or "desc"
                    continue
                check = self.qualifier(key, value)
                if check is None:
                    token = {"word": f"{key}:{value}", "negated": token["negated"]}
                else:
                    filters.append((lambda r, c=check: not c(r)) if token["negated"] else check)
                    pending_or = False
                    continue
            if "phrase" in token:
                pattern = github_phrase_pattern(token["phrase"])
                if pattern:
                    (negated_phrases if token["negated"] else phrases).append(pattern)
            else:
                patterns = [github_word_pattern(w) for w in GITHUB_WORD.findall(token["word"].lower())]
                if token["negated"]:
                    negated.extend(patterns)
                elif pending_or and words:
                    # `a OR b`: one of the words (each word of a token must match).
                    words[-1] = words[-1] + patterns[:1]
                    words.extend([p] for p in patterns[1:])
                else:
                    words.extend([p] for p in patterns)
            pending_or = False
        hits = []
        for record in self.records:
            if not all(check(record) for check in filters):
                continue
            joined = github_text(record, fields)
            if not text_match(joined, words, phrases):
                continue
            if any(p.search(joined) for p in negated) or any(p.search(joined) for p in negated_phrases):
                continue
            hits.append(record)
        scores = bm25(hits, words, fields, {"title": 3.0, "body": 1.0, "comments": 0.5}) if words else {}
        if sort in ("created", "updated", "comments"):
            key = {"created": lambda r: r["meta"].get("createdAt") or "", "updated": lambda r: r["meta"].get("updatedAt") or "", "comments": lambda r: len(r["comments"])}[sort]
            hits.sort(key=key, reverse=order != "asc")
        elif words:
            hits.sort(key=lambda r: (-scores.get(id(r), 0), -r["number"]))
        else:
            hits.sort(key=lambda r: r["meta"].get("createdAt") or "", reverse=True)
        return hits, scores

    def qualifier(self, key, value):
        """A filter for one qualifier, or None when `key` is no qualifier (then it is text)."""
        low = value.lower()
        if key == "repo":
            owner, _, name = low.partition("/")
            return lambda r: r["owner"].lower() == owner and r["repo"].lower() == name
        if key in ("org", "user", "owner"):
            return lambda r: r["owner"].lower() == low
        if key in ("is", "type"):
            checks = {
                "issue": lambda r: r["kind"] == "issue",
                "pr": lambda r: r["kind"] == "pull",
                "pull-request": lambda r: r["kind"] == "pull",
                "open": lambda r: r["meta"].get("state") == "open",
                "closed": lambda r: r["meta"].get("state") == "closed",
                "merged": lambda r: bool(r["meta"].get("merged")),
                "unmerged": lambda r: r["kind"] == "pull" and not r["meta"].get("merged"),
                "draft": lambda r: bool(r["meta"].get("draft")),
                "public": lambda r: True,
            }
            return checks.get(low, lambda r: False)
        if key == "state":
            return lambda r: r["meta"].get("state") == low
        if key == "reason":
            reason = low.replace(" ", "_")
            return lambda r: (r["meta"].get("stateReason") or "") == reason
        if key == "label":
            names = [n.strip().lower() for n in value.split(",")]
            return lambda r: any(n in [str(label).lower() for label in r["meta"].get("labels") or []] for n in names)
        if key == "author":
            return lambda r: str(r["meta"].get("author") or "").lower() == low
        if key == "assignee":
            return lambda r: low in [str(a).lower() for a in r["meta"].get("assignees") or []]
        if key in ("commenter", "involves"):
            def involved(r):
                people = {c["login"].lower() for c in r["comments"] + r["reviewComments"] + r["reviews"]}
                if key == "involves":
                    people |= {str(r["meta"].get("author") or "").lower()} | {str(a).lower() for a in r["meta"].get("assignees") or []}
                return low in people
            return involved
        if key in ("reviewed-by",):
            return lambda r: low in {rv["login"].lower() for rv in r["reviews"]}
        if key in ("created", "updated", "closed", "merged"):
            field = {"created": "createdAt", "updated": "updatedAt", "closed": "closedAt", "merged": "mergedAt"}[key]
            return lambda r: compare(iso(r["meta"].get("mergedAt" if field == "closedAt" and r["kind"] == "pull" else field)), value)
        if key == "comments":
            return lambda r: compare(len(r["comments"]), value)
        if key == "no":
            return {"label": lambda r: not r["meta"].get("labels"), "assignee": lambda r: not r["meta"].get("assignees")}.get(low, lambda r: False)
        if key in ("linked", "base", "head", "milestone", "project", "language", "team", "mentions", "review", "status", "archived"):
            # Facts that the snapshot does not hold: nothing matches.
            return lambda r: False
        return None

    # GraphQL: only the queries of the pinned GitHub MCP server that read.
    # The twin answers as a GitHub Enterprise Server with no issue fields, so
    # the server leaves out that part (as it does on such a server). The
    # client of the server refuses a field that it did not ask for, so each
    # answer has exactly the fields of its query.

    def graphql(self, body):
        query, variables = body.get("query") or "", body.get("variables") or {}
        if "issueFieldValues" in query:
            return {"errors": [{"message": "Field 'issueFieldValues' doesn't exist on type 'Issue'"}]}
        key = (str(variables.get("owner", "")).lower(), str(variables.get("repo", "")).lower())
        if "reviewThreads" in query:
            record = self.snapshot.items.get((*key, variables.get("prNum")))
            if not record or record["kind"] != "pull":
                return {"data": {"repository": None}, "errors": [{"type": "NOT_FOUND", "message": f"Could not resolve to a PullRequest with the number of {variables.get('prNum')}."}]}
            # A reply (`inReplyTo`, a store record) joins the thread of the
            # comment that it answers; each other comment starts a thread.
            # The replies of a first comment that the freeze left out (it
            # was edited after T) still share one thread.
            threads, thread_of = [], {}
            for index, comment in enumerate(record["reviewComments"]):
                cid = comment.get("id") or stable_id("review-comment", record["path"], index) % 10**10
                node = {
                    "id": f"PRRC_{cid}", "body": comment["body"], "path": comment["path"], "line": comment["line"],
                    "originalLine": comment["line"], "startLine": None, "originalStartLine": None,
                    "author": {"login": comment["login"]}, "createdAt": comment["at"], "updatedAt": comment["at"],
                    "url": f"{GITHUB_WEB}/{record['owner']}/{record['repo']}/pull/{record['number']}#discussion_r{cid}",
                }
                root = comment.get("inReplyTo")
                thread = thread_of.get(root)
                if thread is None:
                    thread = {"id": f"PRRT_{cid}", "isResolved": False, "isOutdated": False, "isCollapsed": False, "comments": {"nodes": [], "totalCount": 0}}
                    threads.append(thread)
                    if root:
                        thread_of[root] = thread
                thread["comments"]["nodes"].append(node)
                thread["comments"]["totalCount"] += 1
                thread_of[cid] = thread
            page, info = self.cursor_page(threads, variables)
            return {"data": {"repository": {"pullRequest": {"reviewThreads": {"nodes": page, "pageInfo": info, "totalCount": len(threads)}}}}}
        if re.search(r"\bissues\(", query):
            records = [r for r in self.records if r["kind"] == "issue" and (r["owner"].lower(), r["repo"].lower()) == key]
            if not records:
                return {"data": {"repository": None}, "errors": [{"type": "NOT_FOUND", "message": f"Could not resolve to a Repository with the name '{variables.get('owner')}/{variables.get('repo')}'."}]}
            states = [str(s).lower() for s in variables.get("states") or ["OPEN", "CLOSED"]]
            records = [r for r in records if r["meta"].get("state") in states]
            if variables.get("labels"):
                wanted = {str(n).lower() for n in variables["labels"]}
                records = [r for r in records if wanted & {str(label).lower() for label in r["meta"].get("labels") or []}]
            if variables.get("since"):
                records = [r for r in records if iso(r["meta"].get("updatedAt") or "") >= str(variables["since"])[:19]]
            field = {"CREATED_AT": "createdAt", "UPDATED_AT": "updatedAt"}.get(str(variables.get("orderBy", "CREATED_AT")))
            records.sort(key=(lambda r: iso(r["meta"].get(field)) or "") if field else (lambda r: len(r["comments"])), reverse=str(variables.get("direction", "DESC")) != "ASC")
            page, info = self.cursor_page(records, variables)
            nodes = [{
                "number": r["number"], "title": r["title"], "body": r["body"], "state": str(r["meta"].get("state")).upper(),
                "databaseId": self.issue_id(r), "author": {"login": r["meta"].get("author")},
                "createdAt": iso(r["meta"].get("createdAt")), "updatedAt": iso(r["meta"].get("updatedAt")),
                "labels": {"nodes": [{"name": label["name"], "id": label["node_id"], "description": ""} for label in self.labels(r)]},
                "assignees": {"nodes": [{"login": login} for login in r["meta"].get("assignees") or []]},
                "comments": {"totalCount": len(r["comments"])},
            } for r in page]
            return {"data": {"repository": {"issues": {"nodes": nodes, "pageInfo": info, "totalCount": len(records)}, "isPrivate": False}}}
        return {"errors": [{"message": "This GitHub server answers only the GraphQL queries of the GitHub MCP server that list issues and read review threads."}]}

    def cursor_page(self, items, variables):
        """A page of `items` for the GraphQL `first` and `after` (the cursor is the offset), with its pageInfo."""
        first = int(variables.get("first") or 30)
        try:
            after = int(variables.get("after") or 0)
        except ValueError:
            after = 0
        page = items[after : after + first]
        return page, {"hasNextPage": after + first < len(items), "hasPreviousPage": after > 0, "startCursor": str(after), "endCursor": str(after + len(page))}

    # REST.

    def handle(self, path, params):
        """The status and the JSON of a GET under /api/v3, with the extra headers."""
        parts = [urllib.parse.unquote(p) for p in path.strip("/").split("/") if p]
        if not parts:
            return 200, {"current_user_url": f"{self.api}/user", "issue_search_url": f"{self.api}/search/issues?q={{query}}"}, {}
        if parts == ["user"]:
            return 200, self.user("orgbench-reader"), {}
        if parts == ["meta"]:
            return 200, {"installed_version": "3.17.0", "verifiable_password_authentication": False}, {}
        if parts[0] == "search" and len(parts) == 2:
            if parts[1] != "issues":
                return 422, {"message": f"This GitHub server has no {parts[1]} search: the code is in the workspace.", "documentation_url": "https://docs.github.com/rest/search/search"}, {}
            q = params.get("q", "")
            if not q.strip():
                return 422, {"message": "Validation Failed", "errors": [{"resource": "Search", "field": "q", "code": "missing"}]}, {}
            hits, scores = self.search(q, params.get("sort"), params.get("order", "desc"))
            page, per_page = self.page(params)
            window = hits[: SEARCH_LIMIT][(page - 1) * per_page : page * per_page]
            items = [self.issue(r) | {"score": round(scores.get(id(r), 1.0), 4)} for r in window]
            return 200, {"total_count": len(hits), "incomplete_results": False, "items": items}, self.links(params, page, per_page, min(len(hits), SEARCH_LIMIT))
        if parts[0] == "orgs" and len(parts) == 3 and parts[2] == "repos" or parts[0] == "users" and len(parts) == 3 and parts[2] == "repos":
            names = sorted({(r["owner"], r["repo"]) for r in self.records if r["owner"].lower() == parts[1].lower()})
            return 200, [self.repo(o, n) for o, n in names], {}
        if parts[0] == "orgs" and len(parts) == 3 and parts[2] == "issue-types":
            return 200, [], {}
        if parts[0] != "repos" or len(parts) < 3:
            return 404, {"message": "Not Found", "documentation_url": "https://docs.github.com/rest"}, {}
        owner, name = parts[1], parts[2]
        records = [r for r in self.records if r["owner"].lower() == owner.lower() and r["repo"].lower() == name.lower()]
        if not records:
            return 404, {"message": "Not Found"}, {}
        owner, name = records[0]["owner"], records[0]["repo"]
        rest = parts[3:]
        if not rest:
            return 200, self.repo(owner, name), {}
        if rest == ["labels"]:
            names = sorted({label for r in records for label in r["meta"].get("labels") or []})
            return self.listing(params, [{"id": stable_id("label", n) % 10**9, "name": n, "color": "ededed", "default": False, "description": None} for n in names])
        if rest[0] in ("issues", "pulls") and len(rest) == 1:
            return self.list_items(records, rest[0], params)
        if rest[0] in ("issues", "pulls") and len(rest) >= 2 and rest[1].isdigit():
            record = self.snapshot.items.get((owner.lower(), name.lower(), int(rest[1])))
            if not record or (rest[0] == "pulls" and record["kind"] != "pull"):
                return 404, {"message": "Not Found", "documentation_url": "https://docs.github.com/rest"}, {}
            sub = rest[2:]
            if rest[0] == "issues":
                if not sub:
                    return 200, self.issue(record), {}
                if sub == ["comments"]:
                    return self.listing(params, [self.comment(record, c, i) for i, c in enumerate(record["comments"])])
                if sub == ["labels"]:
                    return self.listing(params, self.labels(record))
                if sub == ["sub_issues"]:
                    return self.listing(params, [])
            else:
                if not sub:
                    return 200, self.pull(record), {}
                if sub == ["files"]:
                    files = [{"filename": f.get("path"), "status": f.get("status"), **({"previous_filename": f["previousPath"]} if f.get("previousPath") else {})} for f in record["meta"].get("files") or []]
                    return self.listing(params, files)
                if sub == ["reviews"]:
                    return self.listing(params, [self.review(record, r, i) for i, r in enumerate(record["reviews"])])
                if sub == ["comments"]:
                    return self.listing(params, [self.review_comment(record, c, i) for i, c in enumerate(record["reviewComments"])])
            return 404, {"message": "This GitHub server holds no such data of the snapshot (for example a diff, the commits or the checks).", "documentation_url": "https://docs.github.com/rest"}, {}
        return 404, {"message": "Not Found", "documentation_url": "https://docs.github.com/rest"}, {}

    def list_items(self, records, kind, params):
        state = params.get("state", "open")
        items = [r for r in records if (kind == "issues" or r["kind"] == "pull") and (state == "all" or r["meta"].get("state") == state)]
        if kind == "issues":
            if params.get("labels"):
                wanted = {n.strip().lower() for n in params["labels"].split(",")}
                items = [r for r in items if wanted <= {str(label).lower() for label in r["meta"].get("labels") or []}]
            if params.get("creator"):
                items = [r for r in items if str(r["meta"].get("author") or "").lower() == params["creator"].lower()]
            if params.get("since"):
                items = [r for r in items if iso(r["meta"].get("updatedAt") or "") >= params["since"]]
        sort = params.get("sort", "created")
        field = {"created": "createdAt", "updated": "updatedAt", "comments": None, "popularity": None, "long-running": None}.get(sort, "createdAt")
        items.sort(key=(lambda r: iso(r["meta"].get(field)) or "") if field else (lambda r: len(r["comments"])), reverse=params.get("direction", "desc") != "asc")
        shape = self.issue if kind == "issues" else self.pull
        return self.listing(params, [shape(r) for r in items])

    def page(self, params):
        try:
            per_page = min(max(int(params.get("per_page", 30)), 1), 100)
            page = max(int(params.get("page", 1)), 1)
        except ValueError:
            per_page, page = 30, 1
        return page, per_page

    def listing(self, params, items):
        page, per_page = self.page(params)
        return 200, items[(page - 1) * per_page : page * per_page], self.links(params, page, per_page, len(items))

    def links(self, params, page, per_page, total):
        last = max(1, math.ceil(total / per_page))
        if last <= 1:
            return {}
        rels = []
        url = lambda n: f"{self.request.url}?{urllib.parse.urlencode({**params, 'page': n, 'per_page': per_page})}"
        if page < last:
            rels += [f'<{url(page + 1)}>; rel="next"', f'<{url(last)}>; rel="last"']
        if page > 1:
            rels += [f'<{url(1)}>; rel="first"', f'<{url(page - 1)}>; rel="prev"']
        return {"Link": ", ".join(rels)} if rels else {}


# Zulip

def zulip_html(markdown):
    """The rendered content of a message: each paragraph and code block of its Markdown as HTML."""
    out = []
    for part in re.split(r"(```[^\n]*\n.*?\n```)", markdown, flags=re.S):
        if part.startswith("```"):
            code = part.split("\n", 1)[1].rsplit("\n```", 1)[0]
            out.append(f'<div class="codehilite"><pre><span></span><code>{html.escape(code)}\n</code></pre></div>')
            continue
        for paragraph in re.split(r"\n\s*\n", part.strip()):
            if paragraph.strip():
                out.append("<p>" + html.escape(paragraph.strip()).replace("\n", "<br>\n") + "</p>")
    return "\n".join(out)


def zulip_error(msg, code="BAD_REQUEST", status=400):
    return status, {"result": "error", "msg": msg, "code": code}


class Zulip:
    def __init__(self, snapshot):
        self.snapshot = snapshot

    def sender(self, login):
        number = number_of(login)
        return {"sender_id": number, "sender_full_name": login, "sender_email": f"user{number}@chat.zulip.org"}

    def message(self, m, markdown=False):
        return {
            "id": m["id"],
            **self.sender(m["login"]),
            "timestamp": m["timestamp"],
            "client": "website",
            "content": m["content"] if markdown else zulip_html(m["content"]),
            "content_type": "text/x-markdown" if markdown else "text/html",
            "type": "stream",
            "stream_id": m["channelId"],
            "display_recipient": m["channel"],
            "recipient_id": 100000 + m["channelId"],
            "subject": m["topic"],
            "topic_links": [],
            "is_me_message": False,
            "reactions": [],
            "submessages": [],
            "flags": ["read"],
            "avatar_url": None,
            "sender_realm_str": "zulip",
        }

    def channel(self, operand):
        for channel in self.snapshot.channels.values():
            if str(operand).lower() in (channel["name"].lower(), str(channel["stream_id"])):
                return channel
        return None

    def narrow_filter(self, narrow):
        """A filter for the messages of a narrow, the `near` anchor, and the search words; an error text for a bad narrow."""
        checks, words, near = [], [], None
        for term in narrow:
            if isinstance(term, list) and len(term) >= 2:
                term = {"operator": term[0], "operand": term[1]}
            if not isinstance(term, dict) or "operator" not in term:
                return None, None, None, "Invalid narrow operator: unknown operator"
            operator, operand, negated = str(term["operator"]).lower(), term.get("operand"), bool(term.get("negated"))
            if operator in ("channel", "stream"):
                channel = self.channel(operand)
                if channel is None:
                    return None, None, None, f"Invalid narrow operator: unknown channel {operand}"
                check = lambda m, c=channel: m["channelId"] == c["stream_id"]
            elif operator in ("topic", "subject"):
                check = lambda m, t=str(operand).lower(): m["topic"].lower() == t
            elif operator == "search":
                patterns = [word_pattern(w) for w in WORD.findall(str(operand).lower())]
                phrases = [normal(p) for p in re.findall(r'"([^"]+)"', str(operand))]
                words.extend(patterns)
                check = lambda m, ps=patterns, qs=phrases: all(p.search(m["text"]) for p in ps) and all(q in m["text"] for q in qs)
            elif operator in ("sender", "dm-including", "pm-with", "dm"):
                if operator == "sender":
                    wanted = str(operand).lower()
                    check = lambda m, w=wanted: w in (m["login"].lower(), str(number_of(m["login"])), f"user{number_of(m['login'])}@chat.zulip.org")
                else:
                    check = lambda m: False
            elif operator in ("id", "near", "with"):
                if operator == "near":
                    near = int(operand)
                    continue
                check = lambda m, i=int(operand): m["id"] == i
            elif operator == "has":
                kinds = {"link": r"https?://", "attachment": r"/user_uploads/", "image": r"\.(png|jpe?g|gif)\b", "reaction": r"$^"}
                check = lambda m, p=kinds.get(str(operand), r"$^"): re.search(p, m["content"]) is not None
            elif operator in ("channels", "streams"):
                check = lambda m: True
            elif operator == "is":
                check = {"resolved": lambda m: m["topic"].startswith("✔"), "unresolved": lambda m: not m["topic"].startswith("✔")}.get(str(operand), lambda m: False)
            else:
                return None, None, None, f"Invalid narrow operator: unknown operator {operator}"
            checks.append((lambda m, c=check: not c(m)) if negated else check)
        return (lambda m: all(c(m) for c in checks)), near, words, None

    def get_messages(self, params):
        try:
            narrow = json.loads(params.get("narrow") or "[]")
            num_before = int(params.get("num_before", 0))
            num_after = int(params.get("num_after", 0))
        except ValueError:
            return zulip_error("Invalid narrow, num_before or num_after")
        if "num_before" not in params or "num_after" not in params:
            return zulip_error("Missing 'num_before' or 'num_after' argument", "REQUEST_VARIABLE_MISSING")
        if num_before + num_after > 5000:
            return zulip_error("Too many messages requested (maximum 5000).")
        if not isinstance(narrow, list):
            return zulip_error("Invalid narrow")
        check, near, _, error = self.narrow_filter(narrow)
        if error:
            return zulip_error(error)
        matches = [m for m in self.snapshot.messages if check(m)]
        ids = [m["id"] for m in matches]
        anchor = params.get("anchor", str(near) if near is not None else "newest")
        if anchor in ("newest", "first_unread"):
            # The reader has no unread message: first_unread is the newest.
            anchor_id = ids[-1] if ids else 0
        elif anchor == "oldest":
            anchor_id = ids[0] if ids else 0
        else:
            try:
                anchor_id = int(anchor)
            except ValueError:
                return zulip_error("Invalid anchor")
        include = params.get("include_anchor", "true").lower() != "false"
        before = [m for m in matches if m["id"] < anchor_id]
        before = before[len(before) - num_before :] if num_before else []
        at = [m for m in matches if m["id"] == anchor_id]
        window = before + (at if include else []) + ([m for m in matches if m["id"] > anchor_id][:num_after] if num_after else [])
        markdown = params.get("apply_markdown", "true").lower() == "false"
        result = {
            "result": "success",
            "msg": "",
            "anchor": anchor_id,
            "found_anchor": bool(at),
            "found_oldest": not window or window[0]["id"] == ids[0],
            "found_newest": not window or window[-1]["id"] == ids[-1],
            "history_limited": False,
            "messages": [self.message(m, markdown) for m in window],
        }
        return 200, result

    def handle(self, method, path, params):
        parts = [urllib.parse.unquote(p) for p in path.strip("/").split("/") if p]
        if method not in ("GET", "HEAD") and parts not in (["messages", "render"],):
            return zulip_error("This Zulip server is a read-only snapshot.", "UNAUTHORIZED", 403)
        if parts == ["server_settings"]:
            return 200, {"result": "success", "msg": "", "zulip_version": "11.0", "zulip_feature_level": 400, "realm_uri": ZULIP_REALM, "realm_url": ZULIP_REALM, "realm_name": "Zulip Community", "realm_web_public_access_enabled": True, "authentication_methods": {"password": True}, "push_notifications_enabled": False}
        if parts in (["streams"], ["channels"]):
            channels = sorted(self.snapshot.channels.values(), key=lambda c: c["name"])
            return 200, {"result": "success", "msg": "", "streams": [{**c, "description": "", "rendered_description": "", "invite_only": False, "is_web_public": True, "history_public_to_subscribers": True, "is_archived": False} for c in channels]}
        if parts == ["get_stream_id"]:
            channel = self.channel(params.get("stream", ""))
            return (200, {"result": "success", "msg": "", "stream_id": channel["stream_id"]}) if channel else zulip_error(f"Invalid channel name '{params.get('stream', '')}'", "BAD_REQUEST")
        if len(parts) == 2 and parts[0] in ("streams", "channels") and parts[1].isdigit():
            channel = self.channel(parts[1])
            return (200, {"result": "success", "msg": "", "stream": {**channel, "description": ""}}) if channel else zulip_error("Invalid channel ID", "BAD_REQUEST")
        if len(parts) == 4 and parts[:2] == ["users", "me"] and parts[3] == "topics":
            channel = self.channel(parts[2])
            if not channel:
                return zulip_error("Invalid channel ID")
            latest = {}
            for m in self.snapshot.messages:
                if m["channelId"] == channel["stream_id"]:
                    latest[m["topic"]] = max(latest.get(m["topic"], 0), m["id"])
            topics = [{"name": name, "max_id": max_id} for name, max_id in sorted(latest.items(), key=lambda kv: -kv[1])]
            return 200, {"result": "success", "msg": "", "topics": topics}
        if parts == ["users"]:
            logins = sorted({m["login"] for m in self.snapshot.messages})
            return 200, {"result": "success", "msg": "", "members": [{"user_id": number_of(l), "full_name": l, "email": f"user{number_of(l)}@chat.zulip.org", "is_bot": False, "is_active": True} for l in logins]}
        if parts == ["users", "me"]:
            return 200, {"result": "success", "msg": "", "user_id": 1, "full_name": "OrgBench reader", "email": "reader@chat.zulip.org", "is_bot": False}
        if parts == ["messages"]:
            return self.get_messages(params)
        if len(parts) == 2 and parts[0] == "messages" and parts[1].isdigit():
            m = self.snapshot.message_by_id.get(int(parts[1]))
            if not m:
                return zulip_error("Invalid message(s)", "BAD_REQUEST")
            return 200, {"result": "success", "msg": "", "raw_content": m["content"], "message": self.message(m, params.get("apply_markdown", "true").lower() == "false")}
        return 404, {"result": "error", "msg": "Endpoint not found", "code": "BAD_REQUEST"}


# The server

class Twin:
    def __init__(self, data, out=None):
        self.ready = threading.Event()
        self.out = out
        self.calls = {"requests": 0, "github": collections.Counter(), "zulip": collections.Counter(), "statuses": collections.Counter(), "unknown": []}
        self.lock = threading.Lock()
        self.error = None
        self.save()

        def load():
            try:
                self.snapshot = Snapshot(data)
                self.github = GitHub(self.snapshot)
                self.zulip = Zulip(self.snapshot)
            except Exception as error:  # noqa: BLE001 - the error answers each request
                self.error = repr(error)
            self.ready.set()

        threading.Thread(target=load, daemon=True).start()

    def count(self, service, route, status, path):
        with self.lock:
            self.calls["requests"] += 1
            if service:
                self.calls[service][route] += 1
            self.calls["statuses"][str(status)] += 1
            if status == 404 and len(self.calls["unknown"]) < 50:
                self.calls["unknown"].append(path[:200])
            self.save()

    def save(self):
        if not self.out:
            return
        tmp = Path(self.out) / "calls.json.tmp"
        tmp.write_text(json.dumps(self.calls))
        os.replace(tmp, Path(self.out) / "calls.json")


def route_name(parts):
    """A short name of a route for the counts: numbers become `{n}`."""
    return "/".join("{n}" if p.isdigit() else p for p in parts[:6])


def make_handler(twin):
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def send_json(self, status, data, headers=None):
            body = json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-OAuth-Scopes", SCOPES)
            self.send_header("X-GitHub-Media-Type", "github.v3; format=json")
            for key, value in (headers or {}).items():
                self.send_header(key, value)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def do_HEAD(self):
            self.do_GET()

        def do_GET(self):
            if self.path == "/ready":
                # The healthcheck of the Compose file: it does not wait for
                # the load, and it is not a request of the agent, so it is
                # not counted.
                loaded = twin.ready.is_set() and not twin.error
                return self.send_json(200 if loaded else 503, {"ready": loaded})
            self.answer(None)

        def do_POST(self):
            length = int(self.headers.get("content-length") or 0)
            raw = self.rfile.read(length) if length else b""
            if self.headers.get("content-type", "").startswith("application/x-www-form-urlencoded"):
                self.answer(dict(urllib.parse.parse_qsl(raw.decode())))
                return
            try:
                self.answer(json.loads(raw or b"{}"))
            except ValueError:
                self.send_json(400, {"message": "Problems parsing JSON"})

        def do_PUT(self):
            self.answer(None)

        do_PATCH = do_DELETE = do_PUT

        def answer(self, body):
            twin.ready.wait()
            url = urllib.parse.urlsplit(self.path)
            params = dict(urllib.parse.parse_qsl(url.query, keep_blank_values=True))
            path = url.path
            if twin.error:
                twin.count(None, None, 500, path)
                return self.send_json(500, {"message": f"the source twin failed to load: {twin.error}"})
            if path == "/api/graphql" and self.command == "POST":
                data = twin.github.graphql(body or {})
                twin.count("github", "graphql", 200, path)
                return self.send_json(200, data)
            if path.startswith("/api/v3"):
                if self.command not in ("GET", "HEAD"):
                    twin.count("github", "write", 403, path)
                    return self.send_json(403, {"message": "This GitHub server is a read-only snapshot.", "documentation_url": "https://docs.github.com/rest"})
                if re.search(r"\.(diff|patch)\b", self.headers.get("accept", "")):
                    twin.count("github", "diff", 404, path)
                    return self.send_json(404, {"message": "This GitHub server holds no diff or patch of the snapshot: read the changed files and the code in the workspace.", "documentation_url": "https://docs.github.com/rest"})
                twin.github.request.api = f"http://{self.headers.get('host', 'localhost')}/api/v3"
                twin.github.request.url = f"http://{self.headers.get('host', 'localhost')}{path}"
                status, data, headers = twin.github.handle(path[len("/api/v3") :], params)
                twin.count("github", route_name([p for p in path[len("/api/v3") :].split("/") if p]) or "/", status, path)
                return self.send_json(status, data, headers)
            if path.startswith("/api/v1/"):
                status, data = twin.zulip.handle(self.command, path[len("/api/v1/") :], {**params, **(body if isinstance(body, dict) else {})})
                twin.count("zulip", route_name([p for p in path[len("/api/v1/") :].split("/") if p]), status, path)
                return self.send_json(status, data)
            if path in ("/", "/_ping", "/health"):
                twin.count(None, None, 200, path)
                return self.send_json(200, {"github": "/api/v3", "zulip": "/api/v1"})
            twin.count(None, None, 404, path)
            return self.send_json(404, {"message": "Not Found"})

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", type=Path, required=True, help="the corpus folder with github/ and chat/")
    parser.add_argument("--port", type=int, default=80)
    parser.add_argument("--host", default="")
    parser.add_argument("--out", help="the folder of calls.json")
    args = parser.parse_args()
    twin = Twin(args.data, args.out)
    http.server.ThreadingHTTPServer((args.host, args.port), make_handler(twin)).serve_forever()


if __name__ == "__main__":
    main()
