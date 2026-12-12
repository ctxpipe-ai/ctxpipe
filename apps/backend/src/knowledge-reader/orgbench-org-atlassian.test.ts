import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { loadTwin, RUNNER } from "../../../../packages/orgbench/src/twin.ts"
import { goldFile } from "../../evals/bench/taskset.js"

/*
 * OrgBench on an org with Jira and Confluence Cloud (CTX-2118): the stages
 * `freeze` and `mine` of org.py on the site of a made-up org. Only the
 * environment is fake: the home folder, `gh`, and the network, where an
 * opener of urllib answers for the site as Atlassian Cloud does.
 */

const T = "2026-03-01T00:00:00Z"
const SITE = "https://acme.atlassian.net"
let home: string
let root: string

const ann = {
  accountId: "557058:ann",
  displayName: "Ann",
  emailAddress: "ann@acme.test",
  accountType: "atlassian",
}
const status = (name: string) => ({ name, statusCategory: { name } })

/** A Jira issue as the search of Cloud returns it. */
function issue(
  number: number,
  created: string,
  description: string,
  {
    comments = [],
    total = comments.length,
    ...fields
  }: { comments?: unknown[]; total?: number; [field: string]: unknown } = {},
  histories: unknown[] = [],
) {
  return {
    id: String(1000 + number),
    key: `ACM-${number}`,
    self: `${SITE}/rest/api/2/issue/${1000 + number}`,
    fields: {
      summary: `Summary ${number}`,
      description,
      environment: null,
      issuetype: { name: "Task", subtask: false },
      status: status("To Do"),
      resolution: null,
      priority: { name: "High" },
      project: { key: "ACM", name: "Acme" },
      components: [],
      fixVersions: [],
      versions: [],
      labels: [],
      reporter: ann,
      assignee: null,
      creator: ann,
      created,
      updated: created,
      resolutiondate: null,
      parent: null,
      subtasks: [],
      issuelinks: [],
      attachment: [],
      customfield_1: null,
      customfield_2: null,
      ...fields,
      comment: { comments, total },
    },
    changelog: { histories, total: histories.length },
  }
}

const comment = (id: number, created: string, body: string) => ({
  id: String(id),
  author: ann,
  body,
  created,
  updated: created,
})
const change = (created: string, ...items: unknown[]) => ({
  id: created,
  author: ann,
  created,
  items,
})

const LATER = "2026-03-05T00:00:00.000+0000"
const search = [
  issue(
    1,
    "2025-10-01T00:00:00.000+0000",
    "The answer from after T.",
    {
      status: status("Done"),
      updated: LATER,
      assignee: ann,
      comments: [
        comment(1, "2025-10-02T00:00:00.000+0000", "Key it on the type."),
      ],
      // The search cuts the list.
      total: 2,
      parent: { id: "1002", key: "ACM-2", fields: { summary: "Summary 2" } },
      subtasks: [{ id: "1003", key: "ACM-3", fields: { summary: "New" } }],
    },
    [
      change(
        LATER,
        {
          field: "status",
          fromString: "To Do",
          toString: "Done",
        },
        {
          field: "description",
          fromString: "The cache is slow.",
          toString: "The answer from after T.",
        },
        {
          field: "IssueParentAssociation",
          from: null,
          fromString: null,
          to: "1002",
          toString: "ACM-2",
        },
        { field: "RemoteWorkItemLink", from: null, to: "500" },
      ),
      change("2025-10-03T00:00:00.000+0000", {
        field: "RemoteWorkItemLink",
        from: null,
        to: "501",
      }),
    ],
  ),
  issue(
    2,
    "2025-10-05T00:00:00.000+0000",
    `The design is in ${SITE}/wiki/x/-L_MAQ`,
  ),
  issue(3, LATER, "A sub-task from after T."),
  issue(
    4,
    "2025-10-06T00:00:00.000+0000",
    "It was in another project at T.",
    { updated: LATER },
    [change(LATER, { field: "Key", fromString: "OLD-9", toString: "ACM-4" })],
  ),
  issue(
    10,
    "2026-03-10T00:00:00.000+0000",
    "Why does ACM-1 key the cache on the type? See ACM-2.",
  ),
  issue(11, "2026-03-11T00:00:00.000+0000", "Bump ACM-1 and ACM-2.", {
    creator: { ...ann, accountType: "app" },
  }),
]

