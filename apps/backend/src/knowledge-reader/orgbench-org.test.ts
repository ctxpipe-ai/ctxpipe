import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { loadTwin, RUNNER } from "../../../../packages/orgbench/src/twin.ts"

/*
 * OrgBench on the org of a user (CTX-2118): the stages `freeze` and `mine` of
 * org.py through their command, on the GitHub pages of a made-up org. Only
 * the environment is fake: the home folder is a temporary folder that holds
 * the pages (so no stage calls the network), and `gh` gives the login and the
 * commit of each repository at T.
 */

const T = "2026-03-01T00:00:00Z"
let home: string
let root: string
let output: string

const person = (login: string, type = "User") => ({ login, __typename: type })

/** The fields that an issue and a pull request have in the GraphQL pages. */
function item(
  repo: string,
  kind: "issues" | "pull",
  number: number,
  createdAt: string,
  body: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id: `node-${repo}-${number}`,
    databaseId: number,
    number,
    title: `Title ${number} of ${repo}`,
    body,
    state: "OPEN",
    createdAt,
    updatedAt: createdAt,
    closedAt: null,
    lastEditedAt: null,
    url: `https://github.com/acme/${repo}/${kind}/${number}`,
    author: person("ann"),
    labels: { nodes: [] },
    assignees: { nodes: [] },
    comments: { totalCount: 0, nodes: [] },
    ...(kind === "issues"
      ? {
          stateReason: null,
          closedByPullRequestsReferences: { nodes: [] },
        }
      : {
          merged: false,
          mergedAt: null,
          isDraft: false,
          baseRefName: "main",
          baseRefOid: "1".repeat(40),
          headRefName: "fix",
          headRefOid: "2".repeat(40),
          reviewRequests: { nodes: [] },
          reviews: { totalCount: 0, nodes: [] },
          files: { totalCount: 0, nodes: [] },
          closingIssuesReferences: { nodes: [] },
        }),
    ...extra,
  }
}

const comment = (id: number, createdAt: string, body: string) => ({
  databaseId: id,
  author: person("bob"),
  body,
  createdAt,
  updatedAt: createdAt,
  lastEditedAt: null,
  url: `https://github.com/acme/server/issues/1#issuecomment-${id}`,
})

/** The pages of one list of one repository, as the pull step leaves them. */
function pages(repo: string, kind: "issues" | "pulls", nodes: unknown[]) {
  const folder = join(root, "raw/github/acme", repo, kind)
  mkdirSync(folder, { recursive: true })
  writeFileSync(
    join(folder, "0000.json"),
    JSON.stringify({ pageInfo: { hasNextPage: false }, nodes }),
  )
  writeFileSync(join(folder, "done.json"), JSON.stringify({ pages: 1 }))
}

const org = (stage: string, ...more: string[]) =>
  execFileSync("python3", [join(RUNNER, "org.py"), stage, ...more], {
    env: {
      PATH: `${join(home, "bin")}:${process.env.PATH}`,
      HOME: home,
      // A call of the network would fail.
      https_proxy: "http://127.0.0.1:9",
    },
    encoding: "utf8",
    stdio: "pipe",
  })

