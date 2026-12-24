"""The MCP servers `records` and `tracker` of the records arms of OrgBench (RUNNER.md, "The records arms").

The records arms copy the harness of an evaluation that a team wrote for its
own use. That harness gave the agent one local MCP server over read-only
files (`records`) and an issues-only MCP server of its issue tracker
(`tracker`). This server copies their tool names, descriptions and argument
names, and their text answers.

- `/records`: `search` (ripgrep), `files` (ripgrep --files) and `read` over
  the roots of the arm (RECORDS_ROOTS) below RECORDS_DIR. Each path is
  `<root>/<sub>`.
- `/tracker`: `issue_search`, `issue_read` and `issue_comments` over the
  GitHub issues of the source twin (source_twin.py), which this process
  serves on 127.0.0.1:8081. The twin counts each request in OUT/calls.json.

Each endpoint is the streamable HTTP transport of MCP with JSON answers. It
uses only the standard library and the `rg` binary of the image
(records-tools.yaml).

  python records_server.py --records DIR --roots zulip,PR,chat --data CORPUS --out DIR --org zulip --repos zulip,zulip-flutter
"""

import argparse
import http.server
import json
import re
import subprocess
import threading
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import source_twin

INVALID_PATH = "Invalid path or query. Use a listed relative path."
SEARCH_SECONDS = 5
SEARCH_FLAGS = ["--no-config", "--no-ignore", "--hidden", "--sort", "path"]
ISSUES_PER_PAGE = 15
COMMENTS_PER_PAGE = 50
BODY_CHARS = 9_000


def records_tools():
    """The tools of `records`, with the names, descriptions and arguments of the other harness."""
    text = {"type": "string"}
    return [
        {
            "name": "search",
            "description": "Case insensitive regex search in selected folder or all, returns paths and lines. Narrow by path. Page using skip.",
            "inputSchema": {"type": "object", "properties": {"query": text, "path": text, "skip": {"type": "integer"}}, "required": ["query"]},
        },
        {
            "name": "files",
            "description": "List paths by filename glob or directory path. Page using skip.",
            "inputSchema": {"type": "object", "properties": {"glob": text, "path": text, "skip": {"type": "integer"}}},
        },
        {
            "name": "read",
            "description": "Open one file by path, optionally start at line.",
            "inputSchema": {"type": "object", "properties": {"path": text, "start": {"type": "integer"}}, "required": ["path"]},
        },
    ]


def tracker_tools(org):
    """The tools of `tracker`: the GitHub issues of `org` only, no pull request."""
    issue = {"type": ["integer", "string"]}
    cursor = {"type": "string"}
    return [
        {
            "name": "issue_search",
            "description": f"Search the {org} GitHub issues by query or #n number.",
            "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}, "cursor": cursor}, "required": ["query"]},
        },
        {
            "name": "issue_read",
            "description": f"Read one {org} GitHub issue by its number. Optional offset in characters.",
            "inputSchema": {"type": "object", "properties": {"id": issue, "offset": {"type": "integer"}}, "required": ["id"]},
        },
        {
            "name": "issue_comments",
            "description": f"Read the comments of one {org} GitHub issue by its number.",
            "inputSchema": {"type": "object", "properties": {"id": issue, "cursor": cursor}, "required": ["id"]},
        },
    ]


