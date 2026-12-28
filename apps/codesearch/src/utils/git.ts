import { devNull } from "node:os"

import {
  baseGitEnvironment,
  type CheckedPlainGitRemote,
  plainGitRemoteEnvironment,
  plainGitRemoteFault,
  withGitConfig,
} from "../../../../shared/plain-git.js"
import { spawnBroker } from "./brokerSpawn.js"

function isGitHubUrl(gitUrl: string): boolean {
  if (gitUrl.startsWith("git@github.com:")) return true
  try {
    const parsed = new URL(gitUrl)
    return parsed.hostname === "github.com"
  } catch {
    return false
  }
}

/**
 * Removes a user name and password from an HTTP(S) remote URL, so that Git
 * does not write a credential into `.git/config`.
 */
function credentialFreeGitUrl(gitUrl: string): string {
  if (!URL.canParse(gitUrl)) return gitUrl
  const url = new URL(gitUrl)
  if (!["http:", "https:"].includes(url.protocol)) return gitUrl
  if (!url.username && !url.password) return gitUrl
  url.username = ""
  url.password = ""
  return url.toString()
}

/**
 * The environment for a Git command against `gitUrl`. When a GitHub token is
 * given, an inline credential helper gives the token to Git from the
 * environment, with the `x-access-token` user that GitHub documents for App
 * installation tokens. The helper applies only to the scheme and host of
 * `gitUrl`, so Git follows a redirect on that host but never gives the token
 * to another host. The empty helper first removes the other helpers, so no
 * keychain stores the token. Git never prompts for a credential.
 */
function gitCommandEnv(
  gitUrl: string,
  githubToken?: string,
): Record<string, string> {
  const env = baseGitEnvironment()
  if (!githubToken || !isGitHubUrl(gitUrl) || !URL.canParse(gitUrl)) return env
  const remote = new URL(gitUrl)
  if (!["http:", "https:"].includes(remote.protocol)) return env
  return withGitConfig({ ...env, CTXPIPE_GIT_TOKEN: githubToken }, [
    ["credential.helper", ""],
    [
      `credential.${remote.protocol}//${remote.host}.helper`,
      '!f() { test "$1" = get || return 0; echo username=x-access-token; echo "password=$CTXPIPE_GIT_TOKEN"; }; f',
    ],
  ])
}

/**
 * The remote of one git network command: the URL, the environment, and,
 * for a plain git remote, the limits of the command.
 */
export type GitRemote = {
  url: string
  /** The whole environment of the command: never merge it over `process.env`. */
  env: Record<string, string>
  limits?: PlainGitLimits
  /**
   * Aborts when the caller of the command is gone: codesearch then kills git
   * and its helpers (CTX-1985).
   */
  signal?: AbortSignal
}

/** The limits of one git network command on a plain git remote. */
export type PlainGitLimits = {
  /** The time limit of the command; then codesearch kills git. */
  timeoutMs: number
  /** The size limit of each file that git writes (a pack, a checkout file). */
  maxFileBytes: number
  /** Git config after the fixed config (tests only). */
  config?: ReadonlyArray<readonly [string, string]>
}

let plainGitLimits: PlainGitLimits = {
  timeoutMs: 30 * 60_000,
  maxFileBytes: 4 * 1024 * 1024 * 1024,
}

/**
 * Tests only: the limits and the git config of each plain git command of
 * this process. Returns the function that puts the defaults back.
 */
export function usePlainGitLimits(next: Partial<PlainGitLimits>): () => void {
  const before = plainGitLimits
  plainGitLimits = { ...before, ...next }
  return () => {
    plainGitLimits = before
  }
}

/** A repository that codesearch must not read, with the reason. */
class GitRemoteRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "GitRemoteRefusedError"
  }
}

/**
 * The remote that codesearch reads for a repository (CTX-815):
 *
 * - With a GitHub token and a GitHub URL: the stored URL, with the token in
 *   a credential helper ({@link gitCommandEnv}).
 * - With a plain git remote that the backend checked: its checked URL, never
 *   the stored URL, with the shared plain git environment (no redirect, only
 *   HTTPS or self-host `http`, no system or global config, a low-speed
 *   limit) and a time and size limit. Codesearch checks the URL again
 *   before it uses it.
 * - Each other case is refused: codesearch never reads a stored URL with
 *   the git defaults (a redirect, `file://`, ssh, global config).
 */
export function repositoryGitRemote(input: {
  gitUrl: string
  githubToken?: string
  plainGit?: CheckedPlainGitRemote
}): GitRemote {
  if (input.plainGit) {
    const fault = plainGitRemoteFault(input.plainGit)
    if (fault) throw new GitRemoteRefusedError(fault)
    const { url, http, credential } = input.plainGit
    return {
      url,
      env: plainGitRemoteEnvironment({
        allowHttp: http && url.startsWith("http://"),
        credential: credential && { url, ...credential },
        extra: plainGitLimits.config,
      }),
      limits: plainGitLimits,
    }
  }
  if (input.githubToken && isGitHubUrl(input.gitUrl))
    return {
      url: credentialFreeGitUrl(input.gitUrl),
      env: gitCommandEnv(input.gitUrl, input.githubToken),
    }
  throw new GitRemoteRefusedError(
    "Codesearch reads a repository only with a GitHub token or with a plain git remote that the backend checked",
  )
}

/**
 * Whether a git command failed because the HTTP remote answered with a
 * redirect, which codesearch never follows: git then fails with "The
 * requested URL returned error: 301" (or 302, 303, 307, 308).
 */
function isGitHttpRedirect(error: unknown): boolean {
  return /returned error: 30[12378]\b/.test(String(error))
}

