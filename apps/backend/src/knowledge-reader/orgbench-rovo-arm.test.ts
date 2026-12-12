import { execFile, execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"

import { describe, expect, it } from "vitest"
import { parse } from "yaml"

/*
 * The arm `tools-rovo` of OrgBench (CTX-2075): the Jira and Confluence of a
 * store on a real Atlassian Cloud site, read through Atlassian's hosted Rovo
 * MCP server. The loader (`evals/bench/rovo_load.py`), the runner
 * (`run.py`), the recorder (`record.py`) and the MCP proxy
 * (`mcp-proxy.yaml`), run with python3 on a small store. The site and the
 * MCP server are node:http stand-ins: the clients are python3 child
 * processes, which msw cannot see.
 */

const BENCH = new URL("../../evals/bench/", import.meta.url).pathname
const SITE = "bench-test.atlassian.net"

const python = (code: string, ...args: string[]) =>
  execFileSync(
    "python3",
    [
      "-c",
      `import json, sys; sys.path.insert(0, sys.argv[1]); ${code}`,
      BENCH,
      ...args,
    ],
    { encoding: "utf8" },
  )

const write = (file: string, value: unknown) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    typeof value === "string" ? value : JSON.stringify(value, null, 1),
  )
}

/** The Basic header of the test token, and its fingerprint in a write proof (`proof_of`). */
const AUTH = `Basic ${Buffer.from("ada@example.com:scoped-token").toString("base64")}`
const fingerprint = (auth: string) =>
  createHash("sha256").update(auth).digest("hex")

const LINK_TYPE = {
  name: "Reference",
  inward: "is related to",
  outward: "relates to",
}

/** A store with four issues and two pages, in the shapes of the Flink store. */
function smallStore() {
  const root = mkdtempSync(join(tmpdir(), "orgbench-rovo-store-"))
  const issue = (key: string, id: string, fields: object) => ({
    id,
    key,
    fields: {
      summary: `Summary of ${key}`,
      description: null,
      environment: null,
      issuetype: { name: "Improvement" },
      status: { name: "Open" },
      resolution: null,
      priority: { name: "Major" },
      components: [],
      fixVersions: [],
      versions: [],
      labels: [],
      reporter: { displayName: "Ada Example" },
      assignee: null,
      created: "2026-01-02T10:00:00.000+0000",
      updated: "2026-01-05T10:00:00.000+0000",
      resolutiondate: null,
      parent: null,
      subtasks: [],
      issuelinks: [],
      comment: { comments: [] },
      ...fields,
    },
    remotelinks: [],
  })
  write(join(root, "manifest.json"), {
    org: "flink",
    snapshotT: "2026-09-15T00:00:00Z",
    jira: { projects: ["FLINK"] },
    confluence: { spaces: ["FLINK"] },
    mail: { lists: [] },
  })
  write(join(root, "github", "apache", "flink", "1.json"), {})
  write(join(root, "mail", "dev@flink.apache.org", "threads.json"), [])
  write(join(root, "jira", "projects", "FLINK.json"), {
    key: "FLINK",
    name: "Flink",
    versions: [],
    components: [],
  })
  const issues = join(root, "jira", "issues", "FLINK")
  write(
    join(issues, "FLINK-1.json"),
    issue("FLINK-1", "101", {
      summary: "Design the new sink ",
      description:
        "See https://cwiki.apache.org/confluence/display/FLINK/FLIP-1%3A+Design, https://issues.apache.org/jira/browse/FLINK-2 and https://issues.apache.org/jira/browse/FLINK-999.",
      status: { name: "Resolved" },
      resolution: { name: "Fixed" },
      resolutiondate: "2026-01-04T10:00:00.000+0000",
      assignee: { displayName: "Bo Example" },
      labels: ["pull-request-available"],
      components: [{ name: "API / Core" }],
      fixVersions: [{ name: "2.1.0" }],
      issuelinks: [
        { id: "501", type: LINK_TYPE, outwardIssue: { key: "FLINK-3" } },
        // The other issue is not in the store: no link on the site.
        { id: "502", type: LINK_TYPE, outwardIssue: { key: "FLINK-999" } },
      ],
      comment: {
        comments: [
          {
            id: "1",
            author: { displayName: "Cy Example" },
            body: "Looks good.",
            created: "2026-01-03T10:00:00.000+0000",
          },
        ],
      },
    }),
  )
  write(
    join(issues, "FLINK-2.json"),
    issue("FLINK-2", "102", {
      issuetype: { name: "Sub-task" },
      parent: { key: "FLINK-1" },
    }),
  )
  write(
    join(issues, "FLINK-3.json"),
    issue("FLINK-3", "103", {
      issuetype: { name: "Sub-task" },
      // The parent is not in the store: the issue becomes a Task.
      parent: { key: "FLINK-998" },
      // 400 lines of 101 characters: more than the 30,000 of one part.
      description: `${"word ".repeat(20)}\n`.repeat(400),
      issuelinks: [
        { id: "501", type: LINK_TYPE, inwardIssue: { key: "FLINK-1" } },
      ],
    }),
  )
  write(
    join(issues, "FLINK-4.json"),
    issue("FLINK-4", "104", {
      // Not a sub-task, with a parent: it keeps its type, not the parent.
      parent: { key: "FLINK-997" },
    }),
  )
  const page = (
    id: string,
    title: string,
    ancestors: object[],
    body: string,
  ) => ({
    id,
    type: "page",
    status: "current",
    title,
    space: { key: "FLINK", name: "Apache Flink" },
    version: {
      by: { displayName: "Dee Example" },
      when: "2024-02-01T00:00:00.000Z",
      number: 3,
    },
    history: {
      createdDate: "2020-01-01T00:00:00.000Z",
      createdBy: { displayName: "Eve Example" },
    },
    ancestors,
    body: { storage: { value: body } },
    metadata: { labels: { results: [{ name: "accepted" }] } },
  })
  write(join(root, "confluence", "spaces", "FLINK.json"), {
    key: "FLINK",
    name: "Apache Flink",
    homepage: { id: "9001" },
    description: { plain: { value: "Flink" } },
  })
  write(
    join(root, "confluence", "pages", "9002.json"),
    page(
      "9002",
      "FLIP-1: Design",
      [{ id: "9001", title: "Apache Flink Home" }],
      '<p>Fixes <a href="https://issues.apache.org/jira/browse/FLINK-1">FLINK-1</a> and see <a href="https://cwiki.apache.org/confluence/display/FLINK/Apache+Flink+Home">home</a>.</p><ac:structured-macro ac:name="jira" ac:schema-version="1"><ac:parameter ac:name="server">ASF JIRA</ac:parameter><ac:parameter ac:name="serverId">5aa69414-a9e9-3523-82ec-879b028fb15b</ac:parameter><ac:parameter ac:name="key">FLINK-2</ac:parameter></ac:structured-macro>',
    ),
  )
  write(
    join(root, "confluence", "pages", "9001.json"),
    page(
      "9001",
      "Apache Flink Home",
      [],
      '<p>See <a href="https://cwiki.apache.org/confluence/pages/viewpage.action?pageId=9002">the design</a>.</p>',
    ),
  )
  return root
}

