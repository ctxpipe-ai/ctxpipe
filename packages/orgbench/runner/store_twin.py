"""The source twin of a vendor-JSON store (ADR-075, revision 2026-12-02).

The arm `tools` of the twins after Zulip (Apache Flink, GitLab) reads its
sources through vendor tools. This server serves the store of the org
(README.md, "The vendor-JSON store") in the vendor API shapes, frozen at T:

- GitHub Enterprise under `/api/v3` and `/api/graphql`: the code of
  `source_twin.py`, with the records of `store/github/`;
- Jira Server/DC REST v2 under `/jira/rest/api/2/` (search with a JQL
  subset, issues, comments, remote links, projects, fields), for the
  Atlassian MCP server;
- Confluence Server/DC REST under `/confluence/rest/api/` (content, search
  with a CQL subset, spaces, children);
- the Pony Mail API of the list archive under `/api/` (`stats.lua` with a
  search, `thread.lua`, `email.lua`, `preferences.lua`).

"Now" is T: a relative date in a query counts back from T. The server makes
no outgoing request and uses only the standard library, because it runs in
a plain Python image of the trial. Each request is counted in OUT/calls.json.

  python store_twin.py --store STORE --port 80 [--out DIR]
"""

import argparse
import collections
import datetime
import html
import http.server
import json
import math
import re
import threading
import urllib.parse
from pathlib import Path

import source_twin
from source_twin import GitHub, normal, word_pattern

# Store records → the records of source_twin.GitHub


def actor_type(user):
    return "bot" if (user or {}).get("type") == "Bot" else "human"


def github_record(owner, repo, record):
    """One store record as a record of `source_twin.Snapshot` (the frontmatter of the mirrors in `meta`)."""
    issue, pull = record["issue"], record["pull"]
    meta = {
        "id": (pull or issue)["id"],
        "number": issue["number"],
        "repository": f"{owner}/{repo}",
        "url": issue["html_url"],
        "title": issue["title"],
        "state": issue["state"],
        "stateReason": issue.get("state_reason"),
        "author": (issue.get("user") or {}).get("login", "ghost"),
        "authorType": actor_type(issue.get("user")),
        "labels": [label["name"] for label in issue.get("labels", [])],
        "assignees": [a["login"] for a in issue.get("assignees", [])],
        "createdAt": issue["created_at"],
        "updatedAt": issue["updated_at"],
        "closedAt": issue.get("closed_at"),
        "closedBy": (record.get("ctxpipe") or {}).get("closedBy", []),
    }
    if pull:
        meta.update(
            merged=pull["merged"],
            mergedAt=pull["merged_at"],
            draft=pull["draft"],
            base=pull["base"],
            head=pull["head"],
            requestedReviewers=[r["login"] for r in pull.get("requested_reviewers", [])],
            files=[{"path": f["filename"], "status": f["status"], **({"previousPath": f["previous_filename"]} if f.get("previous_filename") else {})} for f in record.get("files", [])],
        )

    def person(item):
        return {"login": (item.get("user") or {}).get("login", "ghost"), "type": "Bot" if actor_type(item.get("user")) == "bot" else "User"}

    return {
        "kind": "pull" if pull else "issue",
        "path": f"github/{owner}/{repo}/{issue['number']}.json",
        "owner": owner,
        "repo": repo,
        "number": issue["number"],
        "meta": meta,
        "title": issue["title"],
        "body": issue.get("body") or "",
        "comments": [{"at": c["created_at"], **person(c), "body": c.get("body") or ""} for c in record.get("comments", [])],
        "reviewComments": [{"at": c["created_at"], **person(c), "id": c.get("id"), "inReplyTo": c.get("in_reply_to_id"), "path": c.get("path"), "line": c.get("line") or c.get("original_line"), "body": c.get("body") or ""} for c in record.get("review_comments", [])],
        "reviews": [{"at": r.get("submitted_at"), **person(r), "state": r["state"], "body": r.get("body") or ""} for r in record.get("reviews", [])],
    }


class StoreSnapshot(source_twin.Snapshot):
    """The GitHub records of a store, for `source_twin.GitHub`; no chat."""

    def __init__(self, store):
        self.items, self.topics, self.messages, self.channels, self.message_by_id = {}, [], [], {}, {}
        for path in sorted((store / "github").glob("*/*/*.json")):
            owner, repo = path.parent.parent.name, path.parent.name
            record = github_record(owner, repo, json.loads(path.read_text()))
            self.items[(owner.lower(), repo.lower(), record["number"])] = record
        for record in self.items.values():
            record["text"] = {
                "title": normal(record["title"]),
                "body": normal(record["body"]),
                "comments": normal(" ".join(c["body"] for c in record["comments"] + record["reviewComments"]) + " " + " ".join(r["body"] for r in record["reviews"])),
            }


# A query language of words: the text of a Jira or CQL `~` clause, and a
# Pony Mail search. Words are ANDed (Jira, CQL text) or ORed (CQL
# siteSearch); a quoted phrase, a `*` suffix, `-word`, NOT, AND and OR work.


def text_query(query, default="AND"):
    """A matcher of a Lucene-like text query: (predicate over a text, the word patterns for the ranking)."""
    tokens = re.findall(r'"[^"]*"|\(|\)|[^\s()"]+', query)
    patterns = []

    def term(token):
        if token.startswith('"'):
            phrase = normal(token.strip('"'))
            words = re.findall(r"[a-z0-9]+", phrase)
            if not words:
                return lambda text: True
            pattern = re.compile(r"(?<![a-z0-9])" + r"[^a-z0-9]+".join(re.escape(w) for w in words) + r"(?![a-z0-9])")
            patterns.append([pattern])
            return lambda text: bool(pattern.search(text))
        # A fuzzy (`word~2`) or boost (`word^3`) suffix is no part of the word;
        # a number (`java 21`) is a word.
        word = re.sub(r"[~^][0-9.]*$", "", token.lower())
        if word.endswith("*"):
            pattern = re.compile(r"(?<![a-z0-9])" + re.escape(word[:-1]) + r"[a-z0-9]*")
        else:
            parts = re.findall(r"[a-z0-9]+", word)
            if not parts:
                return lambda text: True
            if len(parts) > 1:
                return term('"' + " ".join(parts) + '"')
            pattern = word_pattern(parts[0])
        patterns.append([pattern])
        return lambda text: bool(pattern.search(text))

    position = 0

    def parse_or():
        nonlocal position
        left = parse_and()
        while position < len(tokens) and tokens[position] in ("OR", "||"):
            position += 1
            right = parse_and()
            left = (lambda a, b: lambda text: a(text) or b(text))(left, right)
        return left

    def parse_and():
        nonlocal position
        parts = []
        joins = []
        while position < len(tokens) and tokens[position] not in (")", "OR", "||"):
            if tokens[position] in ("AND", "&&"):
                position += 1
                joins.append("AND")
                continue
            parts.append(parse_not())
            joins.append(None)
        if not parts:
            return lambda text: True
        if default == "OR" and "AND" not in joins:
            return lambda text: any(p(text) for p in parts)
        return lambda text: all(p(text) for p in parts)

    def parse_not():
        nonlocal position
        token = tokens[position]
        if token == "NOT" or (token.startswith("-") and len(token) > 1):
            # `NOT word` or `-word`: the next term must not match.
            if token == "NOT":
                position += 1
            else:
                tokens[position] = token[1:]
            inner = parse_not()
            return lambda text: not inner(text)
        if token.startswith("+") and len(token) > 1:
            tokens[position] = token[1:]
            token = tokens[position]
        if token == "(":
            position += 1
            inner = parse_or()
            if position < len(tokens) and tokens[position] == ")":
                position += 1
            return inner
        position += 1
        return term(tokens[position - 1])

    matcher = parse_or() if tokens else (lambda text: True)
    return matcher, patterns


