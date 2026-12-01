import { execFileSync } from "node:child_process"
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import type { Db } from "../../db/client.js"
import {
  bareRepository,
  git,
  startGitHttpServer,
} from "../../test/gitHttpServer.js"

// config/paths.js reads these variables when it loads.
const { cacheRoot } = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = realpathSync(mkdtempSync(join(tmpdir(), "broker-git-cache-")))
  vi.stubEnv("REPO_CACHE_DIR", join(root, "repo-cache"))
  vi.stubEnv("ZOEKT_INDEX_DIR", join(root, "zoekt-index"))
  return { cacheRoot: root }
})

import { repoCheckoutPath, repoSharedClonePath } from "../repositories/paths.js"
import { zoektRepositoryName } from "../zoekt/shardPrefix.js"
import { phaseCloneCheckout } from "./phases.js"

/*
 * The broker traps of git (ADR-079, decision 4). A job can write its own
 * checkout, so the broker must never find a repository through the `.git`
 * file of a checkout, must run no hook or fsmonitor command, and must give
 * git no secret of the service and no tenant id in argv (decision 7).
 * Real git against a real local Git HTTP server.
 */

const ORG = "org_brokergit"
const SECRET = "postgres://service-secret@db/all-orgs"
let root: string
let server: Awaited<ReturnType<typeof startGitHttpServer>>
let fakeGitDir: string
let gitLog: string
const shas: string[] = []

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "codesearch-broker-git-"))
  const repos = join(root, "repos")
  shas.push(await bareRepository(repos, "team/app.git", { "a.txt": "0\n" }))
  const work = join(root, "work")
  await git(["clone", "-q", join(repos, "team/app.git"), work])
  const who = ["-c", "user.email=t@example.com", "-c", "user.name=t"]
  for (let n = 1; n <= 3; n++) {
    await writeFile(join(work, "a.txt"), `${n}\n`)
    await git([...who, "commit", "-qam", `c${n}`], work)
    shas.push(await git(["rev-parse", "HEAD"], work))
  }
  await git(["push", "-q", "origin", "main"], work)
  server = await startGitHttpServer(repos)
  // A git on PATH that records the argv and the env of each call, and then
  // runs the real git. The log path is in the script, because the broker
  // gives git only the variables of its allow-list.
  fakeGitDir = join(root, "bin")
  gitLog = join(root, "git.log")
  await mkdir(fakeGitDir)
  const realGit = execFileSync("sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).trim()
  await writeFile(
    join(fakeGitDir, "git"),
    `#!/bin/sh
{ printf 'CALL'; for a in "$@"; do printf ' <%s>' "$a"; done; printf '\\n'; env | sed 's/^/ENV /'; } >> '${gitLog}'
exec '${realGit}' "$@"
`,
  )
  await chmod(join(fakeGitDir, "git"), 0o755)
})

afterAll(async () => {
  await server?.stop()
  await rm(root, { recursive: true, force: true })
  await rm(cacheRoot, { recursive: true, force: true })
})

function context(repoId: string) {
  const url = `http://127.0.0.1:${server.port}/team/app.git`
  const checkoutKey = "default"
  return {
    // Step writes are best-effort; an unusable database only drops them.
    db: {} as Db,
    orgId: ORG,
    repoId,
    repoGitUrl: url,
    plainGit: { url, http: true },
    checkoutKey,
    clonePath: repoCheckoutPath(ORG, repoId, checkoutKey),
    sharedClonePath: repoSharedClonePath(ORG, repoId),
    scipIndexPath: join(root, "unused.scip"),
    zoektRepoId: 1,
    zoektName: zoektRepositoryName({ orgId: ORG, repoId, checkoutKey }),
    repoName: "team/app",
    repoUrl: url,
  }
}

/** The git calls of the broker during `run`: the argv and the env of each. */
async function gitCalls(run: () => Promise<unknown>) {
  await rm(gitLog, { force: true })
  vi.stubEnv("PATH", `${fakeGitDir}:${process.env["PATH"]}`)
  vi.stubEnv("DATABASE_URL", SECRET)
  try {
    await run()
  } finally {
    vi.unstubAllEnvs()
    vi.stubEnv("REPO_CACHE_DIR", join(cacheRoot, "repo-cache"))
    vi.stubEnv("ZOEKT_INDEX_DIR", join(cacheRoot, "zoekt-index"))
  }
  const text = await readFile(gitLog, "utf8").catch(() => "")
  return (
    text
      .split(/^CALL/m)
      .filter(Boolean)
      .map((call) => {
        const [argvLine = "", ...envLines] = call.split("\n")
        const argv = [...argvLine.matchAll(/<([^>]*)>/g)].map((m) => m[1])
        const env = Object.fromEntries(
          envLines
            .filter((line) => line.startsWith("ENV "))
            .map((line) => {
              const pair = line.slice(4)
              const equals = pair.indexOf("=")
              return [pair.slice(0, equals), pair.slice(equals + 1)]
            }),
        )
        return { argv, env }
      })
      // The test server runs `git http-backend`; it is not the broker.
      .filter((call) => call.argv[0] !== "http-backend")
  )
}