describe("the loader of the Cloud site", () => {
  it("writes each issue as a row of the admin CSV import, with the people in the text and the times of the store", () => {
    const store = smallStore()
    const result = JSON.parse(
      python(
        `import csv, zoneinfo, rovo_load
from pathlib import Path
store = rovo_load.Store(sys.argv[2])
zone = zoneinfo.ZoneInfo("Australia/Melbourne")
rows = {k: rovo_load.issue_row(store.issues[k], store, "${SITE}", {"9002": "65602"}, "acc-1", zone) for k in store.issues}
widths = {name: max(len(r[name]) for r in rows.values()) or 1 for name in rovo_load.REPEATED}
files = rovo_load.csv_files(store, size=2)
header = rovo_load.write_csv([rows[k] for k in files[0]], Path(sys.argv[2]) / "jira-1.csv", widths)
read = list(csv.reader(open(Path(sys.argv[2]) / "jira-1.csv", encoding="utf-8")))
print(json.dumps({"rows": rows, "files": files, "header": header, "read": read, "links": store.links()}))`,
        store,
      ),
    )
    const { rows, files, header, read, links } = result
    expect(rows["FLINK-1"]).toMatchObject({
      "Issue Key": "FLINK-1",
      "Issue Id": "101",
      "Parent Id": "",
      Summary: "Design the new sink",
      Status: "Resolved",
      Resolution: "Fixed",
      // The times of the store, in the time zone of the account.
      "Date Created": "2026-01-02 21:00:00",
      "Date Modified": "2026-01-05 21:00:00",
      "Date Resolved": "2026-01-04 21:00:00",
      Labels: ["pull-request-available"],
      Component: ["API / Core"],
      "Fix Version": ["2.1.0"],
      Comment: ["2026-01-03 21:00:00;acc-1;Author: Cy Example\n\nLooks good."],
    })
    // The people are text; a link to a record of the store is a link of
    // the site (a page with a Cloud id by its id), and another link stays.
    expect(rows["FLINK-1"].Description).toBe(
      `Reporter: Ada Example. Assignee: Bo Example.\n\nSee https://${SITE}/wiki/spaces/FLINK/pages/65602, https://${SITE}/browse/FLINK-2 and https://issues.apache.org/jira/browse/FLINK-999.`,
    )
    expect(rows["FLINK-2"]).toMatchObject({
      "Parent Id": "101",
      "Issue Type": "Sub-task",
      Resolution: "",
      "Date Resolved": "",
    })
    // A sub-task whose parent is not in the store is a Task, and its text
    // names the parent; a long description goes on in a comment.
    expect(rows["FLINK-3"]["Issue Type"]).toBe("Task")
    expect(rows["FLINK-3"]["Parent Id"]).toBe("")
    expect(rows["FLINK-3"].Description).toMatch(
      /^Sub-task of FLINK-998 \(not on this site\)\.\n\nReporter: Ada Example\.\n\nword /,
    )
    expect(rows["FLINK-3"].Description.length).toBeLessThanOrEqual(30_000)
    expect(rows["FLINK-3"].Comment).toEqual([
      expect.stringMatching(
        /^2026-01-02 21:00:00;acc-1;Description, part 2 of 2\.\n\nword /,
      ),
    ])
    // An issue of another type keeps its type; only its text names the
    // parent, as only a sub-task can have a parent on the site.
    expect(rows["FLINK-4"]).toMatchObject({
      "Issue Type": "Improvement",
      "Parent Id": "",
      Description:
        "Parent: FLINK-997 (not on this site).\n\nReporter: Ada Example.",
    })
    // A parent and its sub-tasks are in one file; the first file holds one
    // family of each case that a person checks first.
    expect(files).toEqual([["FLINK-1", "FLINK-2", "FLINK-3"], ["FLINK-4"]])
    expect(header.filter((name: string) => name === "Comment")).toHaveLength(1)
    expect(read[0]).toEqual(header)
    expect(read).toHaveLength(4)
    // Link 501 is in the store once; 502 names an issue outside it.
    expect(links).toEqual([["501", LINK_TYPE, "FLINK-1", "FLINK-3"]])
  })

  it("writes a sub-task with no parent as a Task, which the import accepts", () => {
    const store = smallStore()
    const row = JSON.parse(
      python(
        `import zoneinfo, rovo_load
store = rovo_load.Store(sys.argv[2])
issue = json.loads(json.dumps(store.issues["FLINK-2"]))
issue["fields"].pop("parent")
row = rovo_load.issue_row(issue, store, "${SITE}", {}, "acc-1", zoneinfo.ZoneInfo("Australia/Melbourne"))
print(json.dumps({k: row[k] for k in ("Issue Type", "Parent Id", "Description")}))`,
        store,
      ),
    )
    expect(row["Issue Type"]).toBe("Task")
    expect(row["Parent Id"]).toBe("")
    expect(row.Description).toMatch(/^Sub-task with no parent\./)
  })

  it("compares a summary of the site with the store as the Cloud import keeps it, with no control character", () => {
    // Two summaries of the Flink store start with a backspace, which the
    // Cloud import drops: jira-after must not count them as problems.
    const result = JSON.parse(
      python(
        `import rovo_load
print(json.dumps([rovo_load.visible("\\x08Parquet file system format support filter pushdown") == rovo_load.visible("Parquet file system format support filter pushdown "), rovo_load.visible("Parquet") == rovo_load.visible("Parquet sink")]))`,
      ),
    )
    expect(result).toEqual([true, false])
  })

  it("knows the hour that the CSV import moves at the end of daylight saving", () => {
    // Melbourne, 7 April 2024: 02:44 comes twice. The import reads the
    // first one (15:44 UTC, daylight saving) as the second one (16:44 UTC).
    const shifts = JSON.parse(
      python(
        `import rovo_load, zoneinfo
zone = zoneinfo.ZoneInfo("Australia/Melbourne")
print(json.dumps([rovo_load.import_shift(t, zone) for t in ("2024-04-06T15:44:54.000+0000", "2024-04-06T16:44:54.000+0000", "2024-05-06T15:44:54.000+0000", "2024-10-05T16:30:00.000+0000")]))`,
      ),
    )
    expect(shifts).toEqual([3600, 0, 0, 0])
  })

  it("puts each page under its parent, with its authors and times as text, and its links and Jira macros on the site", () => {
    const store = smallStore()
    const result = JSON.parse(
      python(
        `import rovo_load
store = rovo_load.Store(sys.argv[2])
home = rovo_load.page_body(store.pages["9001"], "${SITE}", store, {}, "srv-1")
design = rovo_load.page_body(store.pages["9002"], "${SITE}", store, {"9001": "65601"}, "srv-1")
plain = rovo_load.page_body(store.pages["9002"], "${SITE}", store, {"9001": "65601"}, None)
print(json.dumps({"order": store.page_order(), "parent": store.parent("9002"), "home": [home[0], sorted(home[1])], "design": design[0], "plain": plain[0]}))`,
        store,
      ),
    )
    expect(result.order).toEqual(["9001", "9002"])
    expect(result.parent).toBe("9001")
    // The home page links to a page that has no Cloud id yet: the load
    // gives it a second version when that page exists.
    expect(result.home[0]).toBe(
      '<p><em>Created by Eve Example on 2020-01-01. Last edited by Dee Example on 2024-02-01 (version 3).</em></p><p>See <a href="https://cwiki.apache.org/confluence/pages/viewpage.action?pageId=9002">the design</a>.</p>',
    )
    expect(result.home[1]).toEqual(["9002"])
    expect(result.design).toContain(
      `<a href="https://${SITE}/browse/FLINK-1">FLINK-1</a>`,
    )
    expect(result.design).toContain(
      `<a href="https://${SITE}/wiki/spaces/FLINK/pages/65601">home</a>`,
    )
    expect(result.design).toContain(
      '<ac:parameter ac:name="server">System Jira</ac:parameter><ac:parameter ac:name="serverId">srv-1</ac:parameter><ac:parameter ac:name="key">FLINK-2</ac:parameter>',
    )
    expect(result.plain).toContain(
      '<ac:structured-macro ac:name="jira" ac:schema-version="1"><ac:parameter ac:name="key">FLINK-2</ac:parameter></ac:structured-macro>',
    )
  })
})

