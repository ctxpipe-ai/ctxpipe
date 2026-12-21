"""Pull the raw data of the Flink twin (CTX-1911, ADR-075 revision 2026-12-02).

Each source goes to `<root>/raw/<source>/` in its own vendor shape, current
state, with no freeze. Only the freeze step (`flink_freeze.py`) and the task
miner read `raw/`. Each step resumes: a page or a message that is on disk is
not fetched again. The GitHub steps take any owner, and the Confluence steps any
space: `org.py` pulls the org of a user with them.

  python flink_pull.py --root ~/.cache/ctxpipe-bench/flink STEP

STEP is jira, jira-old, jira-remotelinks, confluence, confluence-versions,
mail, github, github-extra or repos.

The anonymous APIs of the ASF get at most one call each second, with a
descriptive User-Agent. GitHub uses the token of `gh auth token`.
"""

import argparse
import email
import email.policy
import json
import mailbox
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

USER_AGENT = "ctxpipe-orgbench-mirror/0.1 (benchmark research; public data)"
SINCE = "2025-03-15"
JIRA = "https://issues.apache.org/jira"
OWNER = "apache"
CONFLUENCE = "https://cwiki.apache.org/confluence"
PONY = "https://lists.apache.org"
REPOS = [
    "flink",
    "flink-kubernetes-operator",
    "flink-cdc",
    "flink-agents",
    "flink-docker",
    "flink-shaded",
    "flink-ci-docker",
    "flink-web",
    "flink-connector-kafka",
    "flink-connector-jdbc",
    "flink-connector-aws",
    "flink-connector-shared-utils",
]


def get_json(url, headers=None, data=None, pace=1.0, tries=6, authorization=None):
    """GET (or POST `data`) a JSON URL, with a pause before each call and a retry on 429 and 5xx. A redirect does not carry `authorization`."""
    for attempt in range(tries):
        time.sleep(pace)
        request = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT, "Accept": "application/json", **(headers or {})})
        if authorization:
            request.add_unredirected_header("Authorization", authorization)
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code in (429, 500, 502, 503, 504) and attempt + 1 < tries:
                wait = int(error.headers.get("Retry-After") or 0) or 10 * (attempt + 1)
                print(f"HTTP {error.code} on {url[:120]}; wait {wait} s", file=sys.stderr)
                time.sleep(wait)
                continue
            raise
        except (urllib.error.URLError, TimeoutError) as error:
            if attempt + 1 < tries:
                print(f"{error} on {url[:120]}; retry", file=sys.stderr)
                time.sleep(10 * (attempt + 1))
                continue
            raise
    raise RuntimeError("unreachable")


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False))
    tmp.replace(path)


def pull_jira(raw):
    """Each FLINK issue updated since SINCE, with all fields, comments and the changelog; then the project and the fields."""
    out = raw / "jira"
    write(out / "fields.json", get_json(f"{JIRA}/rest/api/2/field"))
    write(out / "project-FLINK.json", get_json(f"{JIRA}/rest/api/2/project/FLINK"))
    jql = f'project = FLINK AND updated >= "{SINCE}" ORDER BY key ASC'
    start, total = 0, None
    while total is None or start < total:
        page_file = out / "pages" / f"{start:06d}.json"
        if page_file.exists():
            page = json.loads(page_file.read_text())
        else:
            query = urllib.parse.urlencode({"jql": jql, "startAt": start, "maxResults": 100, "fields": "*all", "expand": "changelog"})
            page = get_json(f"{JIRA}/rest/api/2/search?{query}")
            for issue in page["issues"]:
                write(out / "issues" / f"{issue['key']}.json", issue)
            write(page_file, {"startAt": page["startAt"], "total": page["total"], "keys": [i["key"] for i in page["issues"]]})
        total = page["total"]
        start += 100
        print(f"jira {min(start, total)}/{total}", file=sys.stderr)