describe("the broker runs git on explicit repositories only", () => {
  it("does not follow a .git file that a job pointed at the worktree of another repository", async () => {
    const victim = context("repo_victim")
    const attacker = context("repo_attacker")
    await phaseCloneCheckout(victim, { targetHash: shas[1] })
    await phaseCloneCheckout(attacker, { targetHash: shas[3] })
    // The job of the attacker points its checkout at the worktree of the
    // victim, in the shared clone of the victim.
    const victimDotGit = await readFile(join(victim.clonePath, ".git"), "utf8")
    await writeFile(join(attacker.clonePath, ".git"), victimDotGit)

    await phaseCloneCheckout(attacker, { targetHash: shas[2] })

    // The victim's worktree is not moved and its files are not changed.
    expect(await readFile(join(victim.clonePath, "a.txt"), "utf8")).toBe("1\n")
    expect(
      await git(
        [
          "--git-dir",
          victimDotGit.replace(/^gitdir: /, "").trim(),
          "rev-parse",
          "HEAD",
        ],
        victim.clonePath,
      ),
    ).toBe(shas[1])
    // The attacker's own checkout is at its target.
    expect(await readFile(join(attacker.clonePath, "a.txt"), "utf8")).toBe(
      "2\n",
    )
  })

  it("runs no hook and no fsmonitor command of a shared clone", async () => {
    const ctx = context("repo_hooks")
    await phaseCloneCheckout(ctx, { targetHash: shas[1] })
    // A shared clone from before the sandbox can hold a hook and an
    // fsmonitor command that a job wrote.
    const marker = join(root, "hook-ran")
    const shared = ctx.sharedClonePath
    await git(["config", "core.fsmonitor", `touch '${marker}'; false`], shared)
    await mkdir(join(shared, "hooks"), { recursive: true })
    await writeFile(
      join(shared, "hooks", "post-checkout"),
      `#!/bin/sh\ntouch '${marker}'\n`,
    )
    await chmod(join(shared, "hooks", "post-checkout"), 0o755)

    await phaseCloneCheckout(ctx, { targetHash: shas[2] })

    expect(await readFile(join(ctx.clonePath, "a.txt"), "utf8")).toBe("2\n")
    await expect(readFile(marker)).rejects.toThrow()
  })

  it("runs no transport command that the config of a shared clone names", async () => {
    const ctx = context("repo_transport")
    await phaseCloneCheckout(ctx, { targetHash: shas[1] })
    // A shared clone from before the sandbox can hold config that a job
    // wrote: it sends the remote URL to an `ext::` command.
    const marker = join(root, "transport-ran")
    const shared = ctx.sharedClonePath
    await git(["config", "protocol.ext.allow", "always"], shared)
    await git(
      ["config", `url.ext::sh -c touch% '${marker}'.insteadOf`, ctx.repoGitUrl],
      shared,
    )

    await phaseCloneCheckout(ctx, {
      targetHash: shas[2],
      fromHash: shas[1],
    }).catch(() => undefined)

    await expect(readFile(marker)).rejects.toThrow()
  })

  it("does not move an HTTPS remote to HTTP through the config of a shared clone", async () => {
    const ctx = context("repo_downgrade")
    await phaseCloneCheckout(ctx, { targetHash: shas[1] })
    // The config that a job wrote sends the HTTPS URL of the remote to a
    // plain HTTP server.
    const https = "https://plain-git.invalid/team/app.git"
    await git(
      ["config", `url.${ctx.repoGitUrl}.insteadOf`, https],
      ctx.sharedClonePath,
    )

    await expect(
      phaseCloneCheckout(
        { ...ctx, repoGitUrl: https, plainGit: { url: https, http: false } },
        { targetHash: shas[2], fromHash: shas[1] },
      ),
    ).rejects.toThrow()
  })

  it("gives git an explicit repository, no service secret, and no tenant id in a local command", async () => {
    const ctx = context("repo_argv")
    const calls = await gitCalls(async () => {
      await phaseCloneCheckout(ctx, { targetHash: shas[1] })
      await phaseCloneCheckout(ctx, { targetHash: shas[3], fromHash: shas[1] })
    })
    expect(calls.length).toBeGreaterThan(3)
    const network = new Set(["clone", "fetch", "ls-remote", "remote"])
    for (const { argv, env } of calls) {
      const where = argv.join(" ")
      expect(env["DATABASE_URL"], where).toBeUndefined()
      // Only clone and ls-remote work without a repository.
      const repository =
        env["GIT_DIR"] ?? ["clone", "ls-remote"].includes(argv[0] as string)
      expect(repository, where).toBeTruthy()
      expect(env["GIT_CONFIG_COUNT"], where).toBeDefined()
      const config = Object.fromEntries(
        Array.from({ length: Number(env["GIT_CONFIG_COUNT"]) }, (_, i) => [
          env[`GIT_CONFIG_KEY_${i}`],
          env[`GIT_CONFIG_VALUE_${i}`],
        ]),
      )
      expect(config["core.hooksPath"], where).toBe("/dev/null")
      expect(config["core.fsmonitor"], where).toBe("false")
      for (const part of argv) {
        expect(part, where).not.toContain(ORG)
        expect(part, where).not.toContain(ctx.repoId)
        if (!network.has(argv[0] as string))
          expect(part, where).not.toContain(ctx.repoGitUrl)
      }
    }
  })
})