describe("an answer of the arm tools-rovo", () => {
  it("names each record of the site in its Apache form, so the grader scores it as an answer of the arm tools", () => {
    const task = join(BENCH, "tasks", "flink-v1", "flink-t5-jira-flink-40708")
    const answer = [
      `The PTF design is in https://${SITE}/wiki/spaces/FLINK/pages/65601/FLIP-440+User-defined+SQL+operators and the follow-up in ari:cloud:confluence:c1d2:page/65602.`,
      `The event is https://${SITE}/browse/FLINK-40708; see also ari:cloud:jira:c1d2:issue/10042 and pageId=777.`,
      // An Apache page id with the number of a Cloud id stays as it is.
      "Background: https://cwiki.apache.org/confluence/pages/viewpage.action?pageId=65602.",
      "I used getConfluencePage and search to find them.",
    ].join("\n")
    const site = {
      site: SITE,
      pages: { "298781093": "65601", "406620840": "65602" },
      issues: { "10042": "FLINK-25421" },
      tools: ["getConfluencePage", "search"],
    }
    const result = JSON.parse(
      python(
        `import grade, rovo_load
text = rovo_load.vendor_citations(sys.argv[2], json.loads(sys.argv[3]))
gold = json.load(open(sys.argv[4]))
print(json.dumps({"text": text, "cited": sorted(grade.citation_items(text, gold["citationForms"]))}))`,
        answer,
        JSON.stringify(site),
        join(task, "tests", "gold.json"),
      ),
    )
    expect(result.text).not.toContain(SITE)
    expect(result.text).toContain(
      "https://cwiki.apache.org/confluence/pages/viewpage.action?pageId=298781093",
    )
    // A camelCase tool name is blinded; `search` is also a word.
    expect(result.text).toContain("I used [tool] and search")
    expect(result.cited).toEqual([
      "jira:FLINK-25421",
      "jira:FLINK-40708",
      // A page id that is no page of the site stays as the answer wrote it.
      "wiki:298781093",
      "wiki:406620840",
      "wiki:65602",
      "wiki:777",
    ])
  })
})

describe("the runner of the arm tools-rovo", () => {
  it("gives the agent the hosted server only through the MCP proxy, with no token, and a twin with no Jira and no Confluence", () => {
    const store = smallStore()
    const out = mkdtempSync(join(tmpdir(), "orgbench-rovo-run-"))
    const result = JSON.parse(
      python(
        `import os, run
from pathlib import Path
from types import SimpleNamespace
config = json.load(open(run.BENCH / "arms.json"))
twin = dict(config["twins"]["flink-v1"], store=sys.argv[2])
arm = config["arms"]["tools-rovo"]
args = SimpleNamespace(out=Path(sys.argv[3]), rovo={"auth": "Basic c2NvcGVkLXRva2Vu", "site": {"site": "${SITE}", "cloudId": "c1d2"}, "view": run.store_view(Path(sys.argv[2])), "redact": json.dumps(["acc-1", "Ada Lovelace", "ada@example.com"])}, rovo_url=None)
model = config["models"]["sonnet"]
task = run.BENCH / "tasks" / "flink-v1" / "flink-t5-jira-flink-40708"
job = run.job_config(args, config, twin, "tools-rovo", arm, model, task, "r1", Path("/corpus/view"))
os.environ.update(ANTHROPIC_BASE_URL="https://example.invalid", ANTHROPIC_AUTH_TOKEN="model-key")
env = run.harbor_env(args, config, twin, arm, model, "r1", None, Path("/corpus/view"))
view = Path(env["STORE_TWIN_STORE"])
print(json.dumps({
  "job": job,
  "env": {k: v for k, v in env.items() if k.startswith(("MCP_PROXY", "STORE_TWIN_STORE", "ATLASSIAN"))},
  "view": sorted(p.name for p in view.iterdir()),
  "preambles": [run.preamble(config, twin, config["arms"][name], name, run.task_repos(task)) for name in ("tools", "tools-rovo")],
}))`,
        store,
        out,
      ),
    )
    const { job, env, view, preambles } = result
    expect(
      job.environment.extra_docker_compose.map((f: string) =>
        f.split("/").at(-1),
      ),
    ).toEqual([
      "model-gateway.yaml",
      "egress-sidecar.yaml",
      "store-tools.yaml",
      "mcp-proxy.yaml",
      "rovo-tools.yaml",
    ])
    // The agent reaches the proxy, never an Atlassian host or the
    // Atlassian alias of the twin.
    expect(job.agents[0].extra_allowed_hosts).toEqual([
      "ctxpipe-model-gateway",
      "github-snapshot",
      "lists-snapshot",
      "ctxpipe-mcp-proxy",
    ])
    expect(job.agents[0].mcp_servers[1]).toEqual({
      name: "atlassian",
      transport: "streamable-http",
      url: "http://ctxpipe-mcp-proxy/mcp",
    })
    expect(JSON.stringify(job)).not.toMatch(
      /c2NvcGVkLXRva2Vu|Basic|Ada Lovelace|ada@example\.com/,
    )
    expect(env).toMatchObject({
      MCP_PROXY_UPSTREAM: "https://mcp.atlassian.com/v2/mcp",
      MCP_PROXY_KEY: "Basic c2NvcGVkLXRva2Vu",
      MCP_PROXY_AUTH_HEADER: "Authorization",
      MCP_PROXY_TOOLS: "*",
      MCP_PROXY_OUT: join(out, "mcp", "r1"),
      // The proxy keeps each tool call on the bench site, and refuses the
      // write tools of the server and the tool that names the account.
      MCP_PROXY_SITES: `c1d2,${SITE}`,
      // The people of the site and the email of the token.
      MCP_PROXY_REDACT: '["acc-1", "Ada Lovelace", "ada@example.com"]',
      MCP_PROXY_DENY: expect.stringMatching(
        /^createConfluenceContent,.*,executeWrite,executeDestructive,atlassianUserInfo$/,
      ),
    })
    expect(env.STORE_TWIN_STORE).toBe(
      join(dirname(store), "store-views", "github-mail"),
    )
    expect(view).toEqual(["github", "mail", "manifest.json"])
    // The same words as the arm tools.
    expect(preambles[1]).toBe(preambles[0])
    // The open-source Atlassian server of the twin does not start.
    const override = parse(readFileSync(join(BENCH, "rovo-tools.yaml"), "utf8"))
    expect(override.services["ctxpipe-atlassian-mcp"].profiles).toHaveLength(1)
  })

  it("stops the arm when its runs called search and the Teamwork Graph tools more than 200 times, by the counts of its proxies", () => {
    const outcomes = JSON.parse(
      python(
        `import pathlib, run
config = json.load(open(run.BENCH / "arms.json"))
rovo = config["arms"]["tools-rovo"]
out = pathlib.Path(sys.argv[2])
def proxy(run_id, names):
    (out / "mcp" / run_id).mkdir(parents=True)
    (out / "mcp" / run_id / "calls.json").write_text(json.dumps({"toolCalls": sum(names.values()), "toolNames": names}))
# Search, a Teamwork Graph tool, and one through executeRead (also from
# Bash, or in a run with no record); JQL and the runs of another arm do
# not count.
proxy("bench-m-tools-rovo-t1-t1-1", {"search": 100, "getGraphContext": 50, "searchJiraIssuesUsingJql": 500})
proxy("bench-m-tools-t1-t1-2", {"search": 999})
proxy("bench-m-tools-rovo-t2-t1-3", {"executeRead": 50, "getWorkActivity": 50})
outcomes = [run.credit_stop("tools-rovo", rovo, out), run.credit_stop("tools", config["arms"]["tools"], out)]
proxy("bench-m-tools-rovo-t3-t1-4", {"search": 1})
outcomes.append(run.credit_stop("tools-rovo", rovo, out))
print(json.dumps(outcomes))`,
        mkdtempSync(join(tmpdir(), "orgbench-rovo-credits-")),
      ),
    )
    expect(outcomes).toEqual([
      null,
      null,
      expect.stringMatching(
        /^stop: the runs of the arm tools-rovo called the tools that use Rovo credits \(search, getGraphContext, .*\) 201 times, more than 200/,
      ),
    ])
  })

  it("runs the arm only on the dev tasks of the Flink twin, from its own task folder", () => {
    const outcomes = JSON.parse(
      python(
        `import run
outcomes = []
for extra in (["--tier", "holdout"], ["--tier", "release"], ["--twin", "zulip-v2"], ["--tasks-dir", str(run.BENCH / "tasks" / "zulip-v2")]):
    sys.argv = ["run.py", "--twin", "flink-v1", "--arms", "tools-rovo", "--out", sys.argv[2], *extra]
    try:
        run.main()
    except SystemExit as stop:
        outcomes.append(str(stop))
print(json.dumps(outcomes))`,
        mkdtempSync(join(tmpdir(), "orgbench-rovo-tier-")),
      ),
    )
    expect(outcomes).toEqual([
      expect.stringMatching(
        /^the arm tools-rovo runs only dev tasks, not the tier holdout/,
      ),
      expect.stringMatching(
        /^the arm tools-rovo runs only dev tasks, not the tier release/,
      ),
      // Another twin, or another task folder: the site holds the Flink
      // store only.
      expect.stringMatching(
        /^the arm tools-rovo runs only the tasks of the twin whose store is on the Cloud site/,
      ),
      expect.stringMatching(
        /^the arm tools-rovo runs only the tasks of the twin whose store is on the Cloud site/,
      ),
    ])
  })

  it("runs the arm only with the token and the server whose writes the probe saw refused, and with a ready index", () => {
    const store = smallStore()
    const folder = mkdtempSync(join(tmpdir(), "orgbench-rovo-site-"))
    // The probe reached a stub at 127.0.0.1; the trial reaches it at
    // host.docker.internal.
    write(join(folder, "site.json"), {
      site: SITE,
      cloudId: "c1d2",
      tokenSites: ["c1d2"],
      pages: { "9002": "65602" },
      issues: { "10042": "FLINK-1" },
      writeRefused: {
        key: fingerprint(AUTH),
        url: "http://127.0.0.1:18975/v2/mcp",
      },
      searchReady: true,
      loadProblems: {},
      accountId: "acc-1",
      people: ["Ada Lovelace", "acc-1"],
    })
    const env = (token: string) => {
      const file = join(folder, `${token}.env`)
      write(
        file,
        `ATLASSIAN_SITE=${SITE}\nATLASSIAN_EMAIL=ada@example.com\nROVO_MCP_API_TOKEN=${token}\n`,
      )
      return file
    }
    const result = JSON.parse(
      python(
        `import run
from types import SimpleNamespace
from pathlib import Path
def outcome(env, url, key="auth"):
    try:
        return run.rovo_site(SimpleNamespace(rovo_site=sys.argv[2], rovo_env=env), {"store": sys.argv[3]}, url)[key]
    except SystemExit as stop:
        return str(stop)
stub = "http://host.docker.internal:18975/v2/mcp"
outcomes = [json.loads(outcome(sys.argv[4], stub, "redact")), outcome(sys.argv[4], stub), outcome(sys.argv[5], stub), outcome(sys.argv[4], "https://mcp.atlassian.com/v2/mcp")]
site = Path(sys.argv[2]) / "site.json"
for change in ({"searchReady": False}, {"searchReady": True, "otherContent": {"space OTHER": 4}}, {"allowOtherContent": True}, {"tokenSites": ["c1d2", "c9z9"]}, {"tokenSites": ["c9z9"]}, {"tokenSites": ["c1d2"], "loadProblems": {"issue links": 2}}, {"loadProblems": None}, {"loadProblems": {}, "people": ["Ada Lovelace"]}):
    site.write_text(json.dumps(dict(json.loads(site.read_text()), **change)))
    outcomes.append(outcome(sys.argv[4], stub))
print(json.dumps(outcomes))`,
        folder,
        store,
        env("scoped-token"),
        env("other-token"),
      ),
    )
    expect(result).toEqual([
      // The proxy gets the people of the site and the email of the token.
      ["Ada Lovelace", "acc-1", "ada@example.com"],
      AUTH,
      expect.stringMatching(/^no proof that the token/),
      expect.stringMatching(/^no proof that the token/),
      expect.stringMatching(/^the search of /),
      // The token reads the whole site: other content needs `check
      // --allow-other-content`.
      expect.stringMatching(/^the site of /),
      AUTH,
      // A token that also reaches another site of the account, and a token
      // that does not reach the bench site.
      expect.stringMatching(/^the token of /),
      expect.stringMatching(/^the token of /),
      // The check of the load found problems, or did not run.
      expect.stringMatching(/^the check of the load /),
      expect.stringMatching(/^the check of the load /),
      // The people of the site do not hold the import account.
      expect.stringMatching(/^the site of .* has no list of its people/),
    ])
  })
})