const read = (...path: string[]) => readFileSync(join(root, ...path), "utf8")

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "orgbench-org-"))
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
  // The creation time of each volume of the bench stack.
  writeFileSync(join(home, "bin/docker"), "#!/bin/sh\necho day\n")
  chmodSync(join(home, "bin/docker"), 0o755)

  pages("server", "issues", [
    item(
      "server",
      "issues",
      10,
      "2026-03-10T00:00:00Z",
      "The cache of #2 drops entries. Write to ann@acme.test. <!-- like #1 -->",
      {
        author: person("bob"),
        comments: {
          totalCount: 1,
          nodes: [comment(90, "2026-03-11T00:00:00Z", "See also client#3.")],
        },
      },
    ),
    // The same trail as issue 10.
    item(
      "server",
      "issues",
      9,
      "2026-03-09T00:00:00Z",
      "Since #2 and client#3, the cache is empty.",
    ),
    item("server", "issues", 12, "2026-03-12T00:00:00Z", "Bump #2, client#3.", {
      author: person("update-bot", "Bot"),
    }),
    // Open at T: its close and its second comment came after T.
    item("server", "issues", 1, "2025-10-01T00:00:00Z", "The cache is slow.", {
      state: "CLOSED",
      stateReason: "COMPLETED",
      closedAt: "2026-03-05T00:00:00Z",
      updatedAt: "2026-03-05T00:00:00Z",
      comments: {
        totalCount: 2,
        nodes: [
          comment(91, "2025-10-02T00:00:00Z", "Key it on the type."),
          comment(92, "2026-03-04T00:00:00Z", "The answer from after T."),
        ],
      },
    }),
  ])
  mkdirSync(join(root, "raw/github/acme/server/timeline"))
  writeFileSync(
    join(root, "raw/github/acme/server/timeline/1.json"),
    JSON.stringify({
      after: {
        nodes: [
          { __typename: "ClosedEvent", createdAt: "2026-03-05T00:00:00Z" },
        ],
      },
      closes: { nodes: [] },
    }),
  )
  pages("server", "pulls", [
    item("server", "pull", 11, "2026-03-13T00:00:00Z", "Fixes #10 after #2."),
    item("server", "pull", 2, "2025-10-05T00:00:00Z", "Fixes #1.", {
      state: "MERGED",
      merged: true,
      mergedAt: "2025-10-06T00:00:00Z",
      closedAt: "2025-10-06T00:00:00Z",
    }),
    // The mirror of ctxpipe holds no open pull request, so it is never gold.
    item("server", "pull", 5, "2025-10-07T00:00:00Z", "Open at T."),
  ])
  pages("client", "issues", [
    item("client", "issues", 4, "2026-03-14T00:00:00Z", "Only acme/client#3."),
    item("client", "issues", 3, "2025-11-01T00:00:00Z", "The client cache."),
  ])
  pages("client", "pulls", [])
  writeFileSync(
    join(root, "org.json"),
    JSON.stringify({
      owner: "acme",
      repos: ["server", "client"],
      private: false,
      t: T,
      since: "2025-09-01",
      records: 3,
    }),
  )
  // The agent that runs the stages did not ask the user for the org.
  expect(() => org("freeze", "--org", "acme")).toThrow()
  expect(existsSync(join(root, "store"))).toBe(false)
  org("freeze", "--org", "acme", "--confirmed")
  output = org("mine", "--org", "acme", "--drafts", "5")
})

afterAll(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

describe("orgbench org freeze", () => {
  it("keeps each record as it was at T, and no record from after T", () => {
    const issue = JSON.parse(read("store/github/acme/server/1.json"))
    expect(issue.issue).toMatchObject({ state: "open", closed_at: null })
    expect(issue.comments.map((c: { id: number }) => c.id)).toEqual([91])
    expect(existsSync(join(root, "store/github/acme/server/10.json"))).toBe(
      false,
    )
    const refs = JSON.parse(read("refs.json")) as Record<string, string>
    expect(Object.keys(refs).sort()).toEqual([
      "github:acme/client#3",
      "github:acme/server#1",
      "github:acme/server#2",
    ])
  })

  it("serves the context repository from one pack, and its trees without the blobs", () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { encoding: "utf8", stdio: "pipe" })
    const served = join(
      home,
      ".cache/ctxpipe-bench/stack/git/orgbench-acme-context.git",
    )
    const counts = git("-C", served, "count-objects", "-v").split("\n")
    expect(counts).toContain("count: 0")
    expect(counts).toContain("packs: 1")
    const trees = join(home, "trees.git")
    git("clone", "--bare", "--filter=blob:none", `file://${served}`, trees)
    // `?` is the mark of an object that the clone does not have.
    expect(
      git("-C", trees, "rev-list", "--objects", "--missing=print", "HEAD"),
    ).toMatch(/^\?/m)
  })

  it("writes a twin that the steps of the task set read, with each task in dev", async () => {
    vi.stubEnv("HOME", home)
    await expect(loadTwin("acme")).resolves.toMatchObject({
      owner: "acme",
      repos: ["server", "client"],
      snapshotDay: "2026-03-01",
      oneSplit: true,
      drafts: { T5: 5 },
    })
  })

  it("gives the arm tools the GitHub MCP server only, because the org has no Jira and no Confluence", () => {
    const script = `import json, run
from pathlib import Path
from types import SimpleNamespace
config = json.loads((run.BENCH / "arms.json").read_text())
twin = run.corpus.load_twin("acme")
task = run.BENCH.parent / "tasks" / "zulip-v2" / "zulip-t5-zulip-terminal-1663"
job = run.job_config(SimpleNamespace(out=Path("/runs/x")), config, twin, "tools", config["arms"]["tools"], config["models"]["sonnet"], task, "r1", Path("/corpus/view"))
print(json.dumps([s["name"] for s in job["agents"][0]["mcp_servers"]]))`
    const servers = execFileSync("python3", ["-c", script], {
      cwd: RUNNER,
      env: { PATH: process.env.PATH, HOME: home },
      encoding: "utf8",
    })
    expect(JSON.parse(servers)).toEqual(["github"])
  })
})

