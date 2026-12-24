"""A cached, rate-limited reader of the public gitlab.com API (CTX-1912).

The GitLab twin of OrgBench (ADR-075) keeps what the vendor API returns. This
module makes each read once: it writes the body and the paging headers of each
response to one file under CACHE (named by the hash of the URL), so a second run
makes no request. The client is anonymous only (CTO decision, 5 Dec 2026: the
data is public): it sends no token, and it stops when GITLAB_TOKEN is set, so
each saved answer holds only what the public sees. The anonymous limit of
gitlab.com is 60 requests an hour for each IP (`unauthenticated_traffic_per_ip`,
the window ends on the hour) and 500 a minute (`throttle_unauthenticated_api`).
A 429 says how long to wait.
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


class TryLater(Exception):
    """Stop this run; a later run continues from the cache. The request budget
    of the run is used, or a 429 asks to wait more than five minutes or comes
    eight times."""


class Client:
    def __init__(self, cache, budget=None):
        if os.environ.get("GITLAB_TOKEN"):
            raise SystemExit("gitlab_api: GITLAB_TOKEN is set, but the GitLab pull is anonymous only; unset it")
        self.cache = Path(cache)
        self.cache.mkdir(parents=True, exist_ok=True)
        self.last = 0.0
        self.requests = 0
        # Stop the run after this many requests: keep below the hourly limit
        # of this IP and leave a part of it to other callers.
        self.budget = budget
        self.lock = threading.Lock()
        self.headers = {"User-Agent": USER_AGENT, "Content-Type": "application/json"}

    def _fetch(self, url, data=None, fresh=False):
        """`fresh`: ask the API even when the cache has the read (the answer replaces it)."""
        key = hashlib.sha256((url + (data or "")).encode()).hexdigest()
        path = self.cache / key[:2] / f"{key}.json"
        if path.exists() and not fresh:
            record = json.loads(path.read_text())
            # Only a read of this anonymous-only client counts: an older record
            # has no proof that it was read with no token, so it is read again.
            if record.get("anonymous"):
                return record
        limited = False
        for attempt in range(8):
            with self.lock:
                if self.budget is not None and self.requests >= self.budget:
                    raise TryLater(f"budget used: {self.requests} requests")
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
                limit = error.headers.get("RateLimit-Name") or ""
                print(f"http {error.code} {limit} attempt {attempt}: {url} {(data or '')[-200:]}", file=sys.stderr, flush=True)
                retry_after = error.headers.get("Retry-After") or ""
                wait = int(retry_after) if retry_after.isdigit() else 0
                if error.code == 429 and wait > 300:
                    self.budget = 0  # the other lists of this run stop too
                    raise TryLater(f"429 {limit}: retry after {wait} s")
                limited = error.code == 429
                if error.code in (429, 500, 502, 503, 504):
                    time.sleep(wait or 15 * (attempt + 1))
                    continue
                body, status, headers = error.read(), error.code, error.headers
            except (urllib.error.URLError, TimeoutError, ConnectionError) as error:
                limited = False
                print(f"{error!r} attempt {attempt}: {url} {(data or '')[-200:]}", file=sys.stderr, flush=True)
                time.sleep(5 * (attempt + 1))
                continue
            record = {
                "anonymous": True,
                "url": url,
                "status": status,
                "fetched_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "total": headers.get("x-total") or "",
                "body": json.loads(body) if body else None,
            }
            body_json = record["body"]
            failed = isinstance(body_json, dict) and body_json.get("errors") and not body_json.get("data")
            # A GraphQL error comes with HTTP 200; do not keep it, so a later run asks again.
            if status in (200, 404, 403) and not failed:
                path.parent.mkdir(exist_ok=True)
                path.write_text(json.dumps(record))
            return record
        # Eight tries that end with a 429: try later. Eight that end with a 5xx
        # or a network error: a fault, and the loop stops.
        if limited:
            self.budget = 0
            raise TryLater(f"429 eight times: {url}")
        raise RuntimeError(f"gave up on {url}")

    def get(self, path, **params):
        """One page of a REST read; the record with status and body."""
        query = urllib.parse.urlencode(params, doseq=True)
        return self._fetch(f"{API}{path}" + (f"?{query}" if query else ""))

    def graphql(self, query, fresh=False, **variables):
        record = self._fetch(GRAPHQL, json.dumps({"query": query, "variables": variables}, sort_keys=True), fresh)
        return record["body"]