/** A trial of the arm tools-rovo in `out`: one MCP call (`tool`) with a tool error, and the answer of `facts`. */
function rovoTrial(
  out: string,
  proxy: object,
  tool = "mcp__atlassian__search",
  input: object = { query: "PTF" },
) {
  const trial = join(out, "jobs", "r1", "trial")
  const events = [
    { type: "system", subtype: "init", tools: [tool] },
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: tool,
            input,
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            is_error: true,
            content: [{ type: "text", text: '{"code": "internal"}' }],
          },
        ],
      },
    },
    { type: "result", subtype: "success", num_turns: 3, usage: {} },
  ]
  write(
    join(trial, "agent", "claude-code.txt"),
    events.map((e) => JSON.stringify(e)).join("\n"),
  )
  write(join(trial, "verifier", "reward.txt"), "0.1")
  write(join(trial, "verifier", "facts.json"), {
    needsPanel: true,
    answer: `See https://${SITE}/wiki/spaces/FLINK/pages/65601/FLIP-440`,
  })
  write(join(trial, "result.json"), {})
  write(join(out, "mcp", "r1", "calls.json"), proxy)
  write(join(out, "sources", "r1", "calls.json"), {
    statuses: { "200": 2 },
  })
}

/**
 * Records the trial of `out`. The judge panel calls models through `bun`
 * (`record.panel_judgment`): a stand-in `bun` on the PATH keeps the answer
 * that the judge gets and gives a panel.
 */
function recordRovoRun(out: string) {
  const bin = join(out, "bin")
  write(
    join(bin, "bun"),
    `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    --answer) cp "$2" "${out}/judged.md" ;;
    --out) printf '%s' '{"reward": 0.6, "claims": [1], "citation": 0.5, "spentUsd": 0}' > "$2" ;;
  esac
  shift
done
`,
  )
  chmodSync(join(bin, "bun"), 0o755)
  return JSON.parse(
    python(
      `import os, record
from pathlib import Path
os.environ.update(PATH=sys.argv[4] + os.pathsep + os.environ["PATH"], ANTHROPIC_AUTH_TOKEN="model-key")
run = record.record_run(out=Path(sys.argv[2]), run_id="r1", model="sonnet", arm="tools-rovo", task="flink-t5-jira-flink-40708", trial=1, attempt=1, repos=12, cap_usd=1, mcp=False, started=0, ended=1, telemetry_env="production", task_dir=record.Path(sys.argv[3]), snapshot={}, sources=True, rovo={"site": "${SITE}", "pages": {"298781093": "65601"}})
judged = Path(sys.argv[2]) / "judged.md"
print(json.dumps({"run": {k: run[k] for k in ("score", "errorClass", "ownServiceErrors", "mcpErrors", "valid", "invalidReasons", "proxy", "innerToolCalls")}, "seen": [judged.read_text()] if judged.is_file() else []}))`,
      out,
      join(BENCH, "tasks", "flink-v1", "flink-t5-jira-flink-40708"),
      bin,
    ),
  )
}

