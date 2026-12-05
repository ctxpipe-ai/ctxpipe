"""A cached, rate-limited reader of the public gitlab.com API (CTX-1912).

The GitLab twin of OrgBench (ADR-075) keeps what the vendor API returns. This
module makes each read once: it writes the body and the paging headers of each
response to one file under CACHE (named by the hash of the URL), so a second run
makes no request. A token in GITLAB_TOKEN (scope `read_api`) is optional: the
anonymous limit of gitlab.com is 500 requests a minute for each IP
(`throttle_unauthenticated_api`), and a 429 says how long to wait.
The cache key does not hold the token, so a run with a token reuses the
anonymous reads. A token can also read confidential items and internal notes:
the freeze (`mine_gitlab.py`) and the miner (`mine_gitlab_tasks.py`) leave them out.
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
# Keep below half of the anonymous limit of 500 a minute: other callers share the IP.
MIN_INTERVAL = 60 / 200


class BudgetExhausted(Exception):
    """The request budget of this run is used, or the API refused a request eight times."""


class Client:
    def __init__(self, cache, budget=None, anonymous=False):
        self.cache = Path(cache)
        self.cache.mkdir(parents=True, exist_ok=True)
        self.last = 0.0
        self.requests = 0
        # Without a token: stop the burst after this many requests, so the
        # pull leaves part of the hourly quota of this IP to other callers.
        self.budget = budget
        self.lock = threading.Lock()
        self.headers = {"User-Agent": USER_AGENT, "Content-Type": "application/json"}
        # `anonymous`: a check of what the public sees never sends the token.
        if os.environ.get("GITLAB_TOKEN") and not anonymous:
            self.headers["Authorization"] = f"Bearer {os.environ['GITLAB_TOKEN']}"

    def _fetch(self, url, data=None, fresh=False):
        """`fresh`: ask the API even when the cache has the read (the answer replaces it)."""
        key = hashlib.sha256((url + (data or "")).encode()).hexdigest()
        path = self.cache / key[:2] / f"{key}.json"
        if path.exists() and not fresh:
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
                limit = error.headers.get("RateLimit-Name") or ""
                print(f"http {error.code} {limit} attempt {attempt}: {url} {(data or '')[-200:]}", file=sys.stderr, flush=True)
                if error.code in (429, 500, 502, 503, 504):
                    # Wait as long as the API asks (a 429 of the per-minute limit), then ask again.
                    time.sleep(min(int(error.headers.get("Retry-After") or 0), 300) or 15 * (attempt + 1))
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
        # Eight answers of 429 or 5xx in a row: stop this run (exit 75); a later run resumes from the cache.
        raise BudgetExhausted(f"gave up on {url}")

    def get(self, path, **params):
        """One page of a REST read; the record with status and body."""
        query = urllib.parse.urlencode(params, doseq=True)
        return self._fetch(f"{API}{path}" + (f"?{query}" if query else ""))

    def graphql(self, query, fresh=False, **variables):
        record = self._fetch(GRAPHQL, json.dumps({"query": query, "variables": variables}, sort_keys=True), fresh)
        return record["body"]