# JQL and CQL: a shared parser of the clause language


class QueryError(ValueError):
    pass


TOKEN = re.compile(r'\s*(?:(?P<string>"(?:[^"\\]|\\.)*"|\'(?:[^\'\\]|\\.)*\')|(?P<op>!~|!=|>=|<=|=|~|>|<)|(?P<punct>[(),])|(?P<word>[^\s(),=!~<>"\']+))')


def tokenize(query):
    tokens, position = [], 0
    query = query.strip()
    while position < len(query):
        match = TOKEN.match(query, position)
        if not match or match.end() == position:
            raise QueryError(f"Error in the query near position {position}.")
        position = match.end()
        if match.group("string") is not None:
            raw = match.group("string")[1:-1]
            tokens.append(("string", re.sub(r"\\(.)", r"\1", raw)))
        elif match.group("op"):
            tokens.append(("op", match.group("op")))
        elif match.group("punct"):
            tokens.append(("punct", match.group("punct")))
        elif match.group("word"):
            tokens.append(("word", match.group("word")))
    return tokens


def parse_clauses(query):
    """A query → (a tree of clauses, the ORDER BY list). A clause is (field, operator, value)."""
    tokens = tokenize(query)
    position = 0

    def peek(offset=0):
        return tokens[position + offset] if position + offset < len(tokens) else (None, None)

    def keyword(*words):
        kind, value = peek()
        return kind == "word" and value.upper() in words

    def take():
        nonlocal position
        position += 1
        return tokens[position - 1]

    def value():
        kind, text = peek()
        if kind == "punct" and text == "(":
            take()
            items = []
            while not (peek()[0] == "punct" and peek()[1] == ")"):
                if peek()[0] is None:
                    raise QueryError("Expected ')'.")
                if peek()[0] == "punct" and peek()[1] == ",":
                    take()
                    continue
                items.append(value())
            take()
            return ("list", items)
        if kind not in ("string", "word"):
            raise QueryError(f"Expected a value, found {text!r}.")
        take()
        if kind == "word" and peek()[0] == "punct" and peek()[1] == "(":
            take()
            args = []
            while not (peek()[0] == "punct" and peek()[1] == ")"):
                if peek()[0] is None:
                    raise QueryError("Expected ')' after the arguments of a function.")
                if peek()[0] == "punct" and peek()[1] == ",":
                    take()
                    continue
                args.append(take()[1])
            take()
            return ("function", text.lower(), args)
        if kind == "word" and text.upper() in ("EMPTY", "NULL"):
            return ("empty",)
        return ("value", text)

    def clause():
        kind, text = peek()
        if kind == "punct" and text == "(":
            take()
            node = expression()
            if not (peek()[0] == "punct" and peek()[1] == ")"):
                raise QueryError("Expected ')'.")
            take()
            return node
        if keyword("NOT"):
            take()
            return ("not", clause())
        if kind not in ("word", "string"):
            raise QueryError(f"Expected a field, found {text!r}.")
        field = take()[1].lower()
        if peek()[0] == "punct" and peek()[1] == "[":
            raise QueryError("Unsupported field form.")
        kind, op = peek()
        if kind == "op":
            take()
        elif keyword("IN"):
            take()
            op = "in"
        elif keyword("NOT") and peek(1)[0] == "word" and peek(1)[1].upper() == "IN":
            take()
            take()
            op = "not in"
        elif keyword("IS"):
            take()
            op = "is"
            if keyword("NOT"):
                take()
                op = "is not"
        elif keyword("WAS"):
            take()
            op = "="
            if keyword("NOT"):
                take()
                op = "!="
            if keyword("IN"):
                take()
                op = "in" if op == "=" else "not in"
        else:
            raise QueryError(f"Expected an operator after the field '{field}'.")
        return ("clause", field, op, value())

    def conjunction():
        node = clause()
        while keyword("AND"):
            take()
            node = ("and", node, clause())
        return node

    def expression():
        node = conjunction()
        while keyword("OR"):
            take()
            node = ("or", node, conjunction())
        return node

    tree = None
    if tokens and not keyword("ORDER"):
        tree = expression()
    order = []
    if keyword("ORDER"):
        take()
        if not keyword("BY"):
            raise QueryError("Expected BY after ORDER.")
        take()
        while peek()[0] is not None:
            kind, field = take()
            if kind == "punct":
                continue
            direction = "asc"
            if keyword("ASC", "DESC"):
                direction = take()[1].lower()
            order.append((field.lower(), direction))
    if position < len(tokens):
        raise QueryError(f"Unexpected text: {tokens[position][1]!r}.")
    return tree, order


UNITS = {"m": 60, "h": 3600, "d": 86400, "w": 7 * 86400, "y": 365 * 86400}


def parse_when(text, now):
    """A date of a query (`2026-09-01`, `2026/09/01 10:00`, `-2w`, `now()`), relative to `now`."""
    text = text.strip()
    relative = re.fullmatch(r"([+-]?\d+)\s*([mhdwy])", text)
    if relative:
        return now + datetime.timedelta(seconds=int(relative.group(1)) * UNITS[relative.group(2)])
    for form in ("%Y-%m-%d %H:%M", "%Y/%m/%d %H:%M", "%Y-%m-%d", "%Y/%m/%d", "%Y-%m-%dT%H:%M:%S.%fZ", "%Y-%m-%dT%H:%M:%SZ"):
        try:
            return datetime.datetime.strptime(text, form).replace(tzinfo=datetime.timezone.utc)
        except ValueError:
            pass
    raise QueryError(f"Date value '{text}' for a field is invalid.")


def function_date(name, args, now):
    day = now.replace(hour=0, minute=0, second=0, microsecond=0)
    shift = parse_when(args[0], now) - now if args else datetime.timedelta(0)
    starts = {
        "now": now,
        "startofday": day,
        "endofday": day + datetime.timedelta(days=1),
        "startofweek": day - datetime.timedelta(days=(day.weekday() + 1) % 7),
        "endofweek": day - datetime.timedelta(days=(day.weekday() + 1) % 7) + datetime.timedelta(days=7),
        "startofmonth": day.replace(day=1),
        "endofmonth": (day.replace(day=1) + datetime.timedelta(days=32)).replace(day=1),
        "startofyear": day.replace(month=1, day=1),
        "endofyear": day.replace(year=day.year + 1, month=1, day=1),
    }
    if name not in starts:
        return None
    return starts[name] + shift