# The fields of the store (flink_freeze.py, JIRA_FIELDS).
OLD_FIELDS = "summary,description,environment,issuetype,status,resolution,priority,project,components,fixVersions,versions,labels,reporter,assignee,creator,created,updated,resolutiondate,parent,subtasks,issuelinks,comment,attachment,customfield_12311120,customfield_12311121"


def pull_jira_old(raw):
    """Each FLINK issue with no update since SINCE, in pages of 500, with no changelog.

    Such an issue had no change after T, so its fields now are its fields at T,
    and its changelog has nothing to undo.
    """
    out = raw / "jira"
    jql = f'project = FLINK AND updated < "{SINCE}" ORDER BY key ASC'
    start, total = 0, None
    while total is None or start < total:
        page_file = out / "pages-old" / f"{start:06d}.json"
        if page_file.exists():
            page = json.loads(page_file.read_text())
        else:
            query = urllib.parse.urlencode({"jql": jql, "startAt": start, "maxResults": 500, "fields": OLD_FIELDS})
            page = get_json(f"{JIRA}/rest/api/2/search?{query}")
            for issue in page["issues"]:
                write(out / "issues" / f"{issue['key']}.json", issue)
            write(page_file, {"startAt": page["startAt"], "total": page["total"], "keys": [i["key"] for i in page["issues"]]})
        total = page["total"]
        start += len(page["keys"]) if "keys" in page else len(page["issues"])
        print(f"jira old {min(start, total)}/{total}", file=sys.stderr)


def pull_jira_remote_links(raw, created_since):
    """The remote links of each issue created since `created_since` (one call each)."""
    out = raw / "jira"
    for path in sorted((out / "issues").glob("*.json")):
        target = out / "remotelinks" / path.name
        if target.exists():
            continue
        issue = json.loads(path.read_text())
        if issue["fields"]["created"][:10] < created_since:
            continue
        write(target, get_json(f"{JIRA}/rest/api/2/issue/{issue['key']}/remotelink"))


def pull_confluence(raw, base=CONFLUENCE, space="FLINK", get=get_json):
    """Each page of a space, current version, with its storage body, ancestors, history and labels."""
    out = raw / "confluence"
    write(out / f"space-{space}.json", get(f"{base}/rest/api/space/{space}?expand=homepage,description.plain"))
    start, pages = 0, Pages(f"confluence {space}")
    expand = "body.storage,version,ancestors,space,history,metadata.labels"
    while True:
        query = urllib.parse.urlencode({"spaceKey": space, "type": "page", "limit": 50, "start": start, "expand": expand})
        page = get(f"{base}/rest/api/content?{query}")
        for item in page["results"]:
            write(out / "pages" / f"{item['id']}.json", item)
        start += page["size"]
        print(f"confluence {space} {start}", file=sys.stderr)
        # A server can give fewer pages than the limit before the end.
        if "next" not in page["_links"]:
            break
        pages.next(start)


def pull_confluence_versions(raw, snapshot_t, base=CONFLUENCE, get=get_json):
    """For each page edited after T and created before it, the newest version at or before T."""
    out = raw / "confluence"
    for path in sorted((out / "pages").glob("*.json")):
        page = json.loads(path.read_text())
        if page["version"]["when"] <= snapshot_t or page["history"]["createdDate"] > snapshot_t:
            continue
        target = out / "versions" / path.name
        if target.exists():
            continue
        number = page["version"]["number"] - 1
        found = None
        while number >= 1:
            query = urllib.parse.urlencode({"status": "historical", "version": number, "expand": "body.storage,version,ancestors,space,history,metadata.labels"})
            old = get(f"{base}/rest/api/content/{page['id']}?{query}")
            if old["version"]["when"] <= snapshot_t:
                found = old
                break
            number -= 1
        write(target, found or {"id": page["id"], "missing": True})


def is_automatic(item):
    """True for an automatic notice of the list: a Jira, GitBox or GitHub mail."""
    subject = (item.get("subject") or "").strip().lower()
    sender = (item.get("from") or "").strip()
    return subject.startswith(("[jira]", "[github]")) or "(Jira)" in sender or sender.startswith("GitBox")