/** A page as the content API returns it. */
const page = (
  id: string,
  title: string,
  created: string,
  when: string,
  number: number,
  value: string,
) => ({
  id,
  type: "page",
  status: "current",
  title,
  space: { key: "ENG", name: "Engineering" },
  version: { number, when, by: ann },
  history: { createdDate: created, createdBy: ann },
  // A folder of Cloud is no page.
  ancestors: [{ id: "5", type: "folder", title: "Designs" }],
  body: { storage: { value } },
  metadata: { labels: { results: [] } },
  _links: { webui: `/spaces/ENG/pages/${id}/Slug` },
})
const created = "2025-09-02T00:00:00.000Z"
const design = "Cache design"

/** The answers of the site: the first route whose path starts with the key. */
const routes: [string, unknown][] = [
  [
    "/rest/api/2/field",
    [
      { id: "customfield_1", name: "Epic Link" },
      { id: "customfield_2", name: "Epic Name" },
    ],
  ],
  ["/rest/api/2/project/ACM", { key: "ACM", name: "Acme", versions: [] }],
  // The second page first: its path is longer.
  [
    "/rest/api/2/search/jql?nextPageToken=more",
    { issues: search.slice(3), isLast: true },
  ],
  [
    "/rest/api/2/search/jql",
    { issues: search.slice(0, 3), nextPageToken: "more" },
  ],
  [
    "/rest/api/2/issue/ACM-1/comment",
    {
      total: 2,
      comments: [
        comment(1, "2025-10-02T00:00:00.000+0000", "Key it on the type."),
        comment(2, "2026-03-04T00:00:00.000+0000", "The answer, later."),
      ],
    },
  ],
  [
    "/rest/api/2/issue/ACM-1/remotelink",
    [
      {
        id: 500,
        object: { url: `${SITE}/wiki/pages/viewpage.action?pageId=26001404` },
      },
      {
        id: 501,
        object: { url: "https://github.com/acme/server/issues/1" },
      },
    ],
  ],
  [
    "/wiki/rest/api/space/ENG",
    { key: "ENG", name: "Engineering", homepage: null, description: null },
  ],
  [
    "/wiki/rest/api/content/26001404",
    page("999", design, created, created, 1, "<p>The type is in the key.</p>"),
  ],
  [
    "/wiki/rest/api/content?",
    {
      size: 2,
      _links: {},
      results: [
        page(
          "26001404",
          "A new title",
          created,
          "2026-03-07T00:00:00.000Z",
          2,
          "<p>The answer from after T.</p>",
        ),
        page(
          "327",
          "Later",
          "2026-03-08T00:00:00.000Z",
          "2026-03-08T00:00:00.000Z",
          1,
          "<p>Later.</p>",
        ),
      ],
    },
  ],
]

/** Python that answers for the network, and keeps the host and the login of each request. */
const NETWORK = `
import io, json, os, sys, urllib.parse, urllib.request, urllib.response, email.message
routes = json.load(open(os.environ["ROUTES"]))
class Network(urllib.request.HTTPSHandler):
    def https_open(self, request):
        url = urllib.parse.urlsplit(request.full_url)
        with open(os.environ["ROUTES"] + ".log", "a") as log:
            log.write(json.dumps([url.hostname, url.path, request.get_header("Authorization")]) + "\\n")
        query = urllib.parse.parse_qs(url.query)
        path = url.path + "?" + (f"nextPageToken={query['nextPageToken'][0]}" if "nextPageToken" in query else "")
        headers, body = email.message.Message(), next((body for start, body in routes if path.startswith(start)), None)
        if isinstance(body, str):
            headers["Location"] = body
        code = 404 if body is None else 302 if isinstance(body, str) else 200
        answer = urllib.response.addinfourl(io.BytesIO(json.dumps(body).encode()), headers, request.full_url, code)
        answer.msg = "fake"
        return answer
urllib.request.install_opener(urllib.request.build_opener(Network))
`

