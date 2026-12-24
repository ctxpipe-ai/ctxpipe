"""A stub of Atlassian's hosted Rovo MCP server, for the dry run of the arm `tools-rovo` (RUNNER.md, "The dry run").

The dry run tests the path of the arm (the MCP proxy, the egress, the record
and the citations) with no Atlassian call and no token. The stub writes a
stub site to DIR: `site.json` (the stub Cloud ids of two pages of the store)
and `stub.env` (a stub token, which is no secret). It then serves the MCP
protocol on 0.0.0.0:PORT, so that a container of the trial reaches it at
host.docker.internal. It serves public data of the store only.

It checks the Basic header of the stub token, and answers in the tool names
of the hosted server: `search` (the two pages and the issue FLINK-25421, the
known records of `rovo_load.py probe`), `getConfluenceContent`, and two write
tools that it refuses for the scopes, as the server refuses the scoped token.
Each request goes to DIR/requests.jsonl.

  python3 rovo_stub.py PORT DIR [--store STORE]
"""

import argparse
import html
import http.server
import json
import re
from pathlib import Path

import rovo_load

SITE = "stub-site.atlassian.net"
EMAIL, TOKEN = "stub@example.com", "stub-token"
# The stub Cloud id of each page: the FLIP-440 page (the known page of the
# probe) and the other gold page of the task flink-t5-jira-flink-40708.
PAGES = {"65601": "298781093", "65602": "406620840"}
ISSUE = "FLINK-25421"
WRITES = ("createConfluenceContent", "addOrEditJiraIssueComment")


def tools():
    text = {"type": "string"}
    return [
        {"name": "getAccessibleAtlassianResources", "description": "The sites of the token.", "inputSchema": {"type": "object", "properties": {}}},
        {"name": "search", "description": "Search Jira and Confluence (Rovo search).", "inputSchema": {"type": "object", "properties": {"cloudId": text, "query": text}, "required": ["cloudId", "query"]}},
        {"name": "getConfluenceContent", "description": "One Confluence page by id.", "inputSchema": {"type": "object", "properties": {"cloudId": text, "contentId": text}, "required": ["cloudId", "contentId"]}},
    ] + [{"name": name, "description": "A write (the stub refuses it for the scopes).", "inputSchema": {"type": "object", "properties": {"cloudId": text}}} for name in WRITES]


class Stub:
    def __init__(self, store, folder):
        self.store, self.log = store, folder / "requests.jsonl"

    def page(self, cloud_id):
        page = self.store.pages[PAGES[cloud_id]]
        text = html.unescape(re.sub(r"<[^>]+>", " ", page["body"]["storage"]["value"]))
        return {"id": cloud_id, "title": page["title"], "webUrl": f"https://{SITE}/wiki/spaces/FLINK/pages/{cloud_id}", "body": re.sub(r"\s+", " ", text)[:6000]}

    def call(self, name, arguments):
        """The text of a tool result, and its error flag."""
        if name == "getAccessibleAtlassianResources":
            return json.dumps({"data": {"resources": [{"cloudId": "stub-cloud-id", "url": f"https://{SITE}", "products": [{"id": "jira", "access": "read"}]}]}}), False
        if name == "search":
            pages = [dict(self.page(cloud_id), body=None, type="page") for cloud_id in PAGES]
            issue = {"type": "issue", "key": ISSUE, "title": self.store.issues[ISSUE]["fields"]["summary"], "url": f"https://{SITE}/browse/{ISSUE}"}
            return json.dumps({"results": pages + [issue]}), False
        if name == "getConfluenceContent" and str(arguments.get("contentId")) in PAGES:
            return json.dumps(self.page(str(arguments["contentId"]))), False
        if name in WRITES:
            return json.dumps({"error": True, "message": f'Insufficient scopes for "{name}".', "statusCode": 403}), True
        return json.dumps({"error": True, "message": f"the stub has no answer for {name}"}), True


def handler(stub):
    auth = rovo_load.basic_auth_header(EMAIL, TOKEN)

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, body=None):
            data = json.dumps(body).encode() if body is not None else b""
            self.send_response(status)
            if body is not None:
                self.send_header("content-type", "application/json")
                self.send_header("mcp-session-id", "stub-session")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
            ok = self.headers.get("authorization") == auth
            with stub.log.open("a") as log:
                log.write(json.dumps({"path": self.path, "method": body.get("method"), "tool": (body.get("params") or {}).get("name"), "auth": ok}) + "\n")
            if not ok or self.path != "/v2/mcp":
                return self.reply(401 if not ok else 404)
            if "id" not in body:
                return self.reply(202)
            method, params = body.get("method"), body.get("params") or {}
            if method == "initialize":
                result = {"protocolVersion": "2025-06-18", "serverInfo": {"name": "rovo-stub", "version": "1"}, "capabilities": {"tools": {}}}
            elif method == "tools/list":
                result = {"tools": tools()}
            elif method == "tools/call":
                text, error = stub.call(params.get("name"), params.get("arguments") or {})
                result = {"content": [{"type": "text", "text": text}], "isError": error}
            else:
                result = {}
            self.reply(200, {"jsonrpc": "2.0", "id": body["id"], "result": result})

        def do_GET(self):
            self.reply(405)

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("port", type=int)
    parser.add_argument("folder", help="the folder of the stub site (site.json, stub.env, requests.jsonl)")
    parser.add_argument("--store", default="~/.cache/ctxpipe-bench/flink/store", help="the vendor-JSON store of the twin")
    args = parser.parse_args()
    folder = Path(args.folder).expanduser()
    folder.mkdir(parents=True, exist_ok=True)
    store = rovo_load.Store(args.store)
    # The stub site: its issue ids name only the known issue.
    (folder / "site.json").write_text(json.dumps({"site": SITE, "cloudId": "stub-cloud-id", "pages": {page_id: cloud_id for cloud_id, page_id in PAGES.items()}, "issues": {"1": ISSUE}, "loadProblems": {}, "accountId": "stub-account", "people": ["stub-account", "Stub Person"]}, indent=1))
    (folder / "stub.env").write_text(f"ATLASSIAN_SITE={SITE}\nATLASSIAN_EMAIL={EMAIL}\nROVO_MCP_API_TOKEN={TOKEN}\n")
    http.server.ThreadingHTTPServer(("0.0.0.0", args.port), handler(Stub(store, folder))).serve_forever()


if __name__ == "__main__":
    main()
