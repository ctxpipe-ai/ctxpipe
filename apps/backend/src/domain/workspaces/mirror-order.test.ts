import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, expect, it } from "vitest"

import { orderMirrorChange } from "./mirror-order.js"

const GITHUB = {
  provider: "github" as const,
  gitUrl: "https://github.com/fixture/source-app",
}
const PULL = "github/pulls/fixture/source-app/7--70.md"
const ISSUE = "github/issues/fixture/source-app/8.md"

/** A complete render of a GitHub mirror file at one provider version. */
const render = (updatedAt: string, text: string, stamp = "sources/a.md") =>
  `---\nsource: github\ntype: pull_request\nsources: [${stamp}]\nupdatedAt: ${updatedAt}\n---\n\n# Title\n\n${text}\n`
const OLD = render("2026-03-02T00:00:00.000Z", "Old.")
const NEW = render("2026-03-04T00:00:00.000Z", "New.")
/** A merge with no model answer left the two update times in conflict. */
const CONFLICT = (inside: string) =>
  `<<<<<<< default branch\n${inside}\n=======\n${inside}\n>>>>>>> ctxpipe write (the merge model gave no answer; keep the correct lines and remove these markers)`
const MARKERS = OLD.replace(
  "updatedAt: 2026-03-02T00:00:00.000Z",
  CONFLICT("updatedAt: 2026-03-02T00:00:00.000Z"),
)
const NO_TIME = "# Title\n\nA person removed the front matter.\n"
/** A conflict that a person pasted into a pull request, with our labels. */
const AUTHORED_BLOCK = CONFLICT("text")

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true })
})

/**
 * A repository with a base commit and a tip commit on top of it, under the
 * Workspace root folder `root`. `null` is no file at the path.
 */
function repository(
  base: Record<string, string | null>,
  tip: Record<string, string | null>,
  root = "",
) {
  const directory = mkdtempSync(join(tmpdir(), "mirror-order-"))
  directories.push(directory)
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  const commit = (files: Record<string, string | null>) => {
    for (const [path, content] of Object.entries(files)) {
      const full = join(directory, root, path)
      if (content === null) rmSync(full, { force: true })
      else {
        mkdirSync(dirname(full), { recursive: true })
        writeFileSync(full, content)
      }
    }
    writeFileSync(join(directory, "README.md"), `${Math.random()}\n`)
    git("add", "-A")
    // A CI runner has no Git identity: the fixture gives its own.
    git(
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "-q",
      "-m",
      "fixture",
    )
    return git("rev-parse", "HEAD")
  }
  const baseSha = commit(base)
  const tipSha = commit(tip)
  return { directory, root, base: baseSha, tip: tipSha }
}

it.each([
  ["a newer render replaces an older file", OLD, OLD, NEW, "write"],
  ["an older render keeps the newer file", OLD, NEW, OLD, "keep"],
  [
    "a newer render replaces a file that another writer changed",
    OLD,
    render("2026-03-03T00:00:00.000Z", "Between."),
    NEW,
    "write",
  ],
  [
    "a restamp of the same version replaces an unchanged file",
    NEW,
    NEW,
    render("2026-03-04T00:00:00.000Z", "New.", "sources/b.md"),
    "write",
  ],
  [
    "a render of the same version keeps a file that another writer changed",
    OLD,
    NEW,
    render("2026-03-04T00:00:00.000Z", "Other render of the same version."),
    "keep",
  ],
  [
    "a complete render repairs an unchanged marker file",
    MARKERS,
    MARKERS,
    NEW,
    "write",
  ],
  [
    "a complete render repairs an unchanged file with no time",
    NO_TIME,
    NO_TIME,
    NEW,
    "write",
  ],
  [
    "a marker file that another writer wrote stops the write",
    OLD,
    MARKERS,
    NEW,
    "stop",
  ],
  [
    "an incomplete render never replaces a complete file",
    NEW,
    NEW,
    NO_TIME,
    "stop",
  ],
  [
    "a restamp of an unchanged incomplete file lands",
    MARKERS,
    MARKERS,
    MARKERS.replace("sources/a.md", "sources/b.md"),
    "write",
  ],
  ["a new item is written", null, null, NEW, "write"],
  ["a new item is written also with no time", null, null, NO_TIME, "write"],
  [
    "a conflict block that a person wrote on GitHub is text, not damage",
    OLD,
    OLD,
    render("2026-03-04T00:00:00.000Z", AUTHORED_BLOCK),
    "write",
  ],
  [
    "a newer file with an authored conflict block keeps its time",
    OLD,
    render("2026-03-04T00:00:00.000Z", AUTHORED_BLOCK),
    OLD,
    "keep",
  ],
  ["a file that another writer removed stays removed", OLD, null, NEW, "keep"],
  [
    "a file that another writer created first is compared by time",
    null,
    NEW,
    OLD,
    "keep",
  ],
] as const)("%s", async (_case, base, tip, incoming, outcome) => {
  for (const root of ["", "workspace"]) {
    const git = repository({ [PULL]: base }, { [PULL]: tip }, root)
    const result = await orderMirrorChange({
      ...git,
      mirror: GITHUB,
      files: [{ path: PULL, content: incoming }],
      deletePaths: [],
    })
    if (outcome === "stop") {
      expect(result).toEqual({
        stopped: expect.stringContaining(
          incoming === NO_TIME
            ? `the new GitHub render of ${PULL} has no update time`
            : `another write changed ${PULL} at the same time`,
        ),
      })
      continue
    }
    expect(result).toEqual({
      files: outcome === "write" ? [{ path: PULL, content: incoming }] : [],
      deletePaths: [],
    })
  }
})