function python(script: string, env: Record<string, string> = {}) {
  const done = spawnSync("python3", ["-c", NETWORK + script], {
    cwd: RUNNER,
    env: {
      PATH: `${join(home, "bin")}:${process.env.PATH}`,
      HOME: home,
      ROUTES: join(home, "routes.json"),
      ...env,
    },
    encoding: "utf8",
  })
  if (done.status !== 0) throw new Error(`${done.stdout}${done.stderr}`)
  return done.stdout
}
const org = (stage: string, ...more: string[]) =>
  python(`
import org
sys.argv = ["org.py", ${[stage, ...more].map((arg) => JSON.stringify(arg)).join(", ")}]
sys.exit(org.main())
`)

const read = (...path: string[]) =>
  JSON.parse(readFileSync(join(root, ...path), "utf8"))

/** One list of the repository `server`, as the pull of GitHub leaves it. */
function github(kind: "issues" | "pulls", nodes: unknown[]) {
  const folder = join(root, "raw/github/acme/server", kind)
  mkdirSync(folder, { recursive: true })
  writeFileSync(
    join(folder, "0000.json"),
    JSON.stringify({ pageInfo: { hasNextPage: false }, nodes }),
  )
  writeFileSync(join(folder, "done.json"), JSON.stringify({ pages: 1 }))
}
const node = (
  kind: "issues" | "pull",
  number: number,
  createdAt: string,
  body: string,
) => ({
  databaseId: number,
  number,
  title: `Title ${number}`,
  body,
  state: "OPEN",
  createdAt,
  updatedAt: createdAt,
  closedAt: null,
  lastEditedAt: null,
  url: `https://github.com/acme/server/${kind}/${number}`,
  author: { login: "ann", __typename: "User" },
  labels: { nodes: [] },
  assignees: { nodes: [] },
  comments: { totalCount: 0, nodes: [] },
  stateReason: null,
  closedByPullRequestsReferences: { nodes: [] },
})

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "orgbench-atlassian-"))
  root = join(home, ".cache/ctxpipe-bench/orgs/acme")
  mkdirSync(join(home, "bin"))
  writeFileSync(
    join(home, "bin/gh"),
    `#!/bin/sh
case "$*" in
  "auth token") echo no-token ;;
  *commits*) echo '[{"sha":"${"a".repeat(40)}"}]' ;;
  *) echo '{"default_branch":"main"}' ;;
esac
`,
  )
  chmodSync(join(home, "bin/gh"), 0o755)
  writeFileSync(join(home, "routes.json"), JSON.stringify(routes))
  github("issues", [
    node("issues", 1, "2025-10-04T00:00:00Z", "The cache, as ACM-1 says."),
  ])
  github("pulls", [
    // It fixes the Jira issue that asks the same question.
    node("pull", 12, "2026-03-12T00:00:00Z", "ACM-10: after ACM-1 and ACM-2."),
  ])
  writeFileSync(
    join(root, "org.json"),
    JSON.stringify({
      owner: "acme",
      repos: ["server"],
      private: false,
      t: T,
      since: "2025-09-01",
      records: 5,
      atlassian: { site: SITE, jira: ["ACM"], confluence: ["ENG"] },
    }),
  )
  org("freeze", "--org", "acme", "--confirmed")
  org("mine", "--org", "acme", "--drafts", "5")
})