describe("the recorder of the arm tools-rovo", () => {
  it("keeps the errors of the hosted server in the record, not as own-service errors, and gives the judge the Apache forms", () => {
    const out = mkdtempSync(join(tmpdir(), "orgbench-rovo-record-"))
    rovoTrial(out, { statuses: { "200": 4, "502": 1 }, timeouts: 1 })
    const { run, seen } = recordRovoRun(out)
    expect(run).toMatchObject({
      score: 0.6,
      errorClass: null,
      ownServiceErrors: 0,
      mcpErrors: { internal: 1 },
      valid: true,
      proxy: { statuses: { "502": 1 }, timeouts: 1 },
    })
    expect(seen).toEqual([
      "See https://cwiki.apache.org/confluence/pages/viewpage.action?pageId=298781093",
    ])
  })

  it("marks a run invalid when the server refused the token", () => {
    const out = mkdtempSync(join(tmpdir(), "orgbench-rovo-record-"))
    rovoTrial(out, { statuses: { "401": 2 } })
    const { run } = recordRovoRun(out)
    expect(run.errorClass).toBe("refused")
    expect(run.valid).toBe(false)
    expect(run.score).toBeNull()
  })

  it("marks a run invalid when the hosted server gave no 2xx answer", () => {
    const out = mkdtempSync(join(tmpdir(), "orgbench-rovo-record-"))
    rovoTrial(out, { statuses: { "503": 3 } }, "mcp__github__get_file_contents")
    const { run } = recordRovoRun(out)
    expect(run.errorClass).toBe("refused")
    expect(run.invalidReasons).toEqual([
      expect.stringMatching(/^the hosted MCP server gave no 2xx answer/),
    ])
  })

  it("does not blame the hosted server for a run in which the proxy saw no request", () => {
    const out = mkdtempSync(join(tmpdir(), "orgbench-rovo-record-"))
    rovoTrial(out, { statuses: {} }, "mcp__github__get_file_contents")
    const { run } = recordRovoRun(out)
    // The internal error of the GitHub twin is an error of the arm's own
    // service, not a refusal of the hosted server.
    expect(run.errorClass).toBe("own-service")
    expect(run.invalidReasons).toEqual([])
  })

  it("stops the runs when the hosted server refused five runs in a row", () => {
    const stops = JSON.parse(
      python(
        `import run
streaks = {}
refused = {"errorClass": "refused", "invalidReasons": ["the MCP server refused 2 requests (HTTP 401: 2)"]}
print(json.dumps([run.refusal_stop(streaks, "tools-rovo", refused, hosted=True) for _ in range(5)]))`,
      ),
    )
    expect(stops.slice(0, 4)).toEqual([null, null, null, null])
    expect(stops[4]).toMatch(
      /^stop: the hosted MCP server of the arm tools-rovo refused 5 runs in a row \(the MCP server refused 2 requests/,
    )
  })

  it("counts the tools that the agent ran by name through executeRead", () => {
    const out = mkdtempSync(join(tmpdir(), "orgbench-rovo-record-"))
    rovoTrial(out, { statuses: { "200": 3 } }, "mcp__atlassian__executeRead", {
      name: "getGraphContext",
      inputs: {},
    })
    const { run } = recordRovoRun(out)
    expect(run.innerToolCalls).toEqual({ getGraphContext: 1 })
  })

  it("marks a run invalid when the proxy never reached the server, also when the agent used the GitHub twin", () => {
    const out = mkdtempSync(join(tmpdir(), "orgbench-rovo-record-"))
    rovoTrial(
      out,
      { statuses: {}, connectionErrors: 3 },
      "mcp__github__get_file_contents",
    )
    const { run, seen } = recordRovoRun(out)
    expect(run.errorClass).toBe("refused")
    expect(run.valid).toBe(false)
    expect(seen).toEqual([])
  })
})

/** A request that the stand-in MCP server got through the proxy. */
type Seen = {
  url: string
  headers: Record<string, unknown>
  body: {
    method?: string
    params?: { name?: string; arguments?: Record<string, unknown> }
  }
}

/** Runs the script of mcp-proxy.yaml on a free port, against a node:http stand-in of the MCP server; `body` gets a function that posts one JSON-RPC message. */
async function withProxy(
  env: Record<string, string>,
  body: (
    post: (
      message: object,
      headers?: Record<string, string>,
    ) => Promise<{ status: number; text: string; url: string }>,
    seen: Seen[],
    out: string,
  ) => Promise<void>,
  // The answer of the stand-in server to a message: JSON-RPC `{}` by default.
  answer: (message: {
    id?: number
    params?: { name?: string; arguments?: Record<string, unknown> }
  }) => {
    type: string
    text: string
  } = (message) => ({
    type: "application/json",
    text: JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }),
  }),
) {
  const seen: Seen[] = []
  // The tools/list answer of the stand-in: the tools of the tests, and a
  // new tool `lateTool` from the second list on.
  let listings = 0
  const listReply = (id?: number) => ({
    type: "text/event-stream",
    text: `event: message\ndata: ${JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          "getConfluencePage",
          "getConfluenceContent",
          "search",
          "executeRead",
          "getAccessibleAtlassianResources",
          "lookupJiraAccountId",
          "searchConfluence",
          "createJiraIssue",
          ...(listings++ > 0 ? ["lateTool"] : []),
        ].map((name) => ({ name })),
      },
    })}\n\n`,
  })
  const upstream = createServer((request, response) => {
    let text = ""
    request.on("data", (chunk) => {
      text += chunk
    })
    request.on("end", () => {
      const message = JSON.parse(text || "{}")
      seen.push({
        url: request.url ?? "",
        headers: request.headers,
        body: message,
      })
      const reply =
        message.method === "tools/list"
          ? listReply(message.id)
          : answer(message)
      response.writeHead(200, { "content-type": reply.type })
      response.end(reply.text)
    })
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as AddressInfo
      probe.close(() => resolve(free))
    })
  })
  const out = mkdtempSync(join(tmpdir(), "orgbench-proxy-"))
  const compose = parse(readFileSync(join(BENCH, "mcp-proxy.yaml"), "utf8"))
  const script: string = compose.configs["mcp-proxy"].content
  const file = join(out, "proxy.py")
  writeFileSync(
    file,
    script
      .replaceAll('"/out/', `"${out}/`)
      .replace('(("", 80)', `(("127.0.0.1", ${port})`),
  )
  const { port: upstreamPort } = upstream.address() as AddressInfo
  const proxy = spawn("python3", ["-u", file], {
    env: {
      PATH: process.env.PATH,
      PROXY_UPSTREAM: `http://127.0.0.1:${upstreamPort}/v2/mcp`,
      PROXY_CONVERSATION_ID: "r1",
      PROXY_MAX_TOOL_CALLS: "120",
      ...env,
    },
    stdio: "ignore",
  })
  const post = async (
    message: object,
    headers: Record<string, string> = {},
  ) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(message),
        })
        return {
          status: response.status,
          text: await response.text(),
          url: response.url,
        }
      } catch (error) {
        if (attempt > 50) throw error
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
  }
  try {
    await body(post, seen, out)
  } finally {
    proxy.kill()
    upstream.close()
  }
}

