import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runGit } from "../../domain/ingestion/run-git.js"
import { BITBUCKET_ORIGIN } from "../../domain/workspace-sources/providers/git.js"
import { log } from "../../observability/logger.js"
import { measuredGitFetch } from "../git/fetch-bytes.js"
import { plainGitRemoteWith } from "../git/plain-git-remote.js"
import { withGitProcessSlot } from "../git/process-slot.js"
import { GITHUB_PR_LIST_MAX } from "../github/pull-request-mirror/types.js"
import { BITBUCKET_GIT_USERNAME } from "./client.js"

/** A merged pull request: the target branch before the merge, and after it. */
type Merge = { id: number; base: string; merge: string }

const COMMIT = /^[0-9a-f]{7,40}$/

/**
 * The changed paths of merged pull requests, by their id. They come from one
 * git fetch of the commits and the trees, with no file content. A diffstat of
 * the API would cost one request for each pull request, and git has its own
 * limit of 60,000 requests an hour (ADR-095).
 *
 * A pull request whose commits are gone has no entry. A history that is too
 * large for the limits gives no entry at all, so that the pull requests still
 * sync. Another git failure throws.
 */
export async function readChangedFiles(input: {
  accessToken: string
  repository: string
  merges: readonly Merge[]
  /** The limits of the fetch. */
  limits?: { timeoutMs: number; maxFileBytes: number }
}): Promise<Map<number, string[]>> {
  const files = new Map<number, string[]>()
  const merges = input.merges.filter(
    ({ base, merge }) => COMMIT.test(base) && COMMIT.test(merge),
  )
  if (!merges.length) return files
  const limits = input.limits ?? {
    timeoutMs: 3 * 60_000,
    maxFileBytes: 1024 * 1024 * 1024,
  }
  const remote = await plainGitRemoteWith(
    `${BITBUCKET_ORIGIN}/${input.repository}.git`,
    { username: BITBUCKET_GIT_USERNAME, token: input.accessToken },
  )
  const dir = await mkdtemp(join(tmpdir(), "ctxpipe-bitbucket-history-"))
  try {
    await runGit(dir, ["init", "--quiet", "--bare"], { cleanEnv: remote.env })
    const fetched = await measuredGitFetch(
      "bitbucket.history.fetch",
      async (trace) => {
        try {
          await withGitProcessSlot(() =>
            runGit(
              dir,
              [
                "fetch",
                "--quiet",
                "--no-tags",
                "--no-write-fetch-head",
                "--recurse-submodules=no",
                "--filter=blob:none",
                "--",
                remote.url,
                "+refs/heads/*:refs/heads/*",
              ],
              { cleanEnv: { ...remote.env, ...trace }, ...limits },
            ),
          )
          return true
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.includes("did not finish in")
          )
            return false
          // The copy of the pack is the first file that gets to the limit. The
          // text of the error depends on which git process stops first.
          const pack = await stat(trace.GIT_TRACE_PACKFILE).catch(() => null)
          if (pack && pack.size >= limits.maxFileBytes) return false
          throw error
        }
      },
    )
    if (!fetched) {
      log.warn({
        step: "bitbucket.history.too_large",
        message:
          "The history of a Bitbucket repository is too large: its pull requests sync without their changed files",
      })
      return files
    }
    for (const { id, base, merge } of merges) {
      try {
        // Trees only: `diff-tree` compares the blob ids, so it reads no blob.
        const out = await withGitProcessSlot(() =>
          runGit(
            dir,
            [
              "--no-lazy-fetch",
              "diff-tree",
              "-r",
              "-z",
              "--no-renames",
              "--name-only",
              base,
              merge,
            ],
            { cleanEnv: remote.env, maxOutputBytes: 4 * 1024 * 1024 },
          ),
        )
        files.set(
          id,
          out
            .toString("utf8")
            .split("\0")
            .filter(Boolean)
            .slice(0, GITHUB_PR_LIST_MAX),
        )
      } catch {
        // No branch holds the commits any more, or the diff is too large.
      }
    }
    return files
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