/**
 * Runs `read` with the remote of a repository ({@link repositoryGitRemote}).
 * The backend stores a repository URL with no `.git`, and some hosts, such as
 * a self-managed GitLab, answer that path with a redirect to the path with
 * `.git`. For gitlab.com the backend adds it (`plainGitFetchTarget`).
 * Codesearch follows no redirect, so when a plain git remote whose path has
 * no `.git` answers with a redirect, `read` runs once more with the same URL
 * and `.git` (CTX-1984): the same host, the URL check again, and still no
 * redirect.
 */
export async function withRepositoryGitRemote<T>(
  input: Parameters<typeof repositoryGitRemote>[0],
  read: (remote: GitRemote) => Promise<T>,
): Promise<T> {
  try {
    return await read(repositoryGitRemote(input))
  } catch (error) {
    const plainGit = input.plainGit
    if (!plainGit || !URL.canParse(plainGit.url)) throw error
    if (!isGitHttpRedirect(error)) throw error
    const url = new URL(plainGit.url)
    const path = url.pathname.replace(/\/+$/, "")
    if (/\.git$/i.test(path)) throw error
    url.pathname = `${path}.git`
    return read(
      repositoryGitRemote({
        ...input,
        plainGit: { ...plainGit, url: url.toString() },
      }),
    )
  }
}

/**
 * The whole environment of a git command of the broker (ADR-079, decision 4).
 * A job can write its own checkout, so git never finds a repository through
 * the `.git` file of a checkout: `GIT_DIR` names the shared clone or the
 * worktree folder in it, and `GIT_WORK_TREE` the checkout. Git gets only the
 * variables of the allow-list, or the env of `remote` for a network command,
 * and never a secret of the service.
 *
 * The broker runs no code of a repository, so each git command gets one fixed
 * config. Git reads no system or global config and no global or system
 * attributes. The config from the environment wins over the config of the
 * repository, and it sets:
 * - no hook (`core.hooksPath` is `/dev/null`) and no fsmonitor command;
 * - no submodule recursion, and no automatic gc or maintenance that runs
 *   after the command;
 * - no credential helper, except the one of `remote`;
 * - only HTTPS, or HTTP for a remote with an `http://` URL. The config of
 *   each protocol is set, because a `protocol.<name>.allow` in the
 *   repository config wins over `protocol.allow`.
 * The keys that the environment cannot name (a filter, textconv or merge
 * driver, an include, `core.sshCommand`) are out of the repository config:
 * `resetSharedCloneConfig` writes it again before each operation.
 * `gitDir` is absent only for `clone` and `ls-remote`.
 */
export function brokerGitEnv(input: {
  gitDir?: string
  workTree?: string
  remote?: GitRemote
}): Record<string, string> {
  const env = { ...(input.remote?.env ?? baseGitEnvironment()) }
  if (input.gitDir) env["GIT_DIR"] = input.gitDir
  if (input.workTree) env["GIT_WORK_TREE"] = input.workTree
  env["GIT_ATTR_NOSYSTEM"] = "1"
  return withGitConfig(env, [
    ["core.hooksPath", devNull],
    ["core.fsmonitor", "false"],
    ["core.attributesFile", devNull],
    ["submodule.recurse", "false"],
    ["fetch.recurseSubmodules", "false"],
    ["gc.auto", "0"],
    ["maintenance.auto", "false"],
    // The env of a remote resets the helper list and adds its own helper.
    ...(input.remote ? [] : [["credential.helper", ""] as [string, string]]),
    ["protocol.allow", "never"],
    ...["ext", "file", "ftp", "ftps", "git", "ssh"].map(
      (name) => [`protocol.${name}.allow`, "never"] as [string, string],
    ),
    [
      "protocol.http.allow",
      input.remote?.url.startsWith("http://") ? "always" : "never",
    ],
    ["protocol.https.allow", "always"],
  ])
}

/**
 * Runs a git command and gives its output and exit code. With `limits` (a
 * plain git remote) or a `signal`, git and its helpers run in a process group
 * of their own, and the kill at the time limit or at the abort stops each of
 * them. Each file that git writes stays below `limits.maxFileBytes`. Throws
 * at the time limit and at the abort.
 */
export async function runGitProcess(
  cmd: string[],
  options: {
    cwd?: string
    env?: Record<string, string | undefined>
    limits?: PlainGitLimits
    signal?: AbortSignal
  },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const { limits, signal } = options
  signal?.throwIfAborted()
  // `ulimit -f` counts 512-byte blocks; `exec` leaves one process. Git then
  // dies of SIGXFSZ.
  const subprocess = spawnBroker(
    limits
      ? [
          "sh",
          "-c",
          'ulimit -f "$0" && exec "$@"',
          String(Math.ceil(limits.maxFileBytes / 512)),
          ...cmd,
        ]
      : cmd,
    {
      cwd: options.cwd,
      env: options.env,
      stdout: "pipe",
      stderr: "pipe",
      detached: limits !== undefined || signal !== undefined,
    },
  )
  const kill = () => {
    try {
      process.kill(-subprocess.pid, "SIGKILL")
    } catch {
      subprocess.kill("SIGKILL")
    }
  }
  let timedOut = false
  const killTimer = limits
    ? setTimeout(() => {
        timedOut = true
        kill()
      }, limits.timeoutMs)
    : undefined
  signal?.addEventListener("abort", kill, { once: true })
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text(),
      subprocess.exited,
    ])
    signal?.throwIfAborted()
    if (timedOut)
      throw new Error(
        `${cmd[0]} ${cmd[1] ?? ""} did not finish in ${limits?.timeoutMs} ms, so it was stopped`,
      )
    return { stdout, stderr, exitCode }
  } finally {
    if (killTimer !== undefined) clearTimeout(killTimer)
    signal?.removeEventListener("abort", kill)
  }
}