describe("the MCP proxy", () => {
  const call = (name: string, args: object = {}) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  })
  const list = { jsonrpc: "2.0", id: 0, method: "tools/list" }

  it("sends the token of the arm tools-rovo as Authorization, never the credential of the client, and allows each tool", async () => {
    await withProxy(
      {
        PROXY_KEY: "Basic c2NvcGVkLXRva2Vu",
        PROXY_AUTH_HEADER: "Authorization",
        PROXY_TOOLS: "*",
      },
      async (post, seen) => {
        await post(list)
        expect(
          (
            await post(call("getConfluencePage"), {
              authorization: "Bearer from-the-agent",
            })
          ).status,
        ).toBe(200)
        expect(seen).toHaveLength(2)
        expect(seen[1]?.url).toBe("/v2/mcp")
        expect(seen[1]?.headers.authorization).toBe("Basic c2NvcGVkLXRva2Vu")
        expect(seen[1]?.headers["x-api-key"]).toBeUndefined()
      },
    )
  })

  it("sends the bench key of the CTX arm as x-api-key, and refuses a tool that arms.json does not list", async () => {
    await withProxy(
      {
        PROXY_KEY: "bench-key",
        PROXY_AUTH_HEADER: "x-api-key",
        PROXY_TOOLS: "search_knowledge,read_file",
      },
      async (post, seen) => {
        expect((await post(call("search_knowledge"))).status).toBe(200)
        expect((await post(call("delete_everything"))).status).toBe(403)
        expect(seen).toHaveLength(1)
        expect(seen[0]?.headers["x-api-key"]).toBe("bench-key")
        // No site rule in the CTX arm: the arguments stay as they are.
        expect(seen[0]?.body.params?.arguments).toEqual({})
      },
    )
  })

  it("sends a call with the cloud id of the bench site when that id is no UUID, as the cloud id of the stub", async () => {
    await withProxy(
      {
        PROXY_KEY: "Basic c2NvcGVkLXRva2Vu",
        PROXY_AUTH_HEADER: "Authorization",
        PROXY_TOOLS: "*",
        PROXY_SITES: `stub-cloud-id,${SITE}`,
      },
      async (post, seen) => {
        await post(list)
        await post(call("search", { cloudId: "stub-cloud-id", query: "PTF" }))
        expect(seen).toHaveLength(2)
      },
    )
  })

  it("keeps each tool call of the arm tools-rovo on the bench site, also when the token reaches another site", async () => {
    const bench = "11111111-2222-3333-4444-555555555555"
    const other = "99999999-8888-7777-6666-555555555555"
    await withProxy(
      {
        PROXY_KEY: "Basic c2NvcGVkLXRva2Vu",
        PROXY_AUTH_HEADER: "Authorization",
        PROXY_TOOLS: "*",
        PROXY_SITES: `${bench},${SITE}`,
      },
      async (post, seen, out) => {
        // The error text of the hosted server for a site that the token
        // does not reach: it never names the bench site.
        const refused = async (message: object, error?: string) => {
          const { status, text } = await post(message)
          expect(status).toBe(200)
          expect(text).not.toContain(bench)
          expect(text).not.toContain(SITE)
          const result = JSON.parse(text).result
          expect(result.isError).toBe(true)
          const answer = JSON.parse(result.content[0].text)
          expect(answer.error).toBe(true)
          if (error) expect(answer.message).toBe(error)
        }
        await post(list)
        // The bench site, by its cloud id or its URL, goes to the server.
        await post(call("search", { cloudId: bench, query: "PTF" }))
        await post(
          call("search", { cloudId: `https://${SITE}/`, query: "PTF" }),
        )
        // Also by a URL with a path, by the bare site name, or by its cloud
        // id in capitals with spaces.
        await post(
          call("search", {
            cloudId: `https://${SITE}/wiki/spaces/X`,
            query: "PTF",
          }),
        )
        await post(
          call("search", { cloudId: SITE.split(".")[0], query: "PTF" }),
        )
        await post(
          call("search", { cloudId: ` ${bench.toUpperCase()} `, query: "PTF" }),
        )
        expect(seen).toHaveLength(6)
        // Another site, by its cloud id, a URL or an ARI, does not.
        await refused(
          call("search", { cloudId: other, query: "PTF" }),
          `Cloud id: ${other} isn't explicitly granted by the user.`,
        )
        await refused(
          call("search", { cloudId: "apache", query: "PTF" }),
          "No cloud ID found for hostname: apache.atlassian.net",
        )
        await refused(
          call("getConfluenceContent", {
            cloudId: bench,
            contentUrl: "https://private.atlassian.net/wiki/spaces/X/pages/1",
          }),
          "No cloud ID found for hostname: private.atlassian.net",
        )
        await refused(
          call("executeRead", {
            name: "getIssue",
            inputs: { id: `ari:cloud:jira:${other}:issue/1` },
          }),
        )
        // A cloud id of another site under any key, in a platform ARI, or
        // after a colon as the tail of an account id.
        await refused(call("search", { cloudId: bench, siteId: other }))
        await refused(
          call("search", {
            cloudId: bench,
            query: `ari:cloud:platform::site/${other}`,
          }),
        )
        await refused(
          call("search", {
            cloudId: bench,
            query: `ari:cloud:jira:1:${other}:issue/1`,
          }),
        )
        // A cloud id in a string that holds JSON.
        await refused(
          call("executeRead", {
            name: "getIssue",
            inputs: JSON.stringify({ cloudId: "other-site" }),
          }),
        )
        // Only the methods of tools go out, and no GET stream.
        const read = await post({
          jsonrpc: "2.0",
          id: 2,
          method: "resources/read",
          params: { uri: "https://private.atlassian.net/wiki/x" },
        })
        expect(JSON.parse(read.text).error.code).toBe(-32601)
        expect(
          (await fetch(new URL("/mcp", read.url), { method: "GET" })).status,
        ).toBe(405)
        expect(seen).toHaveLength(6)
        // An account id is not a site.
        await post(
          call("lookupJiraAccountId", {
            cloudId: bench,
            accountId: `712020:${other}`,
          }),
        )
        expect(seen[6]?.body.params?.name).toBe("lookupJiraAccountId")
        // A call with no cloud id goes to the server as the agent sent it,
        // and the agent gets the schema error of the server.
        const bare = await post(
          call("searchConfluence", { cql: "type = page" }),
        )
        expect(seen[7]?.body.params?.arguments).toEqual({ cql: "type = page" })
        expect(JSON.parse(bare.text).error.message).toMatch(
          /Required at cloudId/,
        )
        // The sites of the token: the bench site only.
        const { text } = await post(call("getAccessibleAtlassianResources"))
        expect(seen[8]?.body.params?.arguments).toEqual({})
        const data = text.split("\n").find((line) => line.startsWith("data:"))
        const event = JSON.parse((data ?? "").slice(5))
        // The answer of the hosted server, with the bench site only: a site
        // with no URL goes too, by its cloud id or its id. The products of
        // the bench site stay.
        expect(JSON.parse(event.result.content[0].text)).toEqual({
          data: {
            resources: [
              {
                cloudId: bench,
                url: `https://${SITE}`,
                products: [{ id: "jira", access: "read" }],
              },
            ],
          },
        })
        await post(
          call("executeRead", {
            cloudId: bench,
            name: "getWorkActivity",
            inputs: {},
          }),
        )
        const counts = JSON.parse(readFileSync(join(out, "calls.json"), "utf8"))
        expect(counts).toMatchObject({ refusedSites: 8, refusedMethods: 1 })
        // Each forwarded tool by name, also the inner tool of executeRead
        // (run.py counts the tools that use Rovo credits); a refused call
        // does not count.
        expect(counts.toolNames).toEqual({
          search: 5,
          lookupJiraAccountId: 1,
          searchConfluence: 1,
          getAccessibleAtlassianResources: 1,
          executeRead: 1,
          getWorkActivity: 1,
        })
      },
      (message) =>
        message.params?.name === "getAccessibleAtlassianResources"
          ? {
              type: "text/event-stream",
              text: `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        data: {
                          resources: [
                            {
                              cloudId: bench,
                              url: `https://${SITE}`,
                              products: [{ id: "jira", access: "read" }],
                            },
                            {
                              cloudId: other,
                              url: "https://private.atlassian.net",
                            },
                            { cloudId: "33333333-3333-3333-3333-333333333333" },
                            { id: "44444444-4444-4444-4444-444444444444" },
                          ],
                        },
                      }),
                    },
                  ],
                },
              })}\n\n`,
            }
          : message.params?.name === "searchConfluence" &&
              !message.params.arguments?.cloudId
            ? {
                // The schema error of the server for a missing cloud id.
                type: "application/json",
                text: JSON.stringify({
                  jsonrpc: "2.0",
                  id: message.id,
                  error: {
                    code: -32602,
                    message:
                      "Input validation error: Invalid arguments for tool searchConfluence: Required at cloudId",
                  },
                }),
              }
            : {
                type: "application/json",
                text: JSON.stringify({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: {},
                }),
              },
    )
  })
})

describe("the answers of the hosted server", () => {
  const bench = "11111111-2222-3333-4444-555555555555"
  const other = "99999999-8888-7777-6666-555555555555"
  const search = (query: string) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "search", arguments: { cloudId: bench, query } },
  })
  /** The text parts of the answer of the proxy. */
  const texts = (text: string) =>
    (JSON.parse(text).result?.content ?? []).map(
      (part: { text: string }) => part.text,
    )
  const benchItem = {
    id: `ari:cloud:jira:${bench}:issue/10042`,
    url: `https://${SITE}/browse/FLINK-1`,
    title: "Kafka sink: café",
  }
  // The texts of the stand-in server, by the query of the search.
  const answers: Record<string, string> = {
    mixed: JSON.stringify({
      results: [
        benchItem,
        { id: "x", url: "https://private.atlassian.net/browse/X-1" },
        { id: `ari:cloud:confluence:${other}:page/7`, title: "Plan" },
      ],
    }),
    markdown: "1. [X-1](https://private.atlassian.net/browse/X-1)",
    // A JSON escape of the dot in the host.
    object:
      '{"issue": {"url": "https://private.atlassian\\u002enet/browse/X-1"}}',
    plain: `${JSON.stringify({ results: [benchItem] }, null, 2)}`,
  }

  it("drops each part of an answer that names another site, and passes each other answer as the server sent it", async () => {
    await withProxy(
      {
        PROXY_KEY: "Basic c2NvcGVkLXRva2Vu",
        PROXY_AUTH_HEADER: "Authorization",
        PROXY_TOOLS: "*",
        PROXY_SITES: `${bench},${SITE}`,
      },
      async (post, _seen, out) => {
        await post({ jsonrpc: "2.0", id: 0, method: "tools/list" })
        // A list item of another site, by its host or the cloud id of its
        // ARI, does not reach the agent.
        const [mixed] = texts((await post(search("mixed"))).text)
        expect(JSON.parse(mixed).results).toEqual([benchItem])
        // An answer that still names another site, as text or in an object,
        // also with a JSON escape, becomes a tool error.
        for (const query of ["markdown", "object"]) {
          const { text } = await post(search(query))
          expect(JSON.parse(text).result).toEqual({
            content: [
              {
                type: "text",
                text: "The answer named another Atlassian site; the bench reads one site only.",
              },
            ],
            isError: true,
          })
        }
        // An answer of the bench site alone reaches the agent byte for byte.
        expect(texts((await post(search("plain"))).text)).toEqual([
          answers.plain,
        ])
        // An answer that the proxy cannot read does not reach the agent.
        expect((await post(search("broken"))).status).toBe(502)
        const counts = JSON.parse(readFileSync(join(out, "calls.json"), "utf8"))
        expect(counts.filteredAnswers).toBe(3)
      },
      (message) => {
        const query = String(message.params?.arguments?.query)
        return query === "broken"
          ? { type: "application/json", text: "{not json" }
          : {
              type: "application/json",
              text: JSON.stringify({
                jsonrpc: "2.0",
                id: message.id,
                result: { content: [{ type: "text", text: answers[query] }] },
              }),
            }
      },
    )
  })

  it("never gives the agent a known account id, name or email of a person of the site", async () => {
    const account = "712020:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    const person = {
      accountId: account,
      displayName: "Ada Lovelace",
      emailAddress: "Ada@Example.com",
      avatarUrls: {
        "48x48": `https://avatar.example/${encodeURIComponent(account)}/48`,
      },
    }
    // A comment of the import account, with its Apache author in the text,
    // and a page of another person, whose name has a JSON escape.
    const issue = JSON.stringify({
      key: "FLINK-1",
      comments: [
        { author: person, body: "Robert Metzger wrote: the sink drops rows." },
        {
          author: {
            displayName: "Bo",
            avatarUrl:
              "https://secure.gravatar.com/avatar/0bc83cb571cd1c50ba6f3e8a78ef1346?d=https%3A%2F%2Favatar.example%2Finitials%2FBO-1.png",
          },
          body: "Bob and bo keep their names.",
        },
      ],
      link: `ari:cloud:identity::user/${account}`,
    })
    const page = '{"title": "FLIP-1", "author": "Zo\\u00eb Example"}'
    await withProxy(
      {
        PROXY_KEY: "Basic c2NvcGVkLXRva2Vu",
        PROXY_AUTH_HEADER: "Authorization",
        PROXY_TOOLS: "*",
        PROXY_SITES: `${bench},${SITE}`,
        PROXY_REDACT: JSON.stringify([
          account,
          "Ada Lovelace",
          "ada@example.com",
          "Zoë Example",
          "Bo",
        ]),
      },
      async (post, _seen, out) => {
        await post({ jsonrpc: "2.0", id: 0, method: "tools/list" })
        const answers = [
          (await post(search("issue"))).text,
          (await post(search("page"))).text,
        ]
        for (const text of answers) {
          expect(text).not.toMatch(
            /aaaaaaaa-bbbb|Ada Lovelace|ada@example\.com|ada%40example|Zo(ë|\\\\u00eb) Example|gravatar|BO-1/i,
          )
          expect(text).not.toMatch(/\bBo\b/)
          expect(text).toContain("a user of the site")
        }
        expect(answers[0]).toContain("Robert Metzger wrote")
        // A short name is a person only as a whole word in its own case.
        expect(answers[0]).toContain("Bob and bo keep their names.")
        const counts = JSON.parse(readFileSync(join(out, "calls.json"), "utf8"))
        expect(counts.redactedAnswers).toBe(2)
      },
      (message) => ({
        type: "text/event-stream",
        text: `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result:
            message.params?.arguments?.query === "issue"
              ? {
                  content: [{ type: "text", text: issue }],
                  structuredContent: JSON.parse(issue),
                }
              : { content: [{ type: "text", text: page }] },
        })}\n\n`,
      }),
    )
  })
})