it.each([
  ["deletes an issue file that no other writer changed", NEW, NEW, "delete"],
  ["stops a delete of a file that another writer changed", OLD, NEW, "stop"],
  ["stops a delete of a file that another writer created", null, NEW, "stop"],
  ["changes nothing when the file is already gone", NEW, null, "none"],
] as const)("%s", async (_case, base, tip, outcome) => {
  const git = repository({ [ISSUE]: base }, { [ISSUE]: tip })
  const result = await orderMirrorChange({
    ...git,
    mirror: GITHUB,
    files: [],
    deletePaths: [ISSUE],
  })
  if (outcome === "stop")
    expect(result).toEqual({ stopped: expect.stringContaining(ISSUE) })
  else
    expect(result).toEqual({
      files: [],
      deletePaths: outcome === "delete" ? [ISSUE] : [],
    })
})

it("stops the whole write when one path has no known order", async () => {
  const git = repository(
    { [PULL]: OLD, [ISSUE]: OLD },
    { [PULL]: OLD, [ISSUE]: MARKERS },
  )
  await expect(
    orderMirrorChange({
      ...git,
      mirror: GITHUB,
      files: [
        { path: PULL, content: NEW },
        { path: ISSUE, content: NEW },
      ],
      deletePaths: [],
    }),
  ).resolves.toEqual({ stopped: expect.stringContaining(ISSUE) })
})

const LINEAR = {
  provider: "linear" as const,
  connectionId: "con_fixture",
  sourcesBlobSha: null,
}
const LINEAR_ISSUE = "linear/teams/ENG/issues/fix-the-job--1.md"

// A write of another connector with no known order lands in place of a stop.
it.each([
  ["a newer render replaces an older file", OLD, OLD, NEW, "write"],
  ["an older render keeps the newer file", OLD, NEW, OLD, "keep"],
  [
    "a render of the same version keeps a file that another writer changed",
    OLD,
    NEW,
    render("2026-03-04T00:00:00.000Z", "Other render of the same version."),
    "keep",
  ],
  [
    "an older render replaces a damaged file that another writer left",
    OLD,
    MARKERS,
    OLD,
    "write",
  ],
  [
    "a file with no time replaces the file of another writer",
    NO_TIME,
    `${NO_TIME}Between.\n`,
    `${NO_TIME}Last.\n`,
    "write",
  ],
  [
    "a render with no time replaces a file with a time",
    OLD,
    NEW,
    NO_TIME,
    "write",
  ],
  ["a file that another writer removed stays removed", OLD, null, NEW, "keep"],
] as const)(
  "another connector: %s",
  async (_case, base, tip, incoming, outcome) => {
    const git = repository({ [LINEAR_ISSUE]: base }, { [LINEAR_ISSUE]: tip })
    await expect(
      orderMirrorChange({
        ...git,
        mirror: LINEAR,
        files: [{ path: LINEAR_ISSUE, content: incoming }],
        deletePaths: [],
      }),
    ).resolves.toEqual({
      files:
        outcome === "write" ? [{ path: LINEAR_ISSUE, content: incoming }] : [],
      deletePaths: [],
    })
  },
)

it("another connector: a delete removes a file that another writer changed", async () => {
  const git = repository({ [LINEAR_ISSUE]: OLD }, { [LINEAR_ISSUE]: NEW })
  await expect(
    orderMirrorChange({
      ...git,
      mirror: LINEAR,
      files: [],
      deletePaths: [LINEAR_ISSUE, "linear/teams/ENG/issues/gone--2.md"],
    }),
  ).resolves.toEqual({ files: [], deletePaths: [LINEAR_ISSUE] })
})

it("keeps the later of two Slack captures that end in one millisecond", async () => {
  const path = "slack/channels/C1/threads/2026/03/1.md"
  const thread = (latest: string) =>
    `---\nsource: slack\nlatest: "${latest}"\n---\n\n# Thread\n`
  const [first, second, third] = [
    thread("1772600000.000100"),
    thread("1772600000.000200"),
    thread("1772600000.000300"),
  ] as const
  const git = repository({ [path]: first }, { [path]: second })
  const order = (content: string) =>
    orderMirrorChange({
      ...git,
      mirror: { ...LINEAR, provider: "slack" },
      files: [{ path, content }],
      deletePaths: [],
    })
  await expect(order(first)).resolves.toEqual({ files: [], deletePaths: [] })
  await expect(order(third)).resolves.toEqual({
    files: [{ path, content: third }],
    deletePaths: [],
  })
})