describe("orgbench org mine", () => {
  it("makes a question of an issue of a person after T with its decision trail from before T", () => {
    const { candidates } = JSON.parse(read("candidates.json")) as {
      candidates: {
        id: string
        text: string
        events: string[]
        gold: { records: string[] }
      }[]
    }
    // Not the issue of a bot, the pull request that fixes the same issue, the
    // issue with the same trail, or the issue with a trail of one record.
    expect(candidates.map(({ id }) => id)).toEqual(["acme-t5-server-10"])
    const [candidate] = candidates
    expect(candidate?.events).toEqual([
      "https://github.com/acme/server/issues/10",
    ])
    // The pull request of the body, the issue of the comment, then one more
    // hop: the issue that the pull request names.
    expect(
      candidate?.gold.records.map((path) => path.replace(/--.*/, "")),
    ).toEqual([
      "github/pulls/acme/server/2",
      "github/issues/acme/client/3.md",
      "github/issues/acme/server/1.md",
    ])
    expect(candidate?.text).toContain("See also client#3.")
    expect(candidate?.text).not.toMatch(/ann@|like #1/)
    expect(output).toContain("1 have a decision trail")
  })
})

describe("the stages after mine", () => {
  const fails = (...args: [string, ...string[]]) => {
    try {
      org(...args)
    } catch (error) {
      return String((error as { stderr: string }).stderr)
    }
    throw new Error(`${args[0]} did not fail`)
  }

  it("keeps the tasks and the runs of the same candidates, and moves them away for a new set", () => {
    mkdirSync(join(root, "tasks/a-task"), { recursive: true })
    mkdirSync(join(root, "runs/main"), { recursive: true })
    org("mine", "--org", "acme", "--drafts", "5")
    expect(existsSync(join(root, "tasks/a-task"))).toBe(true)
    // A larger set: the old tasks would hide its new drafts.
    org("mine", "--org", "acme", "--drafts", "50")
    expect(existsSync(join(root, "tasks"))).toBe(false)
    expect(existsSync(join(root, "runs"))).toBe(false)
    const [moved = ""] = readdirSync(join(root, "earlier"))
    expect(readdirSync(join(root, "earlier", moved)).sort()).toEqual([
      "runs",
      "tasks",
    ])
  })

  it("mines nothing when assess changed T after the last freeze", () => {
    const file = join(root, "org.json")
    const before = readFileSync(file, "utf8")
    writeFileSync(file, before.replace(T, "2025-12-01T00:00:00Z"))
    expect(fails("mine", "--org", "acme")).toContain(
      "run `orgbench org freeze` first",
    )
    writeFileSync(file, before)
  })

  it("starts no full run before a dry run passed, also when a dry run left records", () => {
    mkdirSync(join(root, "runs/main"), { recursive: true })
    writeFileSync(join(root, "runs/main/runs.jsonl"), "")
    mkdirSync(join(root, "tasks/a-task"), { recursive: true })
    writeFileSync(join(root, "tasks/a-task/task.toml"), "")
    expect(fails("run", "--org", "acme", "--cap-usd", "5")).toContain(
      "no dry run passed",
    )
  })

  it("takes the ingest from the size of the records less what it paid, and starts no dry run with a cap below it", () => {
    // 100 MB of text, at $0.05 for each MB.
    const long = join(root, "context/long.md")
    writeFileSync(long, "")
    truncateSync(long, 100e6)
    expect(org("mine", "--org", "acme", "--drafts", "50")).toContain(
      "$5.00 to ingest",
    )
    const { workspaceSha } = JSON.parse(read("twin.json"))
    const state = join(home, ".cache/ctxpipe-bench/stack")
    const attempt = join(state, "hydrate/acme-1")
    const target = `acme local/orgbench-acme-context ${workspaceSha} day day`
    mkdirSync(attempt, { recursive: true })
    writeFileSync(join(attempt, "target"), target)
    writeFileSync(join(attempt, "hydrate.json"), '{"spentUsd":2}')
    const stopped = fails("dry-run", "--org", "acme", "--cap-usd", "3")
    expect(stopped).toContain("this call spent nothing")
    expect(stopped).toContain("needs about $3.00")
    expect(stopped).toContain("a cap of $5.10")
    // The ingest ended, with the projection of this checkout.
    const checkout = join(RUNNER, "../../..")
    const plane = execFileSync(
      join(checkout, "apps/backend/evals/bench/stack.sh"),
      ["plane", checkout],
      { encoding: "utf8" },
    )
    const ended = (plane: string) =>
      writeFileSync(
        join(state, "state"),
        `hydrated_orgbench-acme=${target}\nplane_orgbench-acme=${plane}\n`,
      )
    ended(plane.trim())
    expect(org("mine", "--org", "acme", "--drafts", "50")).toContain(
      "$0.00 to ingest",
    )
    // Another projection ingests all the records again.
    ended("1_another")
    expect(org("mine", "--org", "acme", "--drafts", "50")).toContain(
      "$5.00 to ingest",
    )
  })

  it("builds the code index image in a builder of its own, and removes it also when the build fails", () => {
    const bin = join(home, "docker-bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/sh
echo "$*" >>"${home}/docker-calls"
[ "$2" != build ] && [ "$2" != inspect ]
`,
    )
    chmodSync(join(bin, "docker"), 0o755)
    const result = spawnSync(
      "python3",
      ["-c", 'import org\norg.build_codesearch("an-image")'],
      {
        cwd: RUNNER,
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: home },
        encoding: "utf8",
      },
    )
    expect(result.stderr).toContain("the build of the code index image failed")
    expect(
      readFileSync(join(home, "docker-calls"), "utf8").trim().split("\n"),
    ).toEqual([
      "image inspect an-image",
      "buildx create --name orgbench --driver docker-container",
      "buildx build --builder orgbench --load -f apps/codesearch/Dockerfile -t an-image -",
      "buildx rm orgbench",
    ])
  })

  it("builds the code index image of a commit from the files of that commit", () => {
    const bin = join(home, "commit-bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/sh
[ "$2" = build ] && echo "$*" && tar -t
[ "$2" != inspect ]
`,
    )
    chmodSync(join(bin, "docker"), 0o755)
    const out = execFileSync(
      "python3",
      ["-c", 'import org\norg.build_codesearch("an-image", "HEAD")'],
      {
        cwd: RUNNER,
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: home },
        encoding: "utf8",
        maxBuffer: 64e6,
      },
    ).split("\n")
    expect(out.some((line) => line.endsWith("-t an-image -"))).toBe(true)
    expect(out).toContain("apps/codesearch/Dockerfile")
  })

  it("runs no task of an earlier store after a new freeze", () => {
    writeFileSync(join(root, "runs/main/dry-run.json"), "{}")
    org("freeze", "--org", "acme", "--confirmed")
    for (const stage of ["dry-run", "run"])
      expect(fails(stage, "--org", "acme", "--cap-usd", "5")).toContain(
        "run `orgbench org mine` first",
      )
  })

  it("counts a stage as complete only with a valid run of each arm, task and trial", () => {
    const script = `import json, org
run = lambda arm, trial, **more: {"arm": arm, "task": "t", "trial": trial, "valid": True, "errorClass": None, **more}
full = [run("ctx", 1), run("ctx", 2), run("oracle", 1)]
check = lambda runs: org.complete(dict(enumerate(runs)), "ctx,oracle", 2, ["t"])
print(json.dumps([check(full), check(full[:2]), check([*full[:1], run("ctx", 2, valid=False), full[2]]), check([*full[:1], run("ctx", 2, errorClass="infra"), full[2]])]))`
    const out = execFileSync("python3", ["-c", script], {
      cwd: RUNNER,
      env: { PATH: process.env.PATH, HOME: home },
      encoding: "utf8",
    })
    // The arm oracle has one trial in arms.json.
    expect(JSON.parse(out)).toEqual([true, false, false, false])
  })

  it("starts nothing while another org runs on the host", () => {
    const script = `import fcntl, org
org.STACK_STATE.mkdir(parents=True)
other = (org.STACK_STATE / "org.lock").open("w")
fcntl.flock(other, fcntl.LOCK_EX)
org.main_batch(None, 1, 5)`
    const result = spawnSync("python3", ["-c", script], {
      cwd: RUNNER,
      env: { PATH: process.env.PATH, HOME: join(home, "busy") },
      encoding: "utf8",
    })
    expect(result.stderr).toContain("one org runs at a time")
  })

  it("fails a dry run when the server of an arm failed, or when an agent did not call its tools", () => {
    const script = `import json, org
from pathlib import Path
root = Path("${join(home, "dry")}")
(root / "runs/main").mkdir(parents=True)
def check(**change):
    runs = {arm: {"ownServiceErrors": 0, "mcpCalls": 3, "sources": {}} for arm in ("checkout", "tools", "ctx", "oracle")}
    runs["checkout"]["mcpCalls"] = runs["oracle"]["mcpCalls"] = 0
    runs["ctx"].update(change)
    try:
        org.check_dry_run(root, runs, "a-task")
    except SystemExit as stop:
        return str(stop)
print(json.dumps([check(), check(mcpCalls=0), (root / "runs/main").exists(), check(ownServiceErrors=2), (root / "runs/main").exists()]))`
    const out = execFileSync("python3", ["-c", script], {
      cwd: RUNNER,
      env: { PATH: process.env.PATH, HOME: home },
      encoding: "utf8",
    })
    const [works, idle, kept, broken, stays] = JSON.parse(out)
    expect(works).toBeNull()
    expect(broken).toContain('failed calls: {"ctx": 2}')
    // The zero of a server that did not work is no result of the arm.
    expect([kept, stays]).toEqual([true, false])
    expect(idle).toContain("the agent of ctx did not call its tools")
  })

  it("reads each page of a REST list of reviews, which have an id and no url", () => {
    const script = `import json, flink_pull
pages = [[{"id": n, "html_url": "x"} for n in range(100)], [{"id": 100, "html_url": "x"}]]
flink_pull.get_json = lambda url, **more: pages[int(url.rsplit("=", 1)[1]) - 1]
print(len(flink_pull.rest_list("no-token", "/repos/acme/server/pulls/2/reviews")))`
    const out = execFileSync("python3", ["-c", script], {
      cwd: RUNNER,
      env: { PATH: process.env.PATH, HOME: home },
      encoding: "utf8",
    })
    expect(out.trim()).toBe("101")
  })

  it("stops a pull whose list does not end", () => {
    const script = `import flink_pull
page = {"nodes": [{"createdAt": "2026-01-01T00:00:00Z"}], "pageInfo": {"hasNextPage": True, "endCursor": "same"}}
flink_pull.gh_token = lambda: "no-token"
flink_pull.graphql = lambda token, query, variables: {"repository": {"pullRequests": page, "issues": page}}
from pathlib import Path
flink_pull.pull_github(Path("${join(home, "loop")}"), "acme", ["server"], "2025-01-01")`
    const result = spawnSync("python3", ["-c", script], {
      cwd: RUNNER,
      env: { PATH: process.env.PATH, HOME: home },
      encoding: "utf8",
      timeout: 20_000,
    })
    expect(result.stderr).toContain("the list does not end (cursor same")
  })
})