describe("the write tools of the hosted server", () => {
  const call = (name: string) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: { cloudId: "c1d2" } },
  })
  const list = { jsonrpc: "2.0", id: 0, method: "tools/list" }
  /** The text of the tool error in the answer of the proxy, or null for another answer. */
  const toolError = (text: string) => {
    const result = JSON.parse(text).result
    return result?.isError ? result.content[0].text : null
  }

  it("refuses each write tool and each tool that the server did not list, while the agent still sees the whole list", async () => {
    await withProxy(
      {
        PROXY_KEY: "Basic c2NvcGVkLXRva2Vu",
        PROXY_AUTH_HEADER: "Authorization",
        PROXY_TOOLS: "*",
        PROXY_DENY: "createJiraIssue,executeWrite",
      },
      async (post, seen, out) => {
        // Before the server lists its tools, no tool call goes out.
        expect(toolError((await post(call("search"))).text)).toMatch(
          /did not list the tool search/,
        )
        // The list goes to the agent as the server sent it, with the
        // write tool.
        const listed = (await post(list)).text
        expect(listed).toContain('"name":"createJiraIssue"')
        expect(toolError((await post(call("search"))).text)).toBeNull()
        // A listed write tool, a write tool that is not listed, and a tool
        // that is not listed get no call.
        expect(toolError((await post(call("createJiraIssue"))).text)).toMatch(
          /^This bench does not run the tool createJiraIssue/,
        )
        expect(toolError((await post(call("executeWrite"))).text)).toMatch(
          /^This bench does not run the tool executeWrite/,
        )
        expect(toolError((await post(call("hiddenTool"))).text)).toMatch(
          /did not list the tool hiddenTool/,
        )
        // A tool of a later list does not join: the list of the session is
        // fixed at the first tool call.
        await post(list)
        expect(toolError((await post(call("lateTool"))).text)).toMatch(
          /did not list the tool lateTool/,
        )
        expect(
          seen.map((s) =>
            s.body.method === "tools/list"
              ? s.body.method
              : s.body.params?.name,
          ),
        ).toEqual(["tools/list", "search", "tools/list"])
        const counts = JSON.parse(readFileSync(join(out, "calls.json"), "utf8"))
        expect(counts).toMatchObject({ deniedTools: 2, refusedTools: 3 })
      },
    )
  })
})

