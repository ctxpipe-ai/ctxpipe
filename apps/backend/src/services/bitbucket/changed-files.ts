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

/** `complete` is false when a limit cut the paths. */
export type ChangedFiles = { paths: string[]; complete: boolean }

export const COMMIT = /^[0-9a-f]{7,40}$/

/** A pull request: its target commit, and its merge or its declined source. */
type Change = {
  id: number
  state: "MERGED" | "DECLINED"
  base?: string | undefined
  source?: string | undefined
  merge?: string | undefined
}

/**
 * Give `use` a function that reads the changed paths of a pull request. They
 * come from one git fetch of the commits and the trees, with no file content.
 * A diffstat of the API would cost one request for each pull request, and git
 * has its own limit of 60,000 requests an hour (ADR-095). The first read
 * fetches, and the copy goes when `use` ends.
 *
 * The function gives null when the repository does not have the commits, for
 * example of a declined pull request from a fork. Over a limit it gives no
 * path, so that the pull request still syncs. Another git failure throws.
 */
export async function withBitbucketHistory(
  input: {
    accessToken: string
    repository: string
    /** The limits of git. Only a test gives them. */
    limits?: {
      timeoutMs?: number
      maxFileBytes?: number
      diffTimeoutMs?: number
    }
  },
  use: (
    pathsOf: (change: Change) => Promise<ChangedFiles | null>,
  ) => Promise<void>,
): Promise<void> {
  const {
    timeoutMs = 3 * 60_000,
    maxFileBytes = 1024 * 1024 * 1024,
    diffTimeoutMs = 30_000,
  } = input.limits ?? {}
  const none: ChangedFiles = { paths: [], complete: false }
  const dir = await mkdtemp(join(tmpdir(), "ctxpipe-bitbucket-history-"))
  /** The environment of git, or null when the history is too large. */
  const fetchHistory = async () => {
    const remote = await plainGitRemoteWith(
      `${BITBUCKET_ORIGIN}/${input.repository}.git`,
      { username: BITBUCKET_GIT_USERNAME, token: input.accessToken },
    )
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
    if (fetched) return remote.env
    log.warn({
      step: "bitbucket.history.too_large",
      message:
        "The history of a Bitbucket repository is too large: its pull requests sync without their changed files",
    })
    return null
  }
  let history: ReturnType<typeof fetchHistory> | undefined
  try {
    await use(async ({ id, state, base, source, merge }) => {
      const merged = state === "MERGED"
      const head = merged ? merge : source
      if (!base || !head || !COMMIT.test(base) || !COMMIT.test(head))
        return null
      history ??= fetchHistory()
      const env = await history
      if (!env) return none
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
              cleanEnv: env,
              maxOutputBytes: 64 * 1024 * 1024,
              timeoutMs: diffTimeoutMs,
            },
          ),
        )
      } catch (error) {
        if (
          !(error instanceof GitOutputTooLargeError) &&
          !(error instanceof GitTimeoutError)
        ) {
          // Only git tells that a commit is missing. Another failure goes to
          // the caller, which reads the pull request again later.
          const ask = async (args: string[], input = "") =>
            String(
              await withGitProcessSlot(() =>
                runGit(dir, ["--no-lazy-fetch", ...args], {
                  cleanEnv: env,
                  input,
                  timeoutMs: diffTimeoutMs,
                }),
              ),
            )
          const commits = await ask(
            ["cat-file", "--batch-check"],
            `${base}^{commit}\n${head}^{commit}\n`,
          )
          if (/ missing$/m.test(commits)) return null
          // A declined branch can share no commit with its target. Git lists a
          // common one with a "^".
          if (
            !merged &&
            !/^\^/m.test(await ask(["rev-parse", `${base}...${head}`]))
          )
            return null
          throw error
        }
        log.warn({
          step: "bitbucket.changed_files.too_large",
          message: "A Bitbucket pull request syncs without its changed files",
          pullRequest: id,
        })
        return none
      }
      // Copy only the paths that stay, so that the full output can go.
      let end = 0
      for (let count = 0; count < GITHUB_PR_LIST_MAX; count += 1) {
        const next = out.indexOf(0, end) + 1
        if (next === 0) break
        end = next
      }
      return {
        paths: out.toString("utf8", 0, end).split("\0").filter(Boolean),
        complete: end === out.length,
      }
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
