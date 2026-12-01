"""A cached, rate-limited reader of the public gitlab.com API (CTX-1912).

The GitLab twin of OrgBench (ADR-075) keeps what the vendor API returns. This
module makes each read once: it writes the body and the paging headers of each
response to one file under CACHE (named by the hash of the URL), so a second run
makes no request. A token in GITLAB_TOKEN (scope `read_api`) is optional: the
anonymous quota of gitlab.com is a few hundred requests an hour for each IP.
The cache key does not hold the token, so a run with a token reuses the
anonymous reads.
"""

import hashlib
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

API = "https://gitlab.com/api/v4"
GRAPHQL = "https://gitlab.com/api/graphql"
USER_AGENT = "ctxpipe-orgbench-mirror/0.1 (+https://github.com/ctxpipe-ai)"
# Keep below the anonymous limit of 500 a minute.
MIN_INTERVAL = 60 / 400


class BudgetExhausted(Exception):
    """The request budget of this burst is used, or the anonymous quota is."""


class Client:
    def __init__(self, cache, budget=None):
        self.cache = Path(cache)
        self.cache.mkdir(parents=True, exist_ok=True)
        self.last = 0.0
        self.requests = 0
        # Without a token: stop the burst after this many requests, so the
        # pull leaves part of the hourly quota of this IP to other callers.
        self.budget = budget
        self.lock = threading.Lock()
        self.headers = {"User-Agent": USER_AGENT, "Content-Type": "application/json"}
        if os.environ.get("GITLAB_TOKEN"):
            self.headers["Authorization"] = f"Bearer {os.environ['GITLAB_TOKEN']}"

    def _fetch(self, url, data=None):
        key = hashlib.sha256((url + (data or "")).encode()).hexdigest()
        path = self.cache / key[:2] / f"{key}.json"
        if path.exists():
            return json.loads(path.read_text())
        for attempt in range(8):
            with self.lock:
                if self.budget is not None and self.requests >= self.budget:
                    raise BudgetExhausted(f"{self.requests} requests")
                start = max(time.monotonic(), self.last + MIN_INTERVAL)
                self.last = start
                self.requests += 1
            time.sleep(max(0.0, start - time.monotonic()))
            request = urllib.request.Request(
                url,
                data=data.encode() if data else None,
                headers=self.headers,
            )
            try:
                with urllib.request.urlopen(request, timeout=90) as response:
                    body = response.read()
                    status = response.status
                    headers = response.headers
            except urllib.error.HTTPError as error:
                print(f"http {error.code} attempt {attempt}: {url} {(data or '')[-200:]}", file=sys.stderr, flush=True)
                if error.code == 429 and "Authorization" not in self.headers:
                    self.budget = 0
                    raise BudgetExhausted("anonymous quota (429)")
                if error.code in (429, 500, 502, 503, 504):
                    time.sleep(int(error.headers.get("Retry-After") or 0) or 5 * (attempt + 1))
                    continue
                body, status, headers = error.read(), error.code, error.headers
            except (urllib.error.URLError, TimeoutError, ConnectionError) as error:
                print(f"{error!r} attempt {attempt}: {url} {(data or '')[-200:]}", file=sys.stderr, flush=True)
                time.sleep(5 * (attempt + 1))
                continue
            record = {
                "url": url,
                "status": status,
                "fetched_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "next_page": headers.get("x-next-page") or "",
                "total": headers.get("x-total") or "",
                "link": headers.get("link") or "",
                "body": json.loads(body) if body else None,
            }
            body_json = record["body"]
            failed = isinstance(body_json, dict) and body_json.get("errors") and not body_json.get("data")
            # A GraphQL error comes with HTTP 200; do not keep it, so a later run asks again.
            if status in (200, 404, 403) and not failed:
                path.parent.mkdir(exist_ok=True)
                path.write_text(json.dumps(record))
            return record
        raise RuntimeError(f"gave up on {url}")

    def get(self, path, **params):
        """One page of a REST read; the record with status and body."""
        query = urllib.parse.urlencode(params, doseq=True)
        return self._fetch(f"{API}{path}" + (f"?{query}" if query else ""))

    def pages(self, path, **params):
        """All items of a paged REST list, in order (offset paging)."""
        params.setdefault("per_page", 100)
        page = 1
        while True:
            record = self.get(path, page=page, **params)
            if record["status"] != 200:
                return
            yield from record["body"]
            if not record["next_page"]:
                return
            page = int(record["next_page"])

    def keyset(self, path, **params):
        """All items of a REST list with keyset paging (for lists over 50,000)."""
        params.setdefault("per_page", 100)
        params["pagination"] = "keyset"
        url = f"{API}{path}?" + urllib.parse.urlencode(params, doseq=True)
        while url:
            record = self._fetch(url)
            if record["status"] != 200:
                return
            yield from record["body"]
            url = ""
            for part in record["link"].split(","):
                if 'rel="next"' in part:
                    url = part[part.index("<") + 1 : part.index(">")]

    def graphql(self, query, **variables):
        record = self._fetch(GRAPHQL, json.dumps({"query": query, "variables": variables}, sort_keys=True))
        return record["body"]


def project_path(path):
    return urllib.parse.quote(path, safe="")
