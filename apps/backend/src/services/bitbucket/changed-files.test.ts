import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest"

import { usePlainGitNetwork } from "../git/plain-git-remote.js"
import { withBitbucketHistory } from "./changed-files.js"

let remote: string
let change: { base: string; head: string }
let restoreNetwork: () => void

const git = (args: string[], input?: string) =>
  execFileSync("git", ["-C", remote, ...args], {
    encoding: "utf8",
    ...(input === undefined ? {} : { input }),
    env: {
      PATH: process.env.PATH,
      GIT_AUTHOR_NAME: "Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    } as unknown as NodeJS.ProcessEnv,
  }).trim()

beforeAll(() => {
  remote = mkdtempSync(join(tmpdir(), "bitbucket-history-"))
  git(["init", "-q", "-b", "main"])
  git(["config", "uploadpack.allowFilter", "true"])
  git(["commit", "-q", "--allow-empty", "-m", "Start"])
  const base = git(["rev-parse", "HEAD"])
  const blob = git(["hash-object", "-w", "--stdin"], "cart")
  git(["update-index", "--add", "--cacheinfo", `100644,${blob},src/cart.ts`])
  // The fetch asks for no file content, so the size is in the commit.
  git(
    ["commit", "-q", "-F", "-"],
    `Add the cart\n\n${randomBytes(3 * 1024 * 1024).toString("base64")}`,
  )
  change = { base, head: git(["rev-parse", "HEAD"]) }
  restoreNetwork = usePlainGitNetwork({
    lookup: async () => [{ address: "104.192.142.24" }],
    gitConfig: [
      [`url.${remote}.insteadOf`, "https://bitbucket.org/acme/web.git"],
      ["protocol.file.allow", "always"],
    ],
  })
})
afterAll(() => {
  restoreNetwork?.()
  if (remote) rmSync(remote, { recursive: true, force: true })
})

/** The paths of the merged one, and of a declined one with the same commits. */
async function read(
  limits?: Parameters<typeof withBitbucketHistory>[0]["limits"],
  head = change.head,
) {
  const { base } = change
  const files: unknown[] = []
  await withBitbucketHistory(
    {
      accessToken: "token-1",
      repository: "acme/web",
      ...(limits ? { limits } : {}),
    },
    async (pathsOf) => {
      files.push(
        await pathsOf({ id: 1, state: "MERGED", base, merge: head }),
        await pathsOf({ id: 2, state: "DECLINED", base, source: head }),
      )
    },
  )
  return files
}
const all = { paths: ["src/cart.ts"], complete: true }
const none = { paths: [], complete: false }

it("gives the paths of a merged and of a declined pull request", async () => {
  expect(await read()).toEqual([all, all])
})

it("gives null for commits that the repository does not have", async () => {
  expect(await read({}, "a".repeat(12))).toEqual([null, null])
})

it("gives null for a declined branch that shares no commit with its target", async () => {
  git(["checkout", "-q", "--orphan", "other"])
  git(["commit", "-q", "--allow-empty", "-m", "Other"])
  const head = git(["rev-parse", "HEAD"])
  const files = await read({}, head)
  git(["checkout", "-q", "-f", "main"])
  git(["branch", "-D", "other"])
  expect(files[1]).toBeNull()
})

it("fails when the compare breaks for another reason, so that a later sync reads the paths", async () => {
  const folder = mkdtempSync(join(tmpdir(), "bitbucket-broken-"))
  onTestFinished(() => {
    vi.unstubAllEnvs()
    rmSync(folder, { recursive: true, force: true })
  })
  vi.stubEnv("TMPDIR", folder)
  const { base, head } = change
  const merged = { id: 1, state: "MERGED", base, merge: head } as const
  await withBitbucketHistory(
    { accessToken: "token-1", repository: "acme/web" },
    async (pathsOf) => {
      expect(await pathsOf(merged)).toEqual(all)
      const [copy = ""] = readdirSync(folder)
      git([
        "-C",
        join(folder, copy),
        "config",
        "core.repositoryformatversion",
        "99",
      ])
      await expect(pathsOf(merged)).rejects.toThrow("git")
    },
  )
})

it("gives no path, and does not fail, over a limit of the history or of one compare", async () => {
  expect(await read({ maxFileBytes: 512 * 1024 })).toEqual([none, none])
  expect(await read({ timeoutMs: 1 })).toEqual([none, none])
  expect(await read({ diffTimeoutMs: 1 })).toEqual([none, none])
})

it("reads the commit, and not a branch that has the name of its short hash", async () => {
  const head = change.head.slice(0, 12)
  git(["branch", head, change.base])
  const files = await read({}, head)
  git(["branch", "-D", head])
  expect(files).toEqual([all, all])
})

it("fails when the fetch breaks for another reason, so that a later sync reads the paths", async () => {
  // Git refuses to read a repository of an unknown format.
  git(["config", "core.repositoryformatversion", "99"])
  await expect(read()).rejects.toThrow("git fetch failed")
})