describe("the probe of the hosted server", () => {
  /**
   * A stand-in of the MCP server: a session, two pages of tools (or the same
   * cursor again with `loop`), a Confluence and a Jira write tool that the
   * scopes refuse (the Jira one writes with `writes`, and is not in the list
   * with `noJiraWrite`), and a search that finds `hits` (by default the
   * known page and a link to the known issue). The sites of the token come
   * in the shape of the hosted server, as a list of `{id}` (the REST API)
   * with `shape: "list"`, or in another shape with `shape: "other"`.
   */
  async function probe({
    hits = `page 65602 and https://${SITE}/browse/FLINK-1`,
    writes = false,
    loop = false,
    noJiraWrite = false,
    sites = ["c1d2"],
    shape = "hosted" as "hosted" | "list" | "other",
    refusalStatus = 403,
  } = {}) {
    const store = smallStore()
    const out = mkdtempSync(join(tmpdir(), "orgbench-rovo-probe-"))
    write(join(out, "site.json"), {
      site: SITE,
      cloudId: "c1d2",
      pages: { "9002": "65602" },
    })
    const envFile = join(out, "rovo.env")
    write(
      envFile,
      `ATLASSIAN_SITE=${SITE}\nATLASSIAN_EMAIL=ada@example.com\nROVO_MCP_API_TOKEN='scoped-token'\n`,
    )
    const calls: string[] = []
    const queries: string[] = []
    const server = createServer((request, response) => {
      let text = ""
      request.on("data", (chunk) => {
        text += chunk
      })
      request.on("end", () => {
        const message = JSON.parse(text)
        const auth = request.headers.authorization
        calls.push(
          `${message.method} ${request.headers["mcp-session-id"] ?? "-"} ${auth === AUTH}`,
        )
        if (message.params?.name === "search")
          queries.push(message.params.arguments.query)
        if (message.id === undefined) {
          response.writeHead(202)
          response.end()
          return
        }
        const results: Record<string, object> = {
          initialize: { serverInfo: { name: "stand-in" }, capabilities: {} },
          "tools/list":
            message.params?.cursor && !loop
              ? {
                  tools: [
                    { name: "getConfluencePage" },
                    { name: "getAccessibleAtlassianResources" },
                    { name: "createConfluenceContent" },
                    ...(noJiraWrite
                      ? []
                      : [{ name: "addOrEditJiraIssueComment" }]),
                  ],
                }
              : {
                  tools: [
                    {
                      name: "search",
                      inputSchema: {
                        type: "object",
                        properties: {
                          cloudId: { type: "string" },
                          query: { type: "string" },
                        },
                        required: ["cloudId", "query"],
                      },
                    },
                  ],
                  nextCursor: "2",
                },
          "tools/call":
            message.params?.name === "getAccessibleAtlassianResources"
              ? {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify(
                        {
                          hosted: {
                            data: {
                              resources: sites.map((cloudId) => ({ cloudId })),
                            },
                          },
                          list: sites.map((id) => ({ id })),
                          other: {
                            resources: sites.map((cloudId) => ({ cloudId })),
                          },
                        }[shape],
                      ),
                    },
                  ],
                }
              : [
                    "createConfluenceContent",
                    "addOrEditJiraIssueComment",
                  ].includes(message.params?.name)
                ? writes && message.params.name === "addOrEditJiraIssueComment"
                  ? { content: [{ type: "text", text: '{"commentId": "1"}' }] }
                  : {
                      isError: true,
                      content: [
                        {
                          type: "text",
                          text: `{"error":true,"message":"Insufficient scopes for \\"${message.params.name}\\".","statusCode":${refusalStatus}}`,
                        },
                      ],
                    }
                : {
                    content: [
                      {
                        type: "text",
                        text: `${message.params?.arguments?.cloudId} ${message.params?.arguments?.query}: ${hits}`,
                      },
                    ],
                  },
        }
        // The server answers in server-sent events, and names the session.
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "mcp-session-id": "s1",
        })
        response.end(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: results[message.method] })}\n\n`,
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    try {
      const { stdout, exitCode } = await promisify(execFile)(
        "python3",
        [
          join(BENCH, "rovo_load.py"),
          "probe",
          "--store",
          store,
          "--out",
          out,
          "--env",
          envFile,
          "--url",
          `http://127.0.0.1:${port}/v2/mcp`,
          "--page",
          "9002",
          "--issue",
          "FLINK-1",
        ],
        { encoding: "utf8" },
      ).then(
        ({ stdout }) => ({ stdout, exitCode: 0 }),
        (error: { stdout: string; code: number }) => ({
          stdout: error.stdout,
          exitCode: error.code,
        }),
      )
      const site = JSON.parse(readFileSync(join(out, "site.json"), "utf8"))
      return {
        stdout,
        exitCode,
        calls,
        queries,
        site,
        url: `http://127.0.0.1:${port}/v2/mcp`,
      }
    } finally {
      server.close()
    }
  }

  it("finds a known page and a known issue when the index is ready, and proves that a write is refused", async () => {
    const result = await probe()
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("search finds issue FLINK-1: yes")
    // The page by its title, the issue by its key.
    expect(result.queries).toEqual(["FLIP-1: Design", "FLINK-1"])
    expect(result.site.tools).toEqual([
      "addOrEditJiraIssueComment",
      "createConfluenceContent",
      "getAccessibleAtlassianResources",
      "getConfluencePage",
      "search",
    ])
    expect(result.site.tokenSites).toEqual(["c1d2"])
    // The proof names the token and the server that it proved.
    expect(result.site.searchReady).toBe(true)
    expect(result.site.writeRefused).toEqual({
      key: fingerprint(AUTH),
      url: result.url,
    })
    expect(result.calls).toEqual([
      "initialize - true",
      "notifications/initialized s1 true",
      "tools/list s1 true",
      "tools/list s1 true",
      "tools/call s1 true",
      "tools/call s1 true",
      "tools/call s1 true",
      "tools/call s1 true",
      "tools/call s1 true",
    ])
  })

  it("fails when the token also reaches another site of the account", async () => {
    const result = await probe({
      sites: ["c1d2", "c9z9"],
    })
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain(
      "the token reaches the bench site alone: NO (2 sites)",
    )
    expect(result.site.tokenSites).toEqual(["c1d2", "c9z9"])
  })

  it("fails when the token does not reach the bench site", async () => {
    const result = await probe({ sites: ["c9z9"] })
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain(
      "the token reaches the bench site alone: NO",
    )
  })

  it("fails when a write error is not the scope refusal of the server (statusCode 403)", async () => {
    const result = await probe({
      refusalStatus: 401,
    })
    expect(result.exitCode).toBe(1)
    expect(result.site.writeRefused).toBe(false)
  })

  it("fails when the token can write in Jira", async () => {
    const result = await probe({ writes: true })
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain(
      "the write addOrEditJiraIssueComment is refused for the scopes: NO",
    )
    expect(result.site.writeRefused).toBe(false)
  })

  it("fails when a write tool of the proof is not in the list", async () => {
    const result = await probe({ noJiraWrite: true })
    expect(result.exitCode).toBe(1)
    expect(result.site.writeRefused).toBe(false)
  })

  it("stops when the server sends a cursor of its tool list again", async () => {
    const result = await probe({ loop: true })
    expect(result.exitCode).toBe(1)
    expect(result.calls.filter((c) => c.startsWith("tools/list"))).toHaveLength(
      2,
    )
  })

  it("does not take an echo of the key for a result that links the issue", async () => {
    // The answer names the page and the key, but links no issue.
    const result = await probe({ hits: "page 65602 and FLINK-1" })
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain("search finds issue FLINK-1: no")
    expect(result.site.searchReady).toBe(false)
  })

  it("reads the sites of the token in the shape of the REST API too", async () => {
    const result = await probe({ shape: "list" })
    expect(result.exitCode).toBe(0)
    expect(result.site.tokenSites).toEqual(["c1d2"])
  })

  it("finds no site in an answer of another shape, so the check fails closed", async () => {
    const result = await probe({ shape: "other" })
    expect(result.exitCode).toBe(1)
    expect(result.site.tokenSites).toEqual([])
    expect(result.stdout).toContain(
      "the token reaches the bench site alone: NO (0 sites)",
    )
  })

  it("fails when search does not find them yet", async () => {
    const result = await probe({ hits: "nothing" })
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain("search finds page 'FLIP-1: Design': no")
    expect(result.site.searchReady).toBe(false)
  })
})

describe("the plan of the load", () => {
  it("counts the records and finds none after T", () => {
    const store = smallStore()
    // A sub-task with no parent: FLINK-2 with no parent and no links.
    const issues = join(store, "jira", "issues", "FLINK")
    const orphan = JSON.parse(
      readFileSync(join(issues, "FLINK-2.json"), "utf8"),
    )
    delete orphan.fields.parent
    orphan.fields.issuelinks = []
    write(join(issues, "FLINK-5.json"), {
      ...orphan,
      key: "FLINK-5",
      id: "105",
    })
    const out = mkdtempSync(join(tmpdir(), "orgbench-rovo-plan-"))
    python(
      "import rovo_load; rovo_load.main(['plan', '--store', sys.argv[2], '--out', sys.argv[3]])",
      store,
      out,
    )
    expect(readdirSync(out)).toEqual(["plan.json"])
    const plan = JSON.parse(readFileSync(join(out, "plan.json"), "utf8"))
    expect(plan).toMatchObject({
      recordsAfterT: 0,
      jira: {
        issues: 5,
        linksInStore: 1,
        linkSidesOutsideStore: 1,
        // FLINK-3 (its parent is not in the store) and FLINK-5 (no parent).
        subtasksWithNoParentInStore: 2,
        otherTypesWithParent: 1,
        epicFields: 0,
        attachments: 0,
        textsSplit: 1,
      },
      confluence: { pages: 2, jiraMacros: 1 },
    })
  })
})