class Records:
    """The read-only roots of an arm: `<root>/<sub>` paths, ripgrep search and numbered reads."""

    def __init__(self, base, roots):
        self.base = Path(base).resolve()
        self.roots = list(roots)

    def place(self, path):
        """The relative path of `path` in a root of the arm, or None when it is outside a root or has `..`."""
        if not isinstance(path, str) or not path.strip() or "\0" in path:
            return None
        parts = path.strip().strip("/").split("/")
        if ".." in parts or parts[0] not in self.roots:
            return None
        relative = "/".join(p for p in parts if p not in ("", "."))
        # A link in a repository must not lead out of its root.
        if not (self.base / relative).resolve().is_relative_to((self.base / parts[0]).resolve()):
            return None
        return relative

    def places(self, path):
        if path is None or path == "":
            return self.roots
        relative = self.place(path)
        return [relative] if relative else None

    def run(self, flags, places, skip, unit):
        skip = 0 if skip is None else skip
        if not isinstance(skip, int) or isinstance(skip, bool) or skip < 0:
            return INVALID_PATH
        try:
            done = subprocess.run(["rg", *flags, "--", *places], cwd=self.base, capture_output=True, timeout=SEARCH_SECONDS, check=False)
        except subprocess.TimeoutExpired:
            return f"Search took more than {SEARCH_SECONDS} s. Narrow by path."
        if done.returncode > 1:
            return "Invalid expression or path."
        # Lines as ripgrep counts them: only at `\n`.
        output = done.stdout.decode(errors="replace").removesuffix("\n")
        lines = output.split("\n") if output else []
        return f"{len(lines)} {unit}\n" + "\n".join(lines[skip : skip + 45])[:5_400]

    def search(self, query=None, path=None, skip=None):
        places = self.places(path)
        if not isinstance(query, str) or not query or places is None:
            return INVALID_PATH
        flags = [*SEARCH_FLAGS, "-i", "-n", "--max-columns", "350", "--max-columns-preview", "--no-heading", "--with-filename", "-e", query]
        return self.run(flags, places, skip, "matches")

    def files(self, glob=None, path=None, skip=None):
        places = self.places(path)
        if places is None or (glob is not None and not isinstance(glob, str)):
            return INVALID_PATH
        return self.run([*SEARCH_FLAGS, "--files", "-g", glob or "*"], places, skip, "files")

    def read(self, path=None, start=None):
        relative = self.place(path)
        start = 1 if start is None else start
        if relative is None or not (self.base / relative).is_file() or not isinstance(start, int) or isinstance(start, bool) or start < 1:
            return INVALID_PATH
        file = self.base / relative
        if file.stat().st_size > 2_500_000:
            return "Select a text file under 2.5 MB."
        # Lines as ripgrep numbers them: only at `\n`.
        lines = file.read_text(errors="replace").removesuffix("\n").split("\n")
        if start > len(lines):
            return "End."
        return "\n".join(f"{n} {line}" for n, line in enumerate(lines[start - 1 : start + 100], start))[:7_000]


class TrackerError(Exception):
    """A failed read of the source twin: an error of the bench, not of the agent."""


class Tracker:
    """The GitHub issues of one owner on the source twin, in the shapes of the other harness."""

    def __init__(self, org, repos, api="http://127.0.0.1:8081/api/v3"):
        self.org, self.repos, self.api = org, list(repos), api

    def get(self, path, **params):
        url = f"{self.api}{path}" + (f"?{urllib.parse.urlencode(params)}" if params else "")
        try:
            with urllib.request.urlopen(url, timeout=30) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as error:
            if error.code == 404:
                return None
            raise TrackerError(f"HTTP {error.code} for {path}") from error
        except (OSError, ValueError) as error:
            raise TrackerError(f"{type(error).__name__} for {path}") from error

    def issue(self, ref):
        """The issue that `ref` names (a number, `#n`, `<repo>#n`, `<owner>/<repo>#n` or the issue URL), or None.

        The twin has more than one repository: a number alone is the issue
        of the one repository that has an issue of that number. When more
        than one has one, the answer is the URL of each (a str), so that the
        agent reads one of them by its URL.
        """
        text = str(ref).strip()
        if match := re.fullmatch(rf"(?:https?://github\.com/)?(?:{re.escape(self.org)}/)?([\w.-]+)(?:#|/issues/)(\d+)/?", text):
            repos, number = [match.group(1)], int(match.group(2))
        elif match := re.fullmatch(r"#?(\d+)", text):
            repos, number = self.repos, int(match.group(1))
        else:
            return None
        found = [data for repo in repos if (data := self.get(f"/repos/{self.org}/{repo}/issues/{number}")) and "pull_request" not in data]
        if len(found) > 1:
            return f"More than one {self.org} repository has an issue #{number}: " + ", ".join(i["html_url"] for i in found) + ". Read one by its URL."
        return found[0] if found else None

    def issue_search(self, query=None, cursor=None):
        page = int(cursor) if str(cursor or "").isdigit() else 1
        data = self.get("/search/issues", q=f"{query} is:issue org:{self.org}", per_page=ISSUES_PER_PAGE, page=page)
        items = [{"number": i["number"], "title": i["title"], "url": i["html_url"], "state": i["state"], "updatedAt": i["updated_at"]} for i in data["items"]]
        more = page * ISSUES_PER_PAGE < min(data["total_count"], source_twin.SEARCH_LIMIT)
        return {"items": items, "next": str(page + 1) if more else None}

    def issue_read(self, id=None, offset=None):
        issue = self.issue(id)
        if not isinstance(issue, dict):
            return issue
        offset = offset if isinstance(offset, int) and offset > 0 else 0
        body = issue.get("body") or ""
        return {
            "number": issue["number"], "title": issue["title"], "url": issue["html_url"], "state": issue["state"], "updatedAt": issue["updated_at"],
            "body": body[offset : offset + BODY_CHARS],
            "nextOffset": offset + BODY_CHARS if offset + BODY_CHARS < len(body) else None,
        }

    def issue_comments(self, id=None, cursor=None):
        issue = self.issue(id)
        if not isinstance(issue, dict):
            return issue
        page = int(cursor) if str(cursor or "").isdigit() else 1
        path = urllib.parse.urlsplit(issue["comments_url"]).path.removeprefix("/api/v3")
        comments = self.get(path, per_page=COMMENTS_PER_PAGE, page=page) or []
        more = page * COMMENTS_PER_PAGE < issue["comments"]
        # The URL of the issue: the answer says which issue the comments are of.
        return {"url": issue["html_url"], "comments": [{"id": c["id"], "body": c["body"], "createdAt": c["created_at"]} for c in comments], "next": str(page + 1) if more else None}