afterAll(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

describe("orgbench org freeze with Jira and Confluence Cloud", () => {
  it("keeps each Jira issue as it was at T", () => {
    const { fields, remotelinks, changelog } = read(
      "store/jira/issues/ACM/ACM-1.json",
    )
    expect(fields).toMatchObject({
      description: "The cache is slow.",
      status: { name: "To Do" },
      parent: null,
      customfield_1: null,
      subtasks: [],
    })
    expect(fields.comment.comments.map((c: { id: string }) => c.id)).toEqual([
      "1",
    ])
    // The link to the page came after T.
    expect(remotelinks.map((link: { id: number }) => link.id)).toEqual([501])
    expect(changelog.histories).toHaveLength(1)
    // Not the issues from after T, and not the one with another key at T.
    for (const number of [3, 4, 10, 11])
      expect(
        existsSync(join(root, `store/jira/issues/ACM/ACM-${number}.json`)),
      ).toBe(false)
  })

  it("keeps each page in its version at T, and no page from after T", () => {
    expect(read("store/confluence/pages/26001404.json")).toMatchObject({
      id: "26001404",
      title: design,
      ancestors: [],
      body: { storage: { value: "<p>The type is in the key.</p>" } },
    })
    expect(existsSync(join(root, "store/confluence/pages/327.json"))).toBe(
      false,
    )
  })

  it("gives the people no email address", () => {
    const text = JSON.stringify(read("store/jira/issues/ACM/ACM-1.json"))
    expect(text).toContain('"displayName":"Ann"')
    expect(text).not.toContain("ann@acme.test")
  })

  it("gives the arm tools the Atlassian MCP server with the services that the store holds", () => {
    const script = `
import run, pathlib, shutil
from types import SimpleNamespace
config = json.loads((run.BENCH / "arms.json").read_text())
twin = run.corpus.load_twin("acme")
task = run.BENCH.parent / "tasks" / "zulip-v2" / "zulip-t5-zulip-terminal-1663"
args = SimpleNamespace(out=pathlib.Path("/runs/x"), run_total_usd=None)
job = run.job_config(args, config, twin, "tools", config["arms"]["tools"], config["models"]["sonnet"], task, "r1", pathlib.Path("/corpus/view"))
urls = lambda: [run.harbor_env(args, config, twin, config["arms"]["tools"], config["models"]["sonnet"], "r1", None)[f"STORE_TWIN_{name}_URL"] for name in ("JIRA", "CONFLUENCE")]
both = urls()
twin["store"] = os.environ["HOME"] + "/jira-only"
shutil.copytree(os.environ["HOME"] + "/.cache/ctxpipe-bench/orgs/acme/store/jira", twin["store"] + "/jira")
shutil.copy(os.environ["HOME"] + "/.cache/ctxpipe-bench/orgs/acme/store/manifest.json", twin["store"])
print(json.dumps([[s["name"] for s in job["agents"][0]["mcp_servers"]], both, urls()]))`
    expect(
      JSON.parse(
        python(script, {
          ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
          ANTHROPIC_AUTH_TOKEN: "no-key",
        }),
      ),
    ).toEqual([
      ["github", "atlassian"],
      ["http://localhost/jira", "http://localhost/confluence"],
      ["http://localhost/jira", ""],
    ])
  })
})

describe("orgbench org mine with Jira and Confluence Cloud", () => {
  it("makes a question of a Jira issue of a person, with its trail through Jira and the wiki", () => {
    const { candidates } = read("candidates.json")
    // Not the issue of an app, and not the pull request that fixes ACM-10.
    expect(candidates.map(({ id }: { id: string }) => id)).toEqual([
      "acme-t5-jira-acm-10",
    ])
    expect(
      candidates[0].evidence.map((e: { url: string; kind: string }) => [
        e.kind,
        e.url,
      ]),
    ).toEqual([
      ["jira", `${SITE}/browse/ACM-1`],
      ["jira", `${SITE}/browse/ACM-2`],
      ["issues", "https://github.com/acme/server/issues/1"],
      // The short URL of the page, with the two characters of its own base64.
      ["wiki", `${SITE}/wiki/pages/viewpage.action?pageId=26001404`],
    ])
    expect(JSON.stringify(candidates)).not.toContain("The answer")
  })

  it("scores a citation in the form of each arm", async () => {
    vi.stubEnv("HOME", home)
    const twin = await loadTwin("acme")
    const [candidate] = read("candidates.json").candidates
    const gold = goldFile(twin, {
      ...candidate,
      goldContext: candidate.gold.records,
      claims: [],
      reference: "",
    })
    const file = join(home, "gold.json")
    writeFileSync(file, JSON.stringify(gold))
    const [first, second, issue, wiki] = candidate.gold.records
    const citation = (answer: string) => {
      writeFileSync(join(home, "answer.md"), answer)
      return JSON.parse(
        execFileSync(
          "python3",
          [join(RUNNER, "grade.py"), file, "--answer", join(home, "answer.md")],
          { encoding: "utf8" },
        ),
      ).citation
    }
    const server = "https://github.com/acme/server/issues/1"
    expect([
      // The arm tools: the URLs of the snapshot, or the keys.
      citation(
        `http://localhost/jira/browse/ACM-1, ACM-2, ${server}, http://localhost/confluence/spaces/ENG/pages/26001404/Slug`,
      ),
      // The arm ctx: the paths and the URLs of the mirror.
      citation(`${first} ${second} ${issue} ${wiki}`),
      citation(
        `https://linear.app/acme/issue/ACM-1 https://linear.app/acme/issue/ACM-2 ${server} ${SITE}/wiki/pages/viewpage.action?pageId=26001404`,
      ),
      citation(`${server} ACM-1`),
    ]).toEqual([1, 1, 1, 0.5])
    // The judge sees one form.
    const url = (text: string) =>
      twin.urls.reduce(
        (out, [pattern, to]) => out.replace(new RegExp(pattern, "g"), to),
        text,
      )
    expect(url(`/app/org/${first}`)).toBe(`${SITE}/browse/ACM-1`)
    expect(url("http://localhost/jira/browse/ACM-1")).toBe(
      `${SITE}/browse/ACM-1`,
    )
    expect(url(wiki)).toBe(`${SITE}/wiki/pages/viewpage.action?pageId=26001404`)
  })

  it("mines nothing when assess changed the projects after the last freeze", () => {
    const file = join(root, "org.json")
    const before = readFileSync(file, "utf8")
    writeFileSync(file, before.replace('["ENG"]', "[]"))
    expect(() => org("mine", "--org", "acme")).toThrow(
      "run `orgbench org freeze` first",
    )
    writeFileSync(file, before)
  })

  it("does not mix the pull of two sites", () => {
    const file = join(root, "org.json")
    const before = readFileSync(file, "utf8")
    writeFileSync(file, before.replace(SITE, "https://other.atlassian.net"))
    expect(() => org("freeze", "--org", "acme", "--confirmed")).toThrow(
      `holds the pull of ${SITE}`,
    )
    writeFileSync(file, before)
  })
})

describe("the login of the Atlassian site", () => {
  it("goes to the site, and not to the target of a redirect", () => {
    const file = join(home, "redirect.json")
    writeFileSync(
      file,
      JSON.stringify([
        ["/rest/api/2/field", "https://elsewhere.test/page"],
        ["/page", []],
      ]),
    )
    const script = `
from atlassian_pull import Site
Site("${SITE}", {"ATLASSIAN_EMAIL": "ann@acme.test", "ATLASSIAN_API_TOKEN": "not-a-token"}).get("/rest/api/2/field")
print(open(os.environ["ROUTES"] + ".log").read())`
    const requests = python(script, { ROUTES: file })
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(requests).toEqual([
      [
        "acme.atlassian.net",
        "/rest/api/2/field",
        `Basic ${Buffer.from("ann@acme.test:not-a-token").toString("base64")}`,
      ],
      ["elsewhere.test", "/page", null],
    ])
  })

  it("goes to no host that is not an Atlassian Cloud site", () => {
    expect(() =>
      python(`
from atlassian_pull import Site
Site("https://acme.atlassian.net.evil.test", {})`),
    ).toThrow("is not an Atlassian Cloud site")
  })
})
