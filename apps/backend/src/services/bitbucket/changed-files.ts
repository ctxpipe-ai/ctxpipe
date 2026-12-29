import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  GitOutputTooLargeError,
  GitTimeoutError,
  runGit,
} from "../../domain/ingestion/run-git.js"
import { BITBUCKET_ORIGIN } from "../../domain/workspace-sources/providers/git.js"
import { log } from "../../observability/logger.js"
import { measuredGitFetch } from "../git/fetch-bytes.js"
import { plainGitRemoteWith } from "../git/plain-git-remote.js"
import { withGitProcessSlot } from "../git/process-slot.js"
import { GITHUB_PR_LIST_MAX } from "../github/pull-request-mirror/types.js"
import { BITBUCKET_GIT_USERNAME } from "./client.js"

/** A pull request: its target branch, and its merge or its declined source. */
type Change = { id: number; base: string; head: string; merged: boolean }

const COMMIT = /^[0-9a-f]{7,40}$/

/**
 * The changed paths of pull requests, by their id. They come from one
 * git fetch of the commits and the trees, with no file content. A diffstat of
 * the API would cost one request for each pull request, and git has its own
 * limit of 60,000 requests an hour (ADR-095).
 *
 * A pull request whose commits are gone has no entry, for example a declined
 * one whose branch was deleted. A history that is too
 * large for the limits gives no entry at all, so that the pull requests still
 * sync. Another git failure throws.
 */
export async function readChangedFiles(input: {
  accessToken: string
  repository: string
  changes: readonly Change[]
  /** The limits of git. Only a test gives them. */
  limits?: { timeoutMs?: number; maxFileBytes?: number; diffTimeoutMs?: number }
}): Promise<Map<number, string[]>> {
  const files = new Map<number, string[]>()
  const changes = input.changes.filter(
    ({ base, head }) => COMMIT.test(base) && COMMIT.test(head),
  )
  if (!changes.length) return files
  const {
    timeoutMs = 3 * 60_000,
    maxFileBytes = 1024 * 1024 * 1024,
    diffTimeoutMs = 30_000,
  } = input.limits ?? {}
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
                // Not refs/heads: git takes a branch with the name of a short
                // hash before the commit.
                "+refs/heads/*:refs/bitbucket/*",
              ],
              {
                cleanEnv: { ...remote.env, ...trace },
                timeoutMs,
                maxFileBytes,
              },
            ),
          )
          return true
        } catch (error) {
          if (error instanceof GitTimeoutError) return false
          // The copy of the pack is the first file that gets to the limit. The
          // text of the error depends on which git process stops first.
          const pack = await stat(trace.GIT_TRACE_PACKFILE).catch(() => null)
          if (pack && pack.size >= maxFileBytes) return false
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
    for (const { id, base, head, merged } of changes) {
      let out: Buffer
      try {
        // Trees only: the compare of the blob ids reads no blob. A declined
        // branch compares with the point where it left the target.
        out = await withGitProcessSlot(() =>
          runGit(
            dir,
            [
              "--no-lazy-fetch",
              "diff",
              "-z",
              "--no-renames",
              "--name-only",
              ...(merged ? [base, head] : [`${base}...${head}`]),
            ],
            {
              cleanEnv: remote.env,
              maxOutputBytes: 64 * 1024 * 1024,
              timeoutMs: diffTimeoutMs,
            },
          ),
        )
      } catch (error) {
        // No branch holds the commits any more.
        if (
          !(error instanceof GitOutputTooLargeError) &&
          !(error instanceof GitTimeoutError)
        )
          continue
        out = Buffer.alloc(0)
        log.warn({
          step: "bitbucket.changed_files.too_large",
          message: "A Bitbucket pull request syncs without its changed files",
          pullRequest: id,
        })
      }
      const paths = out.toString("utf8").split("\0").filter(Boolean)
      if (paths.length > GITHUB_PR_LIST_MAX)
        log.warn({
          step: "bitbucket.changed_files.cut",
          message:
            "A Bitbucket pull request keeps only its first changed files",
          pullRequest: id,
          files: paths.length,
        })
      files.set(id, paths.slice(0, GITHUB_PR_LIST_MAX))
    }
    return files
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