def mbox_parts(path):
    """Message-ID -> (body text, References, Date) of each message of an mbox file."""
    parts = {}
    for message in mailbox.mbox(str(path), factory=lambda f: email.message_from_binary_file(f, policy=email.policy.default)):
        message_id = (message.get("Message-ID") or "").strip()
        try:
            body = message.get_body(preferencelist=("plain", "html"))
            text = body.get_content() if body is not None else ""
        except (KeyError, LookupError, ValueError):
            text = ""
        parts[message_id] = (text, str(message.get("References") or ""), str(message.get("Date") or ""))
    return parts


def pull_mail(raw, until="2026-12"):
    """Each human message of dev@flink.apache.org since SINCE, in the shape of Pony Mail email.lua.

    One stats.lua call (the ids, the senders as the archive shows them, the
    threads) and one mbox.lua call (the full bodies and References) for each
    month: two calls a month, not one for each message.
    """
    out = raw / "mail" / "dev@flink.apache.org"
    year, month = int(SINCE[:4]), int(SINCE[5:7])
    while f"{year:04d}-{month:02d}" <= until:
        stamp = f"{year:04d}-{month:02d}"
        stats_file = out / "stats" / f"{stamp}.json"
        mbox_file = out / "mbox" / f"{stamp}.mbox"
        if not stats_file.exists() or stamp >= until:
            write(stats_file, get_json(f"{PONY}/api/stats.lua?list=dev&domain=flink.apache.org&d={stamp}"))
        if not mbox_file.exists() or stamp >= until:
            time.sleep(1)
            request = urllib.request.Request(f"{PONY}/api/mbox.lua?list=dev@flink.apache.org&date={stamp}", headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(request, timeout=300) as response:
                data = response.read()
            mbox_file.parent.mkdir(parents=True, exist_ok=True)
            mbox_file.write_bytes(data)
        stats = json.loads(stats_file.read_text())
        parts = mbox_parts(mbox_file)
        kept = [e for e in stats.get("emails", []) if not is_automatic(e)]
        missing = 0
        for item in kept:
            body, references, date = parts.get(item["message-id"].strip(), (None, "", ""))
            if body is None:
                missing += 1
                continue
            message = {key: item.get(key) for key in ("id", "mid", "message-id", "in-reply-to", "subject", "from", "epoch", "list", "list_raw", "private", "attachments", "gravatar")}
            message.update(body=body, references=references, date=date)
            write(out / "messages" / f"{item['id']}.json", message)
        print(f"mail {stamp}: {len(kept)} of {len(stats.get('emails', []))} kept, {missing} with no mbox body", file=sys.stderr)
        month += 1
        if month == 13:
            year, month = year + 1, 1


PR_QUERY = """
query($owner: String!, $name: String!, $after: String) {
  rateLimit { cost remaining resetAt }
  repository(owner: $owner, name: $name) {
    pullRequests(first: 20, after: $after, orderBy: {field: CREATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id databaseId number title body state merged mergedAt isDraft createdAt updatedAt closedAt lastEditedAt url
        author { login __typename }
        labels(first: 30) { nodes { name } }
        assignees(first: 10) { nodes { login } }
        baseRefName baseRefOid headRefName headRefOid
        reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { login } ... on Team { slug } } } }
        comments(first: 100) { totalCount nodes { databaseId author { login __typename } body createdAt updatedAt lastEditedAt url } }
        reviews(first: 60) { totalCount nodes { databaseId author { login __typename } state body submittedAt lastEditedAt url
          comments(first: 60) { nodes { databaseId author { login __typename } body path line originalLine createdAt lastEditedAt url replyTo { databaseId } } } } }
        files(first: 100) { totalCount nodes { path additions deletions changeType } }
        closingIssuesReferences(first: 10) { nodes { url } }
      }
    }
  }
}
"""

ISSUE_QUERY = """
query($owner: String!, $name: String!, $after: String) {
  rateLimit { cost remaining resetAt }
  repository(owner: $owner, name: $name) {
    issues(first: 50, after: $after, orderBy: {field: CREATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id databaseId number title body state stateReason createdAt updatedAt closedAt lastEditedAt url
        author { login __typename }
        labels(first: 30) { nodes { name } }
        assignees(first: 10) { nodes { login } }
        comments(first: 100) { totalCount nodes { databaseId author { login __typename } body createdAt updatedAt lastEditedAt url } }
        closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { url } }
      }
    }
  }
}
"""


def graphql(token, query, variables):
    body = json.dumps({"query": query, "variables": variables}).encode()
    result = get_json("https://api.github.com/graphql", headers={"Authorization": f"bearer {token}", "Content-Type": "application/json"}, data=body, pace=0.3)
    if result.get("errors"):
        raise RuntimeError(json.dumps(result["errors"])[:500])
    limit = result["data"].get("rateLimit")
    if limit and limit["remaining"] < 200:
        print(f"GitHub rate limit low ({limit}); wait for the reset", file=sys.stderr)
        time.sleep(600)
    return result["data"]


def gh_token():
    return subprocess.run(["gh", "auth", "token"], capture_output=True, text=True, check=True).stdout.strip()


class Pages:
    """The stop of a paging loop over an outside API: an error on a cursor that the list sent before, and on more pages than any list has."""

    def __init__(self, name):
        self.name, self.seen = name, set()

    def next(self, cursor):
        """Check the cursor of the next page. Each page counts, also one from disk."""
        if cursor is None or cursor in self.seen or len(self.seen) >= 5000:
            raise RuntimeError(f"{self.name}: the list does not end (cursor {cursor} after {len(self.seen) + 1} pages)")
        self.seen.add(cursor)
        return cursor


def pull_github(raw, owner=OWNER, repos=REPOS, since=SINCE):
    """The pull requests (and the GitHub issues, where a repository has them) created since `since`, as GraphQL pages."""
    token = gh_token()
    for name in repos:
        for kind, query in (("pulls", PR_QUERY), ("issues", ISSUE_QUERY)):
            out = raw / "github" / owner / name / kind
            done = out / "done.json"
            # A pull with an earlier `since` continues after the pages on disk.
            if done.exists() and json.loads(done.read_text()).get("since", since) <= since:
                continue
            after, index, pages = None, 0, Pages(f"github {name} {kind}")
            while True:
                page_file = out / f"{index:05d}.json"
                if page_file.exists():
                    page = json.loads(page_file.read_text())
                else:
                    page = graphql(token, query, {"owner": owner, "name": name, "after": after})["repository"][("pullRequests" if kind == "pulls" else "issues")]
                    write(page_file, page)
                nodes = page["nodes"]
                print(f"github {name} {kind} page {index}: {len(nodes)} (oldest {nodes[-1]['createdAt'] if nodes else '-'})", file=sys.stderr)
                if not page["pageInfo"]["hasNextPage"] or not nodes or nodes[-1]["createdAt"][:10] < since:
                    break
                after, index = pages.next(page["pageInfo"]["endCursor"]), index + 1
            write(done, {"pages": index + 1, "since": since})


PULL_EVENTS = "LABELED_EVENT, UNLABELED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT, REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, CLOSED_EVENT, REOPENED_EVENT, PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT"
ISSUE_EVENTS = "LABELED_EVENT, UNLABELED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT, CLOSED_EVENT, REOPENED_EVENT"
ISSUE_EVENT_FIELDS = """
  __typename
  ... on LabeledEvent { createdAt label { name } }
  ... on UnlabeledEvent { createdAt label { name } }
  ... on AssignedEvent { createdAt assignee { ... on User { login } ... on Bot { login } } }
  ... on UnassignedEvent { createdAt assignee { ... on User { login } ... on Bot { login } } }
  ... on ClosedEvent { createdAt }
  ... on ReopenedEvent { createdAt }
"""
EVENT_FIELDS = ISSUE_EVENT_FIELDS + """
  ... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { login } } }
  ... on ReviewRequestRemovedEvent { createdAt requestedReviewer { ... on User { login } } }
  ... on ReadyForReviewEvent { createdAt }
  ... on ConvertToDraftEvent { createdAt }
  ... on HeadRefForcePushedEvent { createdAt }
  ... on PullRequestCommit { commit { committedDate pushedDate } }
"""


def github_nodes(raw, owner=OWNER, since=SINCE):
    """Each pull request and issue of the GraphQL pages that was created since
    `since`. The last page of a list also holds older items: they are left out."""
    for folder in sorted((raw / "github" / owner).glob("*")):
        for kind in ("pulls", "issues"):
            for page in sorted((folder / kind).glob("[0-9]*.json")):
                for node in json.loads(page.read_text())["nodes"]:
                    if node["createdAt"][:10] >= since:
                        yield folder.name, kind, node


def truncated(node):
    """True when GraphQL cut a list of the node: comments, reviews, review comments or files."""
    if node["comments"]["totalCount"] > len(node["comments"]["nodes"]):
        return True
    if "reviews" not in node:
        return False
    return (
        node["reviews"]["totalCount"] > len(node["reviews"]["nodes"])
        or node["files"]["totalCount"] > len(node["files"]["nodes"])
        or any(len(review["comments"]["nodes"]) >= 60 for review in node["reviews"]["nodes"])
    )


def rest_list(token, path):
    """Each page of a GitHub REST list."""
    items, page, pages = [], 1, Pages(path)
    while True:
        batch = get_json(f"https://api.github.com{path}{'&' if '?' in path else '?'}per_page=100&page={page}", headers={"Authorization": f"bearer {token}", "Accept": "application/vnd.github+json"}, pace=0.3)
        items.extend(batch)
        if len(batch) < 100:
            return items
        # A page that comes again has the same last item.
        # Each comment and review has an id; a file of a pull request has a name.
        pages.next(batch[-1].get("id") or batch[-1]["filename"])
        page += 1


def pull_github_extra(raw, snapshot_t, owner=OWNER, since=SINCE):
    """For each item made before T: the full REST lists when GraphQL cut one, and the timeline events after T when it changed after T."""
    token = gh_token()
    changed = []
    for repo, kind, node in github_nodes(raw, owner, since):
        if node["createdAt"] > snapshot_t:
            continue
        base = raw / "github" / owner / repo
        if truncated(node) and not (base / "extra" / f"{node['number']}.json").exists():
            extra = {"comments": rest_list(token, f"/repos/{owner}/{repo}/issues/{node['number']}/comments")}
            if kind == "pulls":
                extra["reviews"] = rest_list(token, f"/repos/{owner}/{repo}/pulls/{node['number']}/reviews")
                extra["review_comments"] = rest_list(token, f"/repos/{owner}/{repo}/pulls/{node['number']}/comments")
                extra["files"] = rest_list(token, f"/repos/{owner}/{repo}/pulls/{node['number']}/files")
            write(base / "extra" / f"{node['number']}.json", extra)
            print(f"github extra {repo}#{node['number']}", file=sys.stderr)
        if node["updatedAt"] > snapshot_t and not (base / "timeline" / f"{node['number']}.json").exists():
            changed.append((repo, kind, node))
    for start in range(0, len(changed), 25):
        batch = changed[start : start + 25]
        query = "query($ids: [ID!]!) { rateLimit { cost remaining } nodes(ids: $ids) { ... on PullRequest { number after: timelineItems(since: \"%s\", first: 100, itemTypes: [%s]) { pageInfo { hasNextPage endCursor } nodes { %s } } closes: timelineItems(last: 10, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { createdAt } } } } ... on Issue { number after: timelineItems(since: \"%s\", first: 100, itemTypes: [%s]) { pageInfo { hasNextPage endCursor } nodes { %s } } closes: timelineItems(last: 10, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { createdAt stateReason } } } } } }" % (snapshot_t, PULL_EVENTS, EVENT_FIELDS, snapshot_t, ISSUE_EVENTS, ISSUE_EVENT_FIELDS)
        data = graphql(token, query, {"ids": [node["id"] for _, _, node in batch]})
        for (repo, kind, node), timeline in zip(batch, data["nodes"]):
            # More than 100 events after T: the next pages of the same list.
            pages = Pages(f"the timeline of {node['url']}")
            while timeline["after"]["pageInfo"]["hasNextPage"]:
                more = "query($id: ID!, $after: String) { node(id: $id) { ... on %s { after: timelineItems(since: \"%s\", first: 100, after: $after, itemTypes: [%s]) { pageInfo { hasNextPage endCursor } nodes { %s } } } } }" % ("PullRequest" if kind == "pulls" else "Issue", snapshot_t, PULL_EVENTS if kind == "pulls" else ISSUE_EVENTS, EVENT_FIELDS if kind == "pulls" else ISSUE_EVENT_FIELDS)
                after = graphql(token, more, {"id": node["id"], "after": pages.next(timeline["after"]["pageInfo"]["endCursor"])})["node"]["after"]
                timeline["after"]["nodes"].extend(after["nodes"])
                timeline["after"]["pageInfo"] = after["pageInfo"]
            write(raw / "github" / owner / repo / "timeline" / f"{node['number']}.json", timeline)
        print(f"github timeline {start + len(batch)}/{len(changed)}", file=sys.stderr)


def pull_repos(root, snapshot_t):
    """A blobless clone of each repository, and the last commit of its default branch at or before T."""
    pins = []
    for name in REPOS:
        target = root / "repos" / "apache" / name
        if not target.exists():
            subprocess.run(["git", "clone", "--filter=blob:none", "--no-checkout", "-q", f"https://github.com/apache/{name}.git", str(target)], check=True)
        branch = subprocess.run(["git", "-C", str(target), "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], capture_output=True, text=True, check=True).stdout.strip()
        commit = subprocess.run(["git", "-C", str(target), "rev-list", "-1", f"--before={snapshot_t}", branch], capture_output=True, text=True, check=True).stdout.strip()
        subprocess.run(["git", "-C", str(target), "checkout", "-q", "--detach", commit], check=True)
        pins.append({"fullName": f"apache/{name}", "url": f"https://github.com/apache/{name}", "commit": commit, "defaultBranch": branch.split("/", 1)[1]})
        print(f"repo {name} {commit}", file=sys.stderr)
    write(root / "raw" / "repos.json", pins)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path.home() / ".cache/ctxpipe-bench/flink")
    parser.add_argument("--snapshot-t", default="2026-09-15T00:00:00Z")
    parser.add_argument("step", choices=["jira", "jira-old", "jira-remotelinks", "confluence", "confluence-versions", "mail", "github", "github-extra", "repos"])
    args = parser.parse_args()
    raw = args.root / "raw"
    if args.step == "jira":
        pull_jira(raw)
    elif args.step == "jira-old":
        pull_jira_old(raw)
    elif args.step == "jira-remotelinks":
        pull_jira_remote_links(raw, "2026-03-15")
    elif args.step == "confluence":
        pull_confluence(raw)
    elif args.step == "confluence-versions":
        pull_confluence_versions(raw, args.snapshot_t.replace("Z", ".000Z"))
    elif args.step == "mail":
        pull_mail(raw)
    elif args.step == "github":
        pull_github(raw)
    elif args.step == "github-extra":
        pull_github_extra(raw, args.snapshot_t)
    elif args.step == "repos":
        pull_repos(args.root, args.snapshot_t)


if __name__ == "__main__":
    main()