def call_tool(server, name, arguments):
    """The MCP result of one tool call: a text, an error text, or `Tracker read failed:` for an error of the bench.

    A tracker answer that is a text (no such issue, or a number of more than one repository) is an error result.
    """
    arguments = arguments if isinstance(arguments, dict) else {}
    tracker = isinstance(server, Tracker)
    tools = {t["name"]: t["inputSchema"]["properties"] for t in (tracker_tools(server.org) if tracker else records_tools())}
    if name not in tools:
        return {"content": [{"type": "text", "text": f"Unknown tool {str(name)[:100]}."}], "isError": True}
    try:
        answer = getattr(server, name)(**{k: v for k, v in arguments.items() if k in tools[name]})
    except TrackerError as error:
        return {"content": [{"type": "text", "text": f"Tracker read failed: {error}"}], "isError": True}
    if answer is None:
        answer = f"No {server.org} GitHub issue {str(arguments.get('id'))[:100]}."
    if isinstance(answer, str):
        return {"content": [{"type": "text", "text": answer}], **({"isError": True} if tracker else {})}
    return {"content": [{"type": "text", "text": json.dumps(answer)}]}


def make_handler(records, tracker, ready):
    servers = {"/records": records, "/tracker": tracker}

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def send(self, status, data=None):
            body = b"" if data is None else json.dumps(data).encode()
            self.send_response(status)
            if data is not None:
                self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/ready":
                return self.send(200 if ready() else 503, {"ready": ready()})
            # No server stream: the answers come in each POST.
            self.send(405)

        def do_DELETE(self):
            self.send(200 if self.path in servers else 404)

        def do_POST(self):
            server = servers.get(self.path.rstrip("/"))
            length = int(self.headers.get("content-length") or 0)
            try:
                message = json.loads(self.rfile.read(length) or b"null")
            except ValueError:
                message = None
            if server is None:
                return self.send(404)
            if not isinstance(message, dict):
                return self.send(400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
            method, params = message.get("method"), message.get("params") or {}
            if "id" not in message:
                return self.send(202)
            if method == "initialize":
                name = "records" if server is records else "tracker"
                result = {"protocolVersion": params.get("protocolVersion") or "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": name, "version": "1.0.0"}}
            elif method == "tools/list":
                result = {"tools": records_tools() if server is records else tracker_tools(tracker.org)}
            elif method == "tools/call":
                result = call_tool(server, params.get("name"), params.get("arguments"))
            elif method == "ping":
                result = {}
            else:
                return self.send(200, {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32601, "message": f"Method not found: {str(method)[:100]}"}})
            self.send(200, {"jsonrpc": "2.0", "id": message["id"], "result": result})

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--records", type=Path, required=True, help="the records view: one folder for each root")
    parser.add_argument("--roots", required=True, help="the roots of the arm, comma-separated, in the order of the prompt")
    parser.add_argument("--data", type=Path, required=True, help="the corpus folder with github/, chat/ and frontmatter.json (source_twin.py)")
    parser.add_argument("--out", help="the folder of the calls.json of the twin")
    parser.add_argument("--org", required=True, help="the GitHub owner of the issues")
    parser.add_argument("--repos", required=True, help="the repositories of the twin plan, comma-separated: a bare issue number is the issue of the one repository that has it, else the answer gives the URL of each")
    args = parser.parse_args()
    twin = source_twin.Twin(args.data, args.out)
    threading.Thread(target=http.server.ThreadingHTTPServer(("127.0.0.1", 8081), source_twin.make_handler(twin)).serve_forever, daemon=True).start()
    records = Records(args.records, args.roots.split(","))
    tracker = Tracker(args.org, args.repos.split(","))
    ready = lambda: twin.ready.is_set() and not twin.error
    http.server.ThreadingHTTPServer(("", 80), make_handler(records, tracker, ready)).serve_forever()


if __name__ == "__main__":
    main()
