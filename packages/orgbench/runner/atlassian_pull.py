"""Pull the Jira and Confluence of an Atlassian Cloud site for the org of a user (CTX-2118).

It writes the raw files that flink_freeze.py reads, below `raw/jira/` and
`raw/confluence/`. The REST API v2 of Jira Cloud gives the texts as wiki
markup, as the store wants them, and Confluence Cloud still serves the
content API of Confluence Server (flink_pull.py pulls it).

The site of a public project needs no login. Another site needs
ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN. The token goes to the site only: a
redirect to another host does not get it.
"""

import base64
import json
import re
import sys
import urllib.error
import urllib.parse

from flink_freeze import REMOTE_LINKS
from flink_pull import get_json, pull_confluence, pull_confluence_versions, write

FIELDS = (
    "summary,description,environment,issuetype,status,resolution,priority,project,components,fixVersions,versions,labels,"
    "reporter,assignee,creator,created,updated,resolutiondate,parent,subtasks,issuelinks,comment,attachment"
)


def people(value):
    """`value` with each Cloud user as a user of the store: the account id is the name, and the email, the avatar and the links are gone."""
    if isinstance(value, list):
        return [people(item) for item in value]
    if not isinstance(value, dict):
        return value
    if "accountId" in value:
        name = value["accountId"]
        return {"name": name, "key": name, "username": name, "displayName": value.get("displayName") or name, "accountType": value.get("accountType")}
    return {key: people(item) for key, item in value.items()}


class Site:
    """The REST APIs of one Cloud site."""

    def __init__(self, url, env):
        if not re.fullmatch(r"https://[a-z0-9-]+\.atlassian\.net", url):
            raise SystemExit(f"{url} is not an Atlassian Cloud site: give https://NAME.atlassian.net")
        self.url = url
        email, token = env.get("ATLASSIAN_EMAIL"), env.get("ATLASSIAN_API_TOKEN")
        self.login = f"Basic {base64.b64encode(f'{email}:{token}'.encode()).decode()}" if email and token else None

    def get(self, path, body=None):
        headers = {"Content-Type": "application/json"} if body else None
        try:
            return people(get_json(f"{self.url}{path}", headers, json.dumps(body).encode() if body else None, pace=0.3, authorization=self.login))
        except urllib.error.HTTPError as error:
            if error.code not in (400, 401, 403, 404):
                raise
            login = "the login of ATLASSIAN_EMAIL" if self.login else "a reader with no login (set ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN)"
            raise SystemExit(f"{self.url}{path.split('?')[0]} answered HTTP {error.code} for {login}: check the project and space keys, and what the login can read") from None

    def listed(self, path, key):
        """Each item of a list of one issue, in pages of 100."""
        items = []
        while True:
            page = self.get(f"{path}?startAt={len(items)}&maxResults=100")
            items += page[key]
            if not page[key] or len(items) >= page["total"]:
                return items

    # The counts of `assess`

    def issues(self, jql):
        return self.get("/rest/api/2/search/approximate-count", {"jql": jql})["count"]

    def pages(self, cql):
        return self.get(f"/wiki/rest/api/search?{urllib.parse.urlencode({'cql': cql, 'limit': 1})}")["totalSize"]

    # The pulls

    def jira(self, raw, project, since):
        """Each issue of `project` updated since `since`, with all its comments, its full changelog and its remote links."""
        out, done = raw / "jira", raw / "jira" / f"done-{project}.json"
        if done.is_file() and json.loads(done.read_text())["since"] <= since:
            return
        fields = self.get("/rest/api/2/field")
        write(out / "fields.json", fields)
        write(out / f"project-{project}.json", self.get(f"/rest/api/2/project/{project}"))
        epics = [f["id"] for f in fields if f["name"] in ("Epic Link", "Epic Name")]
        query = {"jql": f'project = "{project}" AND updated >= "{since}" ORDER BY created ASC', "maxResults": 100, "fields": ",".join([FIELDS, *epics]), "expand": "changelog"}
        count, token = 0, None
        while True:
            page = self.get(f"/rest/api/2/search/jql?{urllib.parse.urlencode(query | ({'nextPageToken': token} if token else {}))}")
            for issue in page["issues"]:
                path, comments, log = f"/rest/api/2/issue/{issue['key']}", issue["fields"]["comment"], issue["changelog"]
                # The search cuts long lists.
                if len(comments["comments"]) < comments["total"]:
                    comments["comments"] = self.listed(f"{path}/comment", "comments")
                if len(log["histories"]) < log["total"]:
                    log["histories"] = self.listed(f"{path}/changelog", "values")
                if any(item["field"] in REMOTE_LINKS for history in log["histories"] for item in history["items"]):
                    write(out / "remotelinks" / f"{issue['key']}.json", self.get(f"{path}/remotelink"))
                write(out / "issues" / f"{issue['key']}.json", issue)
            count += len(page["issues"])
            print(f"jira {project} {count}", file=sys.stderr)
            following = page.get("nextPageToken")
            if not following:
                break
            if following == token:
                raise SystemExit(f"jira {project}: the list does not end")
            token = following
        write(done, {"since": since})

    def confluence(self, raw, space, t):
        """Each page of `space`, and the version at T of each page that changed after T."""
        done = raw / "confluence" / f"done-{space}.json"
        if not done.is_file():
            pull_confluence(raw, "/wiki", space, self.get)
            write(done, {})
        pull_confluence_versions(raw, t.replace("Z", ".000Z"), "/wiki", self.get)
