import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it } from "vitest"

import { usePlainGitNetwork } from "../git/plain-git-remote.js"
import { readChangedFiles } from "./changed-files.js"

let remote: string
let change: { id: number; base: string; head: string; merged: boolean }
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
  change = { id: 1, base, head: git(["rev-parse", "HEAD"]), merged: true }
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

const read = (
  limits?: Parameters<typeof readChangedFiles>[0]["limits"],
  budget = { bytes: 1024 },
) =>
  readChangedFiles({
    accessToken: "token-1",
    repository: "acme/web",
    budget,
    changes: [change, { ...change, id: 2, merged: false }],
    ...(limits ? { limits } : {}),
  })

it("gives the paths of a merged and of a declined pull request", async () => {
  expect(await read()).toEqual(
    new Map([
      [1, { paths: ["src/cart.ts"], complete: true }],
      [2, { paths: ["src/cart.ts"], complete: true }],
    ]),
  )
})

it("gives no path, and does not fail, when the history is larger than a limit", async () => {
  const none = new Map([
    [1, { paths: [], complete: false }],
    [2, { paths: [], complete: false }],
  ])
  expect(await read({ maxFileBytes: 512 * 1024 })).toEqual(none)
  expect(await read({ timeoutMs: 1 })).toEqual(none)
})

it("keeps no more bytes of paths than the pull requests of the sync share", async () => {
  // One path and its end mark have 12 bytes.
  const budget = { bytes: 13 }
  expect(await read({}, budget)).toEqual(
    new Map([
      [1, { paths: ["src/cart.ts"], complete: true }],
      [2, { paths: [], complete: false }],
    ]),
  )
  expect(budget.bytes).toBe(1)
})

it("gives a pull request no path when its compare takes too long", async () => {
  expect(await read({ diffTimeoutMs: 1 })).toEqual(
    new Map([
      [1, { paths: [], complete: false }],
      [2, { paths: [], complete: false }],
    ]),
  )
})

it("reads the commit, and not a branch that has the name of its short hash", async () => {
  const head = change.head.slice(0, 12)
  git(["branch", head, change.base])
  const files = await readChangedFiles({
    accessToken: "token-1",
    repository: "acme/web",
    budget: { bytes: 1024 },
    changes: [{ ...change, head }],
  })
  git(["branch", "-D", head])
  expect(files.get(1)?.paths).toEqual(["src/cart.ts"])
})

it("fails when the fetch breaks for another reason, so that a later sync reads the paths", async () => {
  // Git refuses to read a repository of an unknown format.
  git(["config", "core.repositoryformatversion", "99"])
  await expect(read()).rejects.toThrow("git fetch failed")
})