def when_of(value):
    """A datetime of an ISO time (`Z`, an offset, or the Jira form `+0000`), or of epoch seconds."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return datetime.datetime.fromtimestamp(value, datetime.timezone.utc)
    value = value.replace("Z", "+00:00")
    value = re.sub(r"([+-]\d\d)(\d\d)$", r"\1:\2", value)
    return datetime.datetime.fromisoformat(value)


class Clauses:
    """Evaluates a clause tree over items, with the field accessors of one product."""

    def __init__(self, fields, text_fields, now, functions=None, empty_values=None):
        self.fields = fields  # name → (kind, accessor); kind: "names", "date", "number"
        self.text_fields = text_fields  # name → [the keys of item["text"]]
        self.now = now
        self.functions = functions or {}
        # A value that names the empty field, for example Jira `resolution = Unresolved`.
        self.empty_values = empty_values or {}
        self.words = []

    def compile(self, tree):
        if tree is None:
            return lambda item: True
        kind = tree[0]
        if kind == "and":
            a, b = self.compile(tree[1]), self.compile(tree[2])
            return lambda item: a(item) and b(item)
        if kind == "or":
            a, b = self.compile(tree[1]), self.compile(tree[2])
            return lambda item: a(item) or b(item)
        if kind == "not":
            a = self.compile(tree[1])
            return lambda item: not a(item)
        _, field, op, value = tree
        if field in self.text_fields:
            return self.text_clause(field, op, value)
        if field not in self.fields:
            raise QueryError(f"Field '{field}' does not exist or you do not have permission to view it.")
        return self.value_clause(field, op, value)

    def text_clause(self, field, op, value):
        if op not in ("~", "!~"):
            if op in ("=", "!=", "in", "not in", "is", "is not") and field in self.fields:
                return self.value_clause(field, op, value)
            raise QueryError(f"The operator '{op}' is not supported by the '{field}' field.")
        if value[0] != "value":
            raise QueryError(f"The field '{field}' needs a text value.")
        matcher, patterns = text_query(value[1], default="OR" if field == "sitesearch" else "AND")
        keys = self.text_fields[field]
        if op == "~":
            self.words.append((patterns, keys))

        def check(item):
            text = " ".join(item["text"][k] for k in keys)
            found = matcher(text)
            return found if op == "~" else not found

        return check

    def values(self, value):
        if value[0] == "list":
            out = []
            for item in value[1]:
                out.extend(self.values(item))
            return out
        if value[0] == "function":
            produced = self.functions.get(value[1])
            if produced is not None:
                return produced(value[2])
            date = function_date(value[1], value[2], self.now)
            if date is not None:
                return [date]
            raise QueryError(f"Unable to find a JQL function named '{value[1]}'.")
        if value[0] == "empty":
            return [None]
        return [value[1]]

    def value_clause(self, field, op, value):
        kind, accessor = self.fields[field]
        targets = self.values(value)
        if kind == "date":
            dates = [t if isinstance(t, datetime.datetime) else (None if t is None else parse_when(str(t), self.now)) for t in targets]

            def check_date(item):
                got = accessor(item)
                got = when_of(got) if isinstance(got, str) else got
                if op in ("is", "=") and dates == [None]:
                    return got is None
                if op in ("is not", "!=") and dates == [None]:
                    return got is not None
                if got is None:
                    return False
                limit = dates[0]
                return {">": got > limit, ">=": got >= limit, "<": got < limit, "<=": got <= limit, "=": got == limit, "!=": got != limit}.get(op, False)

            return check_date
        empty_value = self.empty_values.get(field)
        wanted = {None if t is None or str(t).lower() == empty_value else str(t).lower() for t in targets}

        def check(item):
            got = {str(g).lower() for g in accessor(item) if g is not None}
            empty = not got
            if op in ("is", "=") and wanted == {None}:
                return empty
            if op in ("is not", "!=") and wanted == {None}:
                return not empty
            if op in ("=", "in"):
                return bool(got & wanted) or (None in wanted and empty)
            if op in ("!=", "not in"):
                return not (got & wanted) and not (None in wanted and empty)
            if op in ("~", "!~"):
                hit = any(any(w and w in g for w in wanted) for g in got)
                return hit if op == "~" else not hit
            if op in (">", ">=", "<", "<="):
                number = lambda s: int(re.sub(r"\D", "", s) or 0)
                return any({">": number(g) > number(w), ">=": number(g) >= number(w), "<": number(g) < number(w), "<=": number(g) <= number(w)}[op] for g in got for w in wanted if w)
            raise QueryError(f"The operator '{op}' is not supported by the '{field}' field.")

        return check


def rank(items, words, weights, k1=1.2, b=0.75):
    """BM25 of the `~` words of a query, for each field on its own, as Lucene
    scores the fields of Jira and Confluence: each field has its own length
    norm, and its weight boosts its score. A word in a short summary so ranks
    above many hits in a long log. On the replay of store_fidelity.py this
    doubles the Jira top-10 overlap with the real site (0.29 to 0.58)."""
    scores = collections.defaultdict(float)
    count = len(items) or 1
    average = {f: (sum(len(item["text"][f]) for item in items) / count) or 1 for f in weights}
    for patterns, keys in words:
        fields = [k for k in keys if k in weights]
        for alternatives in patterns:
            hits = {}
            for item in items:
                per_field = {f: sum(len(p.findall(item["text"][f])) for p in alternatives) for f in fields}
                if any(per_field.values()):
                    hits[id(item)] = (item, per_field)
            idf = math.log(1 + (count - len(hits) + 0.5) / (len(hits) + 0.5))
            for key, (item, per_field) in hits.items():
                for f, tf in per_field.items():
                    if tf:
                        norm = 1 - b + b * len(item["text"][f]) / average[f]
                        scores[key] += weights[f] * idf * tf * (k1 + 1) / (tf + k1 * norm)
    return scores


def plain(storage):
    """The text of Confluence storage XHTML."""
    text = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", storage, flags=re.S)
    text = re.sub(r"<ri:page[^>]*ri:content-title=\"([^\"]*)\"[^>]*/>", r" \1 ", text)
    text = re.sub(r"<br\s*/?>|</(p|div|h\d|li|tr|td|th|pre)>", "\n", text)
    text = re.sub(r"<[^>]+>", " ", text)
    return re.sub(r"[ \t\r\f\v]+", " ", html.unescape(text)).strip()


def highlight(text, words, limit=None):
    """Mark the matches of the query words with @@@hl@@@ … @@@endhl@@@, as Confluence search does."""
    patterns = [p for patterns, _ in words for alternatives in patterns for p in alternatives]
    lowered = text.lower()
    spans = sorted({(m.start(), m.end()) for p in patterns for m in p.finditer(lowered)})
    if limit is not None:
        first = spans[0][0] if spans else 0
        start = max(0, first - limit // 3)
        text, lowered = text[start : start + limit], lowered[start : start + limit]
        spans = sorted({(m.start(), m.end()) for p in patterns for m in p.finditer(lowered)})
    out, last = [], 0
    for start, end in spans:
        if start < last:
            continue
        out.append(text[last:start] + "@@@hl@@@" + text[start:end] + "@@@endhl@@@")
        last = end
    return "".join(out) + text[last:]


# Jira Server/DC REST v2


NAVIGABLE_SKIP = {"comment", "changelog", "attachment"}


class Jira:
    def __init__(self, store, manifest):
        self.t = when_of(manifest["snapshotT"])
        self.web = manifest["sites"].get("jira", "")
        self.fields_list = json.loads((store / "jira" / "fields.json").read_text())
        self.names = {f["id"]: f["name"] for f in self.fields_list}
        self.projects = {p.stem: json.loads(p.read_text()) for p in sorted((store / "jira" / "projects").glob("*.json"))}
        self.issues = {}
        for path in sorted((store / "jira" / "issues").glob("*/*.json")):
            issue = json.loads(path.read_text())
            fields = issue["fields"]
            issue["text"] = {
                "summary": normal(fields.get("summary") or ""),
                "description": normal(fields.get("description") or ""),
                "comment": normal(" ".join(c.get("body") or "" for c in (fields.get("comment") or {}).get("comments", []))),
                "environment": normal(fields.get("environment") or ""),
            }
            self.issues[issue["key"]] = issue
        # The epic fields have an id of their own in each Jira site: the
        # reader finds them by name in fields.json (store spec v2).
        ids = {name: field_id for field_id, name in self.names.items()}
        self.epic_link = ids.get("Epic Link")
        self.epic_name = ids.get("Epic Name")
        self.users = {}
        for issue in self.issues.values():
            fields = issue["fields"]
            for user in [fields.get("reporter"), fields.get("assignee"), fields.get("creator"), *(c.get("author") for c in (fields.get("comment") or {}).get("comments", []))]:
                if user and user.get("name"):
                    self.users.setdefault(user["name"].lower(), user)
        self.link_types = {}
        self.statuses = {}
        for issue in self.issues.values():
            for link in issue["fields"].get("issuelinks") or []:
                self.link_types.setdefault(link["type"]["name"], link["type"])
            status = issue["fields"].get("status") or {}
            if status.get("name"):
                self.statuses.setdefault(status["name"], status)
        self.base = ""

    # field accessors of the JQL

    def query_fields(self):
        names = lambda *path: lambda issue: [self.dig(issue["fields"], path)]
        lists = lambda field: lambda issue: [v.get("name") for v in issue["fields"].get(field) or []]
        person = lambda field: lambda issue: [] if not issue["fields"].get(field) else [issue["fields"][field].get("name"), issue["fields"][field].get("displayName"), issue["fields"][field].get("key")]
        fields = {
            "project": ("names", lambda issue: [issue["fields"]["project"].get("key"), issue["fields"]["project"].get("name")]),
            "key": ("names", lambda issue: [issue["key"]]),
            "issuekey": ("names", lambda issue: [issue["key"]]),
            "id": ("names", lambda issue: [issue["id"]]),
            "status": ("names", names("status", "name")),
            "statuscategory": ("names", lambda issue: [self.dig(issue["fields"], ("status", "statusCategory", "name")), self.dig(issue["fields"], ("status", "statusCategory", "key"))]),
            "resolution": ("names", lambda issue: [self.dig(issue["fields"], ("resolution", "name"))] if issue["fields"].get("resolution") else []),
            "priority": ("names", names("priority", "name")),
            "type": ("names", names("issuetype", "name")),
            "issuetype": ("names", names("issuetype", "name")),
            "component": ("names", lists("components")),
            "fixversion": ("names", lists("fixVersions")),
            "affectedversion": ("names", lists("versions")),
            "labels": ("names", lambda issue: issue["fields"].get("labels") or []),
            "assignee": ("names", person("assignee")),
            "reporter": ("names", person("reporter")),
            "creator": ("names", person("creator")),
            "parent": ("names", lambda issue: [self.dig(issue["fields"], ("parent", "key"))]),
            "created": ("date", lambda issue: issue["fields"].get("created")),
            "createddate": ("date", lambda issue: issue["fields"].get("created")),
            "updated": ("date", lambda issue: issue["fields"].get("updated")),
            "updateddate": ("date", lambda issue: issue["fields"].get("updated")),
            "resolved": ("date", lambda issue: issue["fields"].get("resolutiondate")),
            "resolutiondate": ("date", lambda issue: issue["fields"].get("resolutiondate")),
            "issue": ("names", lambda issue: [issue["key"]]),
            "issuelinktype": ("names", lambda issue: [t for link in issue["fields"].get("issuelinks") or [] for t in (link["type"]["name"], link["type"]["inward"], link["type"]["outward"])]),
            "sprint": ("names", lambda issue: []),
        }
        if self.epic_link:
            accessor = lambda issue: [issue["fields"].get(self.epic_link)]
            number = self.epic_link.split("_")[-1]
            for name in ("epic link", self.epic_link, f"cf[{number}]"):
                fields[name] = ("names", accessor)
        if self.epic_name:
            accessor = lambda issue: [issue["fields"].get(self.epic_name)]
            number = self.epic_name.split("_")[-1]
            for name in ("epic name", self.epic_name, f"cf[{number}]"):
                fields[name] = ("names", accessor)
        return fields

    @staticmethod
    def dig(value, path):
        for key in path:
            if not isinstance(value, dict):
                return None
            value = value.get(key)
        return value

    def linked(self, args):
        key = (args[0] if args else "").upper()
        issue = self.issues.get(key)
        if not issue:
            raise QueryError(f"Issue '{key}' could not be found in function 'linkedIssues'.")
        kind = args[1].lower() if len(args) > 1 else None
        out = []
        for link in issue["fields"].get("issuelinks") or []:
            other = link.get("inwardIssue") or link.get("outwardIssue")
            phrase = link["type"]["inward"] if "inwardIssue" in link else link["type"]["outward"]
            if other and (kind is None or kind in (phrase.lower(), link["type"]["name"].lower())):
                out.append(other["key"])
        out += [s["key"] for s in issue["fields"].get("subtasks") or []]
        return out

    def versions(self, released):
        def produce(args):
            projects = [self.projects[a.upper()] for a in args if a.upper() in self.projects] or list(self.projects.values())
            return [v["name"] for p in projects for v in p.get("versions", []) if bool(v.get("released")) == released]

        return produce

    def search(self, jql, start, limit):
        tree, order = parse_clauses(jql or "")
        clauses = Clauses(
            self.query_fields(),
            {"text": ["summary", "description", "comment", "environment"], "summary": ["summary"], "description": ["description"], "comment": ["comment"], "environment": ["environment"]},
            self.t,
            {
                "linkedissues": self.linked,
                "currentuser": lambda args: ["orgbench"],
                "releasedversions": self.versions(True),
                "unreleasedversions": self.versions(False),
                "membersof": lambda args: [],
                "opensprints": lambda args: [],
                "closedsprints": lambda args: [],
                "issuehistory": lambda args: [],
                "watchedissues": lambda args: [],
                "votedissues": lambda args: [],
            },
            empty_values={"resolution": "unresolved"},
        )
        match = clauses.compile(tree)
        found = [issue for issue in self.issues.values() if match(issue)]
        number = lambda issue: int(issue["key"].split("-")[1])
        if order:
            fields = self.query_fields()
            for field, direction in reversed(order):
                if field not in fields:
                    raise QueryError(f"Not able to sort using field '{field}'.")
                kind, accessor = fields[field]
                if field in ("key", "issuekey", "id"):
                    key = number
                elif kind == "date":
                    key = lambda issue, a=accessor: (a(issue) is not None, when_of(a(issue)) if a(issue) else datetime.datetime.min.replace(tzinfo=datetime.timezone.utc))
                else:
                    key = lambda issue, a=accessor: (sorted(str(v).lower() for v in a(issue) if v) or [""])[0]
                found.sort(key=key, reverse=direction == "desc")
        elif clauses.words:
            scores = rank(found, clauses.words, {"summary": 3.0, "description": 1.0, "comment": 0.5, "environment": 0.5})
            found.sort(key=lambda issue: (-scores.get(id(issue), 0), -number(issue)))
        else:
            found.sort(key=number, reverse=True)
        return found[start : start + limit], len(found)

    def rebase(self, value):
        """The JSON with each REST URL of the real site on this server."""
        text = json.dumps(value)
        if self.web:
            text = text.replace(f'"{self.web}/rest/', f'"{self.base}/rest/')
        return json.loads(text)

    def shape(self, issue, fields_param, expand, default="*all"):
        wanted = [f.strip() for f in (fields_param or default).split(",") if f.strip()]
        all_fields = issue["fields"]
        chosen = set()
        for name in wanted:
            if name in ("*all",):
                chosen |= set(all_fields)
            elif name == "*navigable":
                chosen |= set(all_fields) - NAVIGABLE_SKIP
            elif name.startswith("-"):
                chosen.discard(name[1:])
            else:
                chosen.add(name)
        out = {"expand": "renderedFields,names,schema,operations,editmeta,changelog,versionedRepresentations", "id": issue["id"], "self": f"{self.base}/rest/api/2/issue/{issue['id']}", "key": issue["key"], "fields": {k: all_fields[k] for k in chosen if k in all_fields}}
        expands = {e.strip() for e in (expand or "").split(",")}
        if "changelog" in expands:
            out["changelog"] = issue.get("changelog") or {"startAt": 0, "maxResults": 0, "total": 0, "histories": []}
        if "names" in expands:
            out["names"] = {k: self.names.get(k, k) for k in out["fields"]}
        if "renderedFields" in expands:
            out["renderedFields"] = {k: v for k, v in out["fields"].items() if isinstance(v, str)}
        return self.rebase(out)

    def user(self, name):
        user = self.users.get((name or "").lower())
        if not user:
            return None
        return {"self": f"{self.base}/rest/api/2/user?username={urllib.parse.quote(user['name'])}", "name": user["name"], "key": user.get("key") or user["name"], "displayName": user.get("displayName") or user["name"], "active": True, "timeZone": "UTC"}

    def handle(self, method, path, params, body):
        parts = [urllib.parse.unquote(p) for p in path.split("/") if p]
        if parts[:2] == ["rest", "agile"]:
            return 200, {"maxResults": 50, "startAt": 0, "isLast": True, "values": []}
        if parts[:3] != ["rest", "api", "2"] and parts[:3] != ["rest", "api", "latest"]:
            return 404, {"errorMessages": ["Not found."]}
        rest = parts[3:]
        if method not in ("GET", "HEAD") and rest[:1] != ["search"]:
            return 403, {"errorMessages": ["This Jira server is a read-only snapshot."]}
        if rest == ["serverInfo"]:
            return 200, {"baseUrl": self.base, "version": "10.3.26", "versionNumbers": [10, 3, 26], "deploymentType": "Server", "serverTitle": "Jira snapshot", "serverTime": self.t.strftime("%Y-%m-%dT%H:%M:%S.000+0000")}
        if rest == ["myself"]:
            return 200, {"self": f"{self.base}/rest/api/2/user?username=orgbench", "name": "orgbench", "key": "orgbench", "displayName": "OrgBench reader", "active": True, "timeZone": "UTC", "groups": {"size": 0, "items": []}}
        if rest == ["field"]:
            return 200, self.fields_list
        if rest == ["project"]:
            return 200, [self.rebase({k: p.get(k) for k in ("self", "id", "key", "name", "description", "lead", "projectCategory")}) for p in self.projects.values()]
        if len(rest) >= 2 and rest[0] == "project" and rest[1].upper() in self.projects:
            project = self.projects[rest[1].upper()]
            if len(rest) == 2:
                return 200, self.rebase(project)
            if rest[2:] == ["versions"]:
                return 200, self.rebase(project.get("versions", []))
            if rest[2:] == ["components"]:
                return 200, self.rebase(project.get("components", []))
        if rest == ["projects", "picker"]:
            query = (params.get("query") or "").lower()
            return 200, {"projects": [{"key": p["key"], "name": p["name"]} for p in self.projects.values() if query in p["key"].lower() or query in p["name"].lower()], "total": len(self.projects)}
        if rest == ["issueLinkType"]:
            return 200, {"issueLinkTypes": list(self.link_types.values())}
        if rest == ["status"]:
            return 200, list(self.statuses.values())
        if rest == ["user"]:
            user = self.user(params.get("username") or params.get("key"))
            return (200, user) if user else (404, {"errorMessages": ["The user does not exist."]})
        if rest[:2] == ["user", "search"] or rest[:3] == ["user", "assignable", "search"]:
            query = (params.get("username") or params.get("query") or "").lower()
            hits = [self.user(name) for name, u in self.users.items() if query and (query in name or query in (u.get("displayName") or "").lower())]
            return 200, hits[: int(params.get("maxResults") or 50)]
        if rest == ["search"]:
            source = {**params, **(body or {})}
            try:
                start = int(source.get("startAt") or 0)
                limit = min(int(source.get("maxResults") or 50), 1000)
            except (TypeError, ValueError):
                return 400, {"errorMessages": ["startAt and maxResults must be numbers."], "errors": {}}
            fields_param = source.get("fields")
            if isinstance(fields_param, list):
                fields_param = ",".join(fields_param)
            expand = source.get("expand")
            if isinstance(expand, list):
                expand = ",".join(expand)
            try:
                issues, total = self.search(source.get("jql") or "", start, limit)
            except QueryError as error:
                return 400, {"errorMessages": [str(error)], "errors": {}}
            return 200, {"expand": "schema,names", "startAt": start, "maxResults": limit, "total": total, "issues": [self.shape(issue, fields_param, expand, default="*navigable") for issue in issues]}
        if len(rest) >= 2 and rest[0] == "issue":
            issue = self.issues.get(rest[1].upper()) or next((i for i in self.issues.values() if i["id"] == rest[1]), None)
            if not issue:
                return 404, {"errorMessages": ["Issue Does Not Exist"], "errors": {}}
            if len(rest) == 2:
                return 200, self.shape(issue, params.get("fields"), params.get("expand"))
            tail = rest[2:]
            comments = (issue["fields"].get("comment") or {}).get("comments", [])
            if tail == ["comment"]:
                start = int(params.get("startAt") or 0)
                limit = int(params.get("maxResults") or 5000)
                return 200, self.rebase({"startAt": start, "maxResults": limit, "total": len(comments), "comments": comments[start : start + limit]})
            if len(tail) == 2 and tail[0] == "comment":
                comment = next((c for c in comments if str(c.get("id")) == tail[1]), None)
                return (200, self.rebase(comment)) if comment else (404, {"errorMessages": ["The comment does not exist."]})
            if tail == ["remotelink"]:
                return 200, issue.get("remotelinks") or []
            if tail == ["watchers"]:
                return 200, {"watchCount": 0, "isWatching": False, "watchers": []}
            if tail == ["transitions"]:
                return 200, {"expand": "transitions", "transitions": []}
            if tail == ["worklog"]:
                return 200, {"startAt": 0, "maxResults": 0, "total": 0, "worklogs": []}
            if tail == ["changelog"]:
                histories = (issue.get("changelog") or {}).get("histories", [])
                return 200, {"startAt": 0, "maxResults": len(histories), "total": len(histories), "isLast": True, "values": histories}
        return 404, {"errorMessages": ["This Jira snapshot does not serve this resource."], "errors": {}}


# Confluence Server/DC REST


class Confluence:
    def __init__(self, store, manifest):
        self.t = when_of(manifest["snapshotT"])
        self.spaces = {p.stem: json.loads(p.read_text()) for p in sorted((store / "confluence" / "spaces").glob("*.json"))}
        self.pages = {}
        for path in sorted((store / "confluence" / "pages").glob("*.json")):
            page = json.loads(path.read_text())
            body = plain(page["body"]["storage"]["value"])
            page["plain"] = body
            page["text"] = {"title": normal(page["title"]), "body": normal(body)}
            self.pages[page["id"]] = page
        self.children = collections.defaultdict(list)
        for page in self.pages.values():
            if page["ancestors"]:
                self.children[page["ancestors"][-1]["id"]].append(page["id"])
        self.base = ""

    def content(self, page, expand):
        expands = {e.strip() for e in (expand or "").split(",") if e.strip()}
        out = {
            "id": page["id"],
            "type": "page",
            "status": "current",
            "title": page["title"],
            "_links": {"webui": page["_links"]["webui"], "self": f"{self.base}/rest/api/content/{page['id']}", "tinyui": f"/x/{page['id']}", "base": self.base, "context": "/confluence"},
            "_expandable": {"space": f"/rest/api/space/{page['space']['key']}", "body": "", "version": "", "ancestors": "", "history": "", "children": f"/rest/api/content/{page['id']}/child"},
        }
        tops = {e.split(".")[0] for e in expands}
        if "space" in tops:
            out["space"] = {"key": page["space"]["key"], "name": page["space"].get("name"), "type": "global", "_links": {"webui": f"/display/{page['space']['key']}"}}
        if "version" in tops:
            out["version"] = page["version"]
        if "history" in tops:
            out["history"] = {**page["history"], "latest": True}
        if "ancestors" in tops:
            out["ancestors"] = [{"id": a["id"], "type": "page", "status": "current", "title": a.get("title") or self.pages.get(a["id"], {}).get("title", "")} for a in page["ancestors"]]
        if "body" in tops:
            storage = {"value": page["body"]["storage"]["value"], "representation": "storage"}
            out["body"] = {"storage": storage, "view": {"value": page["body"]["storage"]["value"], "representation": "view"}}
        if "metadata" in tops:
            out["metadata"] = {"labels": {"results": (page.get("metadata") or {}).get("labels", {}).get("results", []), "start": 0, "limit": 200, "size": len((page.get("metadata") or {}).get("labels", {}).get("results", []))}}
        if "children" in tops:
            kids = [self.content(self.pages[c], "") for c in self.children.get(page["id"], [])]
            out["children"] = {"page": {"results": kids, "start": 0, "limit": 200, "size": len(kids)}, "attachment": {"results": [], "start": 0, "limit": 25, "size": 0}}
        return out

    def query_fields(self):
        labels = lambda page: [l["name"] for l in (page.get("metadata") or {}).get("labels", {}).get("results", [])]
        return {
            "space": ("names", lambda page: [page["space"]["key"]]),
            "space.key": ("names", lambda page: [page["space"]["key"]]),
            "type": ("names", lambda page: ["page"]),
            "id": ("names", lambda page: [page["id"]]),
            "content": ("names", lambda page: [page["id"]]),
            "label": ("names", labels),
            "ancestor": ("names", lambda page: [a["id"] for a in page["ancestors"]]),
            "parent": ("names", lambda page: [page["ancestors"][-1]["id"]] if page["ancestors"] else []),
            "creator": ("names", lambda page: [page["history"]["createdBy"].get("username"), page["history"]["createdBy"].get("displayName")]),
            "contributor": ("names", lambda page: [page["version"]["by"].get("username"), page["history"]["createdBy"].get("username")]),
            "created": ("date", lambda page: page["history"]["createdDate"]),
            "lastmodified": ("date", lambda page: page["version"]["when"]),
            "title": ("names", lambda page: [page["title"]]),
        }

    def search(self, cql, start, limit):
        tree, order = parse_clauses(cql or "")
        clauses = Clauses(
            self.query_fields(),
            {"text": ["title", "body"], "sitesearch": ["title", "body"], "title": ["title"]},
            self.t,
            {"currentuser": lambda args: ["orgbench"]},
        )
        match = clauses.compile(tree)
        found = [page for page in self.pages.values() if match(page)]
        if order:
            fields = self.query_fields()
            for field, direction in reversed(order):
                if field not in fields:
                    raise QueryError(f"Could not sort by the field '{field}'.")
                kind, accessor = fields[field]
                key = (lambda page, a=accessor: when_of(a(page))) if kind == "date" else (lambda page, a=accessor: str((a(page) or [""])[0]).lower())
                found.sort(key=key, reverse=direction == "desc")
        elif clauses.words:
            scores = rank(found, clauses.words, {"title": 3.0, "body": 1.0})
            found.sort(key=lambda page: (-scores.get(id(page), 0), page["title"]))
        else:
            found.sort(key=lambda page: page["version"]["when"], reverse=True)
        return found[start : start + limit], len(found), clauses.words

    def result(self, page, words, expand):
        content = self.content(page, ",".join(e.removeprefix("content.") for e in (expand or "").split(",") if e.startswith("content.")))
        return {
            "content": content,
            "title": highlight(page["title"], words),
            "excerpt": highlight(page["plain"], words, limit=300),
            "url": page["_links"]["webui"],
            "resultGlobalContainer": {"title": self.spaces.get(page["space"]["key"], {}).get("name", page["space"]["key"]), "displayUrl": f"/spaces/{page['space']['key']}/overview"},
            "entityType": "content",
            "iconCssClass": "aui-icon content-type-page",
            "lastModified": page["version"]["when"],
            "timestamp": int(when_of(page["version"]["when"]).timestamp() * 1000),
        }

    def handle(self, method, path, params):
        parts = [urllib.parse.unquote(p) for p in path.split("/") if p]
        if parts[:2] != ["rest", "api"]:
            return 404, {"statusCode": 404, "message": "Not found."}
        if method not in ("GET", "HEAD"):
            return 403, {"statusCode": 403, "message": "This Confluence server is a read-only snapshot."}
        rest = parts[2:]
        start = int(params.get("start") or 0)
        limit = min(int(params.get("limit") or 25), 200)
        page_list = lambda items, size_total=None: {"results": items, "start": start, "limit": limit, "size": len(items), "_links": {"base": self.base, "context": "/confluence"}, **({"totalSize": size_total} if size_total is not None else {})}
        if rest == ["user", "current"] or rest == ["user"]:
            return 200, {"type": "known", "username": "orgbench", "userKey": "orgbench", "displayName": "OrgBench reader"}
        if rest[:1] == ["group"]:
            return 200, page_list([])
        if rest == ["space"]:
            spaces = [{"key": s["key"], "name": s["name"], "type": "global", "_links": {"webui": f"/display/{s['key']}"}} for s in self.spaces.values()]
            return 200, page_list(spaces[start : start + limit])
        if len(rest) == 2 and rest[0] == "space":
            space = self.spaces.get(rest[1])
            return (200, {**space, "type": "global"}) if space else (404, {"statusCode": 404, "message": f"No space with key : {rest[1]}"})
        if rest in (["search"], ["content", "search"]):
            try:
                found, total, words = self.search(params.get("cql") or "", start, limit)
            except QueryError as error:
                return 400, {"statusCode": 400, "message": f"Could not parse cql : {params.get('cql')}: {error}"}
            if rest == ["search"]:
                return 200, {**page_list([self.result(p, words, params.get("expand")) for p in found], total), "cqlQuery": params.get("cql"), "totalSize": total}
            return 200, {**page_list([self.content(p, params.get("expand")) for p in found], total), "cqlQuery": params.get("cql")}
        if rest == ["content"]:
            items = [p for p in self.pages.values() if (not params.get("spaceKey") or p["space"]["key"] == params["spaceKey"]) and (not params.get("title") or p["title"] == params["title"]) and params.get("type", "page") == "page"]
            items.sort(key=lambda p: p["title"])
            return 200, page_list([self.content(p, params.get("expand")) for p in items[start : start + limit]])
        if len(rest) >= 2 and rest[0] == "content":
            page = self.pages.get(rest[1])
            if not page:
                return 404, {"statusCode": 404, "message": f"No content found with id : {rest[1]}"}
            tail = rest[2:]
            if not tail:
                if params.get("status") == "historical" and params.get("version") and int(params["version"]) != page["version"]["number"]:
                    return 404, {"statusCode": 404, "message": "This snapshot holds only the version of each page at its date."}
                return 200, self.content(page, params.get("expand"))
            if tail in (["child", "page"], ["descendant", "page"]):
                ids = self.children.get(page["id"], []) if tail[0] == "child" else [p["id"] for p in self.pages.values() if any(a["id"] == page["id"] for a in p["ancestors"])]
                kids = [self.content(self.pages[i], params.get("expand")) for i in ids]
                return 200, page_list(kids[start : start + limit])
            if tail == ["child"]:
                kids = [self.content(self.pages[i], "") for i in self.children.get(page["id"], [])]
                return 200, {"page": page_list(kids), "attachment": page_list([]), "comment": page_list([])}
            if tail[:1] in (["child"], ["property"], ["restriction"]):
                return 200, page_list([])
            if tail == ["label"]:
                return 200, page_list((page.get("metadata") or {}).get("labels", {}).get("results", []))
            if tail == ["history"]:
                return 200, {**page["history"], "latest": True, "lastUpdated": page["version"]}
            if tail == ["version"]:
                return 200, page_list([page["version"]])
        return 404, {"statusCode": 404, "message": "This Confluence snapshot does not serve this resource."}


# Pony Mail (lists.apache.org)


class PonyMail:
    def __init__(self, store, manifest):
        self.t = when_of(manifest["snapshotT"])
        self.lists = {}
        self.messages = {}
        self.parent = {}
        for folder in sorted((store / "mail").glob("*")):
            name, domain = folder.name.split("@", 1)
            self.lists[folder.name] = {"name": name, "domain": domain}
            for path in sorted((folder / "messages").glob("*.json")):
                message = json.loads(path.read_text())
                message["listKey"] = folder.name
                message["text"] = {"subject": normal(message.get("subject") or ""), "body": normal(message.get("body") or ""), "from": normal(message.get("from") or "")}
                self.messages[message["id"]] = message
            threads = json.loads((folder / "threads.json").read_text())

            def walk(node, root):
                self.parent[node["tid"]] = root
                for child in node.get("children", []):
                    walk(child, root)

            for node in threads:
                walk(node, node["tid"])
            self.lists[folder.name]["threads"] = threads
        self.tree = {node["tid"]: node for info in self.lists.values() for node in info["threads"]}

    def summary(self, message, full=False):
        keys = ("id", "mid", "message-id", "in-reply-to", "subject", "from", "epoch", "list", "list_raw", "private", "attachments", "gravatar")
        out = {k: message.get(k) for k in keys if k in message}
        out["body"] = message.get("body") if full else (message.get("body") or "")[:200]
        if full:
            out.update({k: message.get(k) for k in ("references", "date")})
        return out

    def window(self, params):
        """The time range of a stats query: `d=YYYY-MM`, `d=lte=NM`, `d=gte=NM`, `d=dfr=YYYY-MM-DD|dto=YYYY-MM-DD`; `now` is T."""
        spec = params.get("d") or ""
        end = self.t
        start = end - datetime.timedelta(days=31)
        month = re.fullmatch(r"(\d{4})-(\d{1,2})", spec)
        span = re.fullmatch(r"(lte|gte)=(\d+)([dwMy])", spec)
        dates = dict(re.findall(r"(dfr|dto)=(\d{4}-\d{2}-\d{2})", spec))
        if month:
            year, number = int(month.group(1)), int(month.group(2))
            start = datetime.datetime(year, number, 1, tzinfo=datetime.timezone.utc)
            end = (start + datetime.timedelta(days=32)).replace(day=1)
        elif span:
            days = int(span.group(2)) * {"d": 1, "w": 7, "M": 31, "y": 366}[span.group(3)]
            if span.group(1) == "lte":
                start = self.t - datetime.timedelta(days=days)
            else:
                start, end = datetime.datetime(1990, 1, 1, tzinfo=datetime.timezone.utc), self.t - datetime.timedelta(days=days)
        elif dates:
            start = datetime.datetime.fromisoformat(dates.get("dfr", "1990-01-01")).replace(tzinfo=datetime.timezone.utc)
            end = datetime.datetime.fromisoformat(dates.get("dto", self.t.date().isoformat())).replace(tzinfo=datetime.timezone.utc) + datetime.timedelta(days=1)
        return start.timestamp(), min(end, self.t + datetime.timedelta(seconds=1)).timestamp()

    def stats(self, params):
        list_key = f"{params.get('list', '')}@{params.get('domain', '')}"
        if list_key not in self.lists:
            return 404, {"error": "No such list"}
        low, high = self.window(params)
        query = params.get("q") or ""
        matcher, patterns = text_query(query, default="AND") if query else (None, [])
        found = []
        for message in self.messages.values():
            if message["listKey"] != list_key or not (low <= message["epoch"] < high):
                continue
            text = message["text"]
            if params.get("header_from") and normal(params["header_from"]) not in text["from"]:
                continue
            if params.get("header_subject") and normal(params["header_subject"]) not in text["subject"]:
                continue
            if matcher and not matcher(f"{text['subject']} {text['body']} {text['from']}"):
                continue
            found.append(message)
        found.sort(key=lambda m: m["epoch"], reverse=True)
        roots = []
        for message in found:
            root = self.parent.get(message["id"], message["id"])
            if root not in roots:
                roots.append(root)
        threads = [self.thread_struct(self.tree[r]) for r in roots if r in self.tree]
        participants = collections.Counter(m.get("from") for m in found)
        return 200, {
            "hits": len(found),
            "numparts": len(participants),
            "no_threads": len(threads),
            "emails": [self.summary(m) for m in found[:1000]],
            "thread_struct": threads,
            "participants": [{"name": name, "count": count} for name, count in participants.most_common(10)],
            "searchlist": f"<{params.get('list')}.{params.get('domain')}>",
            "domain": params.get("domain"),
            "name": params.get("list"),
            "list": f"{params.get('list')}@{params.get('domain')}",
            "searchParams": params,
            "unixtime": int(self.t.timestamp()),
        }

    def thread_struct(self, node):
        message = self.messages.get(node["tid"], {})
        return {"tid": node["tid"], "subject": message.get("subject"), "epoch": message.get("epoch"), "nest": 1, "children": [self.thread_struct(c) for c in node.get("children", [])]}

    def handle(self, path, params):
        name = path.rsplit("/", 1)[-1]
        if name == "preferences.lua":
            lists = collections.defaultdict(dict)
            for info in self.lists.values():
                lists[info["domain"]][info["name"]] = sum(1 for m in self.messages.values() if m["listKey"] == f"{info['name']}@{info['domain']}")
            return 200, {"lists": lists, "login": {}}
        if name == "stats.lua":
            return self.stats(params)
        if name in ("email.lua", "thread.lua"):
            mid = params.get("id") or ""
            message = self.messages.get(mid) or next((m for m in self.messages.values() if (m.get("message-id") or "").strip("<>") == mid.strip("<>")), None)
            if not message:
                return 404, {"error": "Email not found."}
            if name == "email.lua":
                return 200, self.summary(message, full=True)
            root = self.parent.get(message["id"], message["id"])
            ids = []

            def walk(node):
                ids.append(node["tid"])
                for child in node.get("children", []):
                    walk(child)

            walk(self.tree.get(root, {"tid": root}))
            emails = [self.summary(self.messages[i], full=True) for i in ids if i in self.messages]
            return 200, {"thread": {**self.summary(self.messages[root], full=True), "children": self.thread_struct(self.tree.get(root, {"tid": root}))["children"]}, "emails": emails}
        return 404, {"error": "This list archive serves preferences.lua, stats.lua, thread.lua and email.lua."}


class StoreTwin(source_twin.Twin):
    def __init__(self, store, out=None):
        self.ready = threading.Event()
        self.out = out
        self.calls = {"requests": 0, "github": collections.Counter(), "jira": collections.Counter(), "confluence": collections.Counter(), "mail": collections.Counter(), "statuses": collections.Counter(), "unknown": []}
        self.lock = threading.Lock()
        self.error = None
        self.save()

        def load():
            try:
                manifest = json.loads((store / "manifest.json").read_text())
                self.github = GitHub(StoreSnapshot(store)) if (store / "github").exists() else None
                self.jira = Jira(store, manifest) if (store / "jira").exists() else None
                self.confluence = Confluence(store, manifest) if (store / "confluence").exists() else None
                self.mail = PonyMail(store, manifest) if (store / "mail").exists() else None
            except Exception as error:  # noqa: BLE001 - the error answers each request
                self.error = repr(error)
            self.ready.set()

        threading.Thread(target=load, daemon=True).start()


def make_handler(twin):
    github_handler = source_twin.make_handler(twin)

    class Handler(github_handler):
        def send_plain_json(self, status, data):
            body = json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json;charset=UTF-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def answer(self, body):
            twin.ready.wait()
            url = urllib.parse.urlsplit(self.path)
            params = dict(urllib.parse.parse_qsl(url.query, keep_blank_values=True))
            path = url.path
            host = self.headers.get("host", "localhost")
            if twin.error:
                twin.count(None, None, 500, path)
                return self.send_plain_json(500, {"message": f"the source twin failed to load: {twin.error}"})
            if path.startswith("/jira/") and twin.jira:
                twin.jira.base = f"http://{host}/jira"
                status, data = twin.jira.handle(self.command, path[len("/jira") :], params, body if isinstance(body, dict) else None)
                twin.count("jira", source_twin.route_name([p for p in path[len("/jira/") :].split("/") if p and not re.fullmatch(r"[A-Z][A-Z0-9]*-\d+", p)]), status, path)
                return self.send_plain_json(status, data)
            if path.startswith("/confluence/") and twin.confluence:
                twin.confluence.base = f"http://{host}/confluence"
                status, data = twin.confluence.handle(self.command, path[len("/confluence") :], params)
                twin.count("confluence", source_twin.route_name([p for p in path[len("/confluence/") :].split("/") if p]), status, path)
                return self.send_plain_json(status, data)
            if path.startswith("/api/") and path.endswith(".lua") and twin.mail:
                status, data = twin.mail.handle(path, params)
                twin.count("mail", path.rsplit("/", 1)[-1], status, path)
                return self.send_plain_json(status, data)
            if path in ("/", "/_ping", "/health"):
                twin.count(None, None, 200, path)
                return self.send_plain_json(200, {"github": "/api/v3", "jira": "/jira/rest/api/2", "confluence": "/confluence/rest/api", "mail": "/api/stats.lua"})
            if twin.github and (path.startswith("/api/v3") or path == "/api/graphql"):
                return super().answer(body)
            twin.count(None, None, 404, path)
            return self.send_plain_json(404, {"message": "Not Found"})

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--store", type=Path, required=True, help="the vendor-JSON store of the org")
    parser.add_argument("--port", type=int, default=80)
    parser.add_argument("--host", default="")
    parser.add_argument("--out", help="the folder of calls.json")
    args = parser.parse_args()
    twin = StoreTwin(args.store, args.out)
    http.server.ThreadingHTTPServer((args.host, args.port), make_handler(twin)).serve_forever()


if __name__ == "__main__":
    main()
