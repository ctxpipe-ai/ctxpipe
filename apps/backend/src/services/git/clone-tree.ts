import { spawn } from "node:child_process"
import { mkdtemp, open, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  BITBUCKET_ORIGIN,
  GITLAB_ORIGIN,
} from "../../domain/workspace-sources/providers/git.js"
import { isMarkdownPath } from "../../domain/workspaces/layout.js"
import { measuredGitFetch } from "./fetch-bytes.js"
import { startGitProcess, stopGitProcessGroup } from "./git-process.js"
import { withGitProcessSlot } from "./process-slot.js"
import {
  workspaceRelativePath,
  workspaceRepositoryPath,
} from "./root-folder.js"

async function gitExec(
  args: string[],
  options: {
    timeout?: number
    env?: NodeJS.ProcessEnv
    maxBuffer?: number
  } = {},
  input?: string,
): Promise<{ stdout: Buffer }> {
  try {
    return await withGitProcessSlot(async () => {
      const execution = startGitProcess(args, {
        env: options.env,
        timeoutMs: options.timeout,
        maxBuffer: options.maxBuffer,
      })
      // A process that did not start has no reader for its input.
      execution.stdin?.on("error", () => {})
      if (input !== undefined) execution.stdin?.end(input)
      return { stdout: await execution.done }
    })
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      message?: string
      killed?: boolean
    }
    if (
      err.code === "ENOENT" ||
      /not found in \$PATH/i.test(err.message ?? "")
    ) {
      throw new Error(
        "git is not installed on this service; cannot read a repository by clone.",
      )
    }
    const timeout = options?.timeout
    if (
      timeout &&
      err.killed &&
      err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
    )
      throw gitTimeoutError(args, timeout)
    throw error
  }
}

/** A known sentence for the failure card; the arguments hold no credential. */
function gitTimeoutError(args: readonly string[], timeout: number) {
  const command = args.find(
    (arg, index) => !arg.startsWith("-") && args[index - 1] !== "-C",
  )
  return new Error(
    `Git ${command} did not finish in the time that ctxpipe waits (${Math.round(timeout / 1000)} s).`,
  )
}

/**
 * Run Git with its standard output in a temporary file, then read the file.
 * The output of these commands grows with the repository, and a buffered
 * standard output has a fixed limit (CTX-933). A file above `maxBytes` is not
 * read, so a very large history cannot exhaust the memory of the worker.
 */
export async function gitOutput(
  args: string[],
  timeout: number,
  input?: string,
  maxBytes = 512 * 2 ** 20,
): Promise<Buffer> {
  const scratch = await mkdtemp(join(tmpdir(), "ctxpipe-git-output-"))
  try {
    const file = join(scratch, "stdout")
    const stdout = await open(file, "w")
    try {
      await withGitProcessSlot(
        () =>
          new Promise<void>((resolve, reject) => {
            const child = spawn("git", args, {
              stdio: [
                input === undefined ? "ignore" : "pipe",
                stdout.fd,
                "pipe",
              ],
              detached: true,
            })
            let stderr = ""
            let timedOut = false
            const timer = setTimeout(() => {
              timedOut = true
              stopGitProcessGroup(child)
            }, timeout)
            child.stderr?.on("data", (chunk: Buffer) => {
              stderr = (stderr + chunk.toString()).slice(-4096)
            })
            // Git can exit before it reads all of its input; its exit status
            // gives the result, not the broken pipe.
            child.stdin?.on("error", () => {})
            child.stdin?.end(input)
            child.on("error", (error: NodeJS.ErrnoException) => {
              clearTimeout(timer)
              reject(
                error.code === "ENOENT"
                  ? new Error(
                      "git is not installed on this service; cannot read a repository by clone.",
                    )
                  : error,
              )
            })
            child.on("close", (code) => {
              clearTimeout(timer)
              if (timedOut) reject(gitTimeoutError(args, timeout))
              else if (code === 0) resolve()
              else
                reject(
                  Object.assign(
                    new Error(
                      `Command failed: git ${args.join(" ")}\n${stderr}`,
                    ),
                    { code, stderr },
                  ),
                )
            })
          }),
      )
    } finally {
      await stdout.close()
    }
    const { size } = await stat(file)
    if (size > maxBytes)
      throw new Error(
        `The Git repository is too large for ctxpipe to read in one step: the Git output is ${Math.ceil(size / 2 ** 20)} MiB, and the limit is ${Math.floor(maxBytes / 2 ** 20)} MiB.`,
      )
    return await readFile(file)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

type GitShaFile = { kind: "missing" } | { kind: "bytes"; bytes: Uint8Array }

export const GIT_REMOTE_ACCESS_MESSAGES = {
  noCredential:
    "ctxpipe has no access to this repository. Connect GitHub to this Workspace, then retry.",
  denied:
    "ctxpipe has no access to this repository. Add the repository to the GitHub App installation, or reconnect GitHub, then refresh.",
  gitlab:
    "ctxpipe has no access to this GitLab repository. Connect GitLab with an access token that can read its code, then retry.",
  bitbucket:
    "ctxpipe has no access to this Bitbucket repository. Connect Bitbucket with an access token that can read its code, then retry.",
  otherHost:
    "ctxpipe has no access to this repository. ctxpipe reads a repository on this host with no credential, so the repository must be public.",
} as const

/** What to do when a read with no GitHub credential is refused. */
function plainGitAccessMessage(url: string | undefined): string {
  const origin = url && new URL(url).origin
  if (!origin || origin === "https://github.com")
    return GIT_REMOTE_ACCESS_MESSAGES.noCredential
  if (origin === GITLAB_ORIGIN) return GIT_REMOTE_ACCESS_MESSAGES.gitlab
  return origin === BITBUCKET_ORIGIN
    ? GIT_REMOTE_ACCESS_MESSAGES.bitbucket
    : GIT_REMOTE_ACCESS_MESSAGES.otherHost
}

type GitRefusal = {
  hasCredential: boolean
  stderr: string
  /** The URL of a plain git repository (CTX-815). */
  plainGitUrl?: string | undefined
}

/** The remote refused the read credential, or the read needs one and has none. */
export class GitRemoteAccessError extends Error {
  /** 401 or 403 when Git reported it; a write uses it to pause. */
  readonly status: 401 | 403 | undefined
  constructor(input: GitRefusal) {
    super(
      input.hasCredential
        ? GIT_REMOTE_ACCESS_MESSAGES.denied
        : plainGitAccessMessage(input.plainGitUrl),
    )
    this.name = "GitRemoteAccessError"
    this.status = /returned error: 403/.test(input.stderr)
      ? 403
      : /returned error: 401|Authentication failed/i.test(input.stderr)
        ? 401
        : undefined
  }
}

/**
 * The access error that the git stderr `stderr` tells: the remote refused
 * the read credential, or the read needs one and has none. Else undefined.
 */
export function gitRemoteAccessErrorFromStderr(
  input: GitRefusal,
): GitRemoteAccessError | undefined {
  return /could not read (?:Username|Password)|Authentication failed|Repository not found|returned error: 40[134]/i.test(
    input.stderr,
  )
    ? new GitRemoteAccessError(input)
    : undefined
}

/**
 * Resolve a branch or a tag once; subsequent reads fetch the returned
 * immutable SHA. A branch wins over a tag of the same name, and an annotated
 * tag resolves to its commit.
 */
export async function resolveGitRemoteTip(input: {
  url: string
  branch?: string | null
  token?: string
  /**
   * The full git environment of a checked plain git remote (CTX-815). It
   * replaces the environment of the process.
   */
  env?: NodeJS.ProcessEnv
}): Promise<{ sha: string; branch: string } | null> {
  const requested = input.branch?.trim()
  const refs = requested
    ? [
        `refs/heads/${requested}`,
        `refs/tags/${requested}^{}`,
        `refs/tags/${requested}`,
      ]
    : ["HEAD"]
  const lines = await lsRemote(input, ["--symref", "--", input.url, ...refs])
  const found = new Map(
    lines
      .map((line) => line.split("\t"))
      .filter(([value]) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value ?? ""))
      .map(([value, name]) => [name, value] as const),
  )
  const sha = refs.map((ref) => found.get(ref)).find(Boolean)
  const branch =
    requested ??
    lines
      .find(
        (line) =>
          line.startsWith("ref: refs/heads/") && line.endsWith("\tHEAD"),
      )
      ?.slice("ref: refs/heads/".length, -"\tHEAD".length)
  return sha && branch ? { sha, branch } : null
}

/** The output lines of `git ls-remote` with `args`. */
async function lsRemote(
  input: { url: string; token?: string; env?: NodeJS.ProcessEnv },
  args: string[],
  timeoutMs = 60_000,
): Promise<string[]> {
  const { stdout } = await gitExec(["ls-remote", ...args], {
    timeout: timeoutMs,
    env: input.env ?? gitRemoteEnvironment(input),
  }).catch((error: unknown) => {
    throw (
      gitRemoteAccessErrorFromStderr({
        hasCredential: Boolean(input.token),
        // Only a plain git remote gives its whole environment.
        plainGitUrl: input.env && input.url,
        stderr: String((error as { stderr?: unknown }).stderr ?? ""),
      }) ?? error
    )
  })
  return stdout.toString("utf8").trim().split("\n")
}

/**
 * The branches of a remote with their tips, sorted by name. With `branch`,
 * only that branch: never a tag of the same name. A chat request waits for
 * it, so it gives up after 15 seconds.
 */
export async function listGitRemoteBranches(input: {
  url: string
  token?: string
  branch?: string
}): Promise<{ name: string; sha: string }[]> {
  const lines = await lsRemote(
    input,
    [
      "--heads",
      "--",
      input.url,
      ...(input.branch ? [`refs/heads/${input.branch}`] : []),
    ],
    15_000,
  )
  return lines
    .flatMap((line) => {
      const [sha = "", ref = ""] = line.split("\t")
      return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) &&
        ref.startsWith("refs/heads/")
        ? [{ name: ref.slice("refs/heads/".length), sha }]
        : []
    })
    .filter((found) => !input.branch || found.name === input.branch)
    .sort((a, b) => a.name.localeCompare(b.name))
}

export function gitRemoteEnvironment(input: {
  url: string
  token?: string
}): NodeJS.ProcessEnv {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" }
  const remote = URL.canParse(input.url) ? new URL(input.url) : null
  if (
    remote?.password ||
    (remote && ["http:", "https:"].includes(remote.protocol) && remote.username)
  )
    throw new Error("Git reads require a credential-free remote")
  if (!input.token) return env
  if (!remote || !["https:", "http:"].includes(remote.protocol))
    throw new Error(
      "Token-authenticated Git reads require a credential-free HTTP remote",
    )
  return {
    ...env,
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: `http.${remote.toString()}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${input.token}`).toString("base64")}`,
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: "",
    GIT_CONFIG_KEY_2: "http.followRedirects",
    GIT_CONFIG_VALUE_2: "false",
  }
}

function isSafeGitPath(path: string): boolean {
  if (!path || path.includes("\0")) return false
  const parts = path.replace(/\\/g, "/").split("/")
  return parts.every((part) => part !== "" && part !== "." && part !== "..")
}

async function withFetchedGitSha<T>(
  input: {
    url: string
    sha: string
    token?: string
    includeIntroducingCommits?: boolean
    /** Fetch the trees only; `fetchBlobs` gets each blob that the read needs. */
    treesOnly?: boolean
  },
  read: (
    dir: string,
    fetchBlobs: (shas: readonly string[]) => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.sha))
    throw new Error("A full immutable Git commit SHA is required")
  const env = gitRemoteEnvironment(input)
  const dir = await mkdtemp(join(tmpdir(), "ctxpipe-hydrate-"))
  try {
    await gitExec(
      [
        "init",
        dir,
        `--object-format=${input.sha.length === 64 ? "sha256" : "sha1"}`,
      ],
      { timeout: 15_000 },
    )
    await gitExec(["-C", dir, "remote", "add", "origin", input.url], {
      timeout: 15_000,
    })
    if (input.treesOnly) {
      const config = ["-C", dir, "config"]
      await gitExec([...config, "remote.origin.promisor", "true"], {
        timeout: 15_000,
      })
      await gitExec(
        [...config, "remote.origin.partialclonefilter", "blob:none"],
        { timeout: 15_000 },
      )
    }
    // A remote without filter support sends every blob; the read still works.
    const filter = input.treesOnly ? ["--filter=blob:none"] : []
    await measuredGitFetch("git.fetch-tip", (traced) =>
      gitExec(
        ["-C", dir, "fetch", ...filter, "--depth", "1", "origin", input.sha],
        {
          timeout: 60_000,
          env: { ...env, ...traced },
        },
      ),
    )
    if (input.includeIntroducingCommits) await fetchGitHistory(dir, input)
    return await read(dir, async (shas) => {
      if (!input.treesOnly || shas.length === 0) return
      // One fetch for all the blobs, not one lazy fetch for each blob.
      await measuredGitFetch("git.fetch-blobs", (traced) =>
        gitExec(
          ["-C", dir, "fetch", "--no-tags", ...filter, "origin", ...shas],
          { timeout: 60_000, env: { ...env, ...traced } },
        ),
      )
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * The entries of the fetched tree, or only those under `paths` (folders with
 * a trailing `/`, or files). After a tree-only fetch, a blob is not on disk,
 * and `ls-tree -l` would need it for its size: with `paths`, the entries
 * have no size.
 */
async function listTreeEntries(
  dir: string,
  paths?: readonly string[],
): Promise<
  Array<{
    mode: string
    kind: string
    sha: string
    path: string
    size: number | null
  }>
> {
  const stdout = await gitOutput(
    [
      "-C",
      dir,
      // No lazy fetch: the temporary copy has no credential, so the fetches
      // with one are the only network reads.
      "--no-lazy-fetch",
      // A path is a path, not a pattern.
      "--literal-pathspecs",
      "ls-tree",
      paths ? "-rz" : "-rlz",
      "--full-tree",
      "FETCH_HEAD",
      ...(paths ? ["--", ...paths] : []),
    ],
    60_000,
  )
  return stdout
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const entry = /^(\d+) (\w+) ([0-9a-f]+)(?: +(\d+|-))?\t([\s\S]+)$/.exec(
        record,
      )
      if (
        !entry?.[1] ||
        !entry[2] ||
        !entry[3] ||
        !entry[5] ||
        !isSafeGitPath(entry[5])
      )
        throw new Error("Invalid path in immutable Git tree")
      return {
        mode: entry[1],
        kind: entry[2],
        sha: entry[3],
        path: entry[5],
        size:
          entry[4] === undefined || entry[4] === "-" ? null : Number(entry[4]),
      }
    })
}

/**
 * True for a regular file (mode 100644 or 100755). A symlink (120000) is a
 * blob too, but its bytes are the link target, not file content. A submodule
 * (160000) is a commit. The reads treat both as missing.
 */
export function isRegularFile(entry: { mode: string; kind: string }): boolean {
  return (
    entry.kind === "blob" &&
    (entry.mode === "100644" || entry.mode === "100755")
  )
}

async function gitShowBytes(
  dir: string,
  path: string,
  fetchBlobs?: (shas: readonly string[]) => Promise<void>,
): Promise<GitShaFile> {
  if (!isSafeGitPath(path)) return { kind: "missing" }
  const entry = (
    await listTreeEntries(dir, fetchBlobs ? [path] : undefined)
  ).find((candidate) => isRegularFile(candidate) && candidate.path === path)
  if (!entry) return { kind: "missing" }
  await fetchBlobs?.([entry.sha])
  const { stdout } = await gitExec(
    ["-C", dir, "--no-lazy-fetch", "cat-file", "blob", entry.sha],
    {
      timeout: 15_000,
      maxBuffer: 10 * 1024 * 1024,
    },
  )
  return { kind: "bytes", bytes: stdout }
}

/**
 * The blob paths below `folders` in the tree of `sha`, relative to the
 * Workspace root folder. The fetch gets only the trees, not the blobs.
 */
export async function listGitPathsAtSha(input: {
  url: string
  sha: string
  token?: string
  /** Folders relative to the Workspace root folder (`sources`). */
  folders: readonly string[]
  /** Workspace root folder; `""` or absent is the repository root. */
  root?: string
}): Promise<string[]> {
  return withFetchedGitSha({ ...input, treesOnly: true }, async (dir) => {
    const base = input.root ? `${input.root}/` : ""
    const { stdout } = await gitExec(
      [
        "-C",
        dir,
        "--no-lazy-fetch",
        "ls-tree",
        "-r",
        "-z",
        "--name-only",
        "--full-tree",
        "FETCH_HEAD",
        "--",
        ...input.folders.map((folder) => `${base}${folder}`),
      ],
      { timeout: 15_000, maxBuffer: 10 * 1024 * 1024 },
    )
    return stdout
      .toString("utf8")
      .split("\0")
      .flatMap((path) => {
        const relative = path
          ? workspaceRelativePath(input.root ?? "", path)
          : null
        return relative === null ? [] : [relative]
      })
  })
}

/** Read markdown at a stored SHA from any git host. Token never logged. */
export async function listMarkdownFilesAtGitSha(input: {
  url: string
  sha: string
  token?: string
  includeIntroducingCommits?: boolean
  /**
   * With `includeIntroducingCommits`, the same history walk adds to this set
   * each Markdown path (relative to `root`) that a commit deleted.
   */
  deletedPaths?: Set<string>
  /**
   * A path (relative to `root`) whose change marks a layout commit, such as
   * an upgrade or its revert. The deletes of such a commit do not go to
   * `deletedPaths`, because a person did not delete those files.
   */
  layoutPath?: string
  /** Read a `.md` extension in any case (`.MD`), as the knowledge plane does. */
  anyCase?: boolean
  /** Exact non-Markdown paths to read in the same fetch. */
  extraPaths?: readonly string[]
  /** Folders (`sources/`) whose every blob to read, also a non-Markdown one. */
  extraFolders?: readonly string[]
  /**
   * The largest blob in `extraFolders` to read. A larger blob, or one that is
   * not text, comes back with empty content and the reason in `omitted`.
   */
  extraFolderMaxBytes?: number
  /**
   * Read only the files under this folder (`sources/`). The fetch then gets
   * the trees and only the blobs under the folder.
   */
  prefix?: string
  /**
   * Also read these files (relative to `root`), in the same fetch as the
   * files under `prefix`. The fetch then gets the trees and only the blobs
   * to read.
   */
  readPaths?: readonly string[]
  /**
   * Read only these Markdown paths (relative to `root`). The fetch then gets
   * the trees and only their blobs.
   */
  onlyPaths?: ReadonlySet<string>
  /**
   * Workspace root folder. Only files below it are read, and every path
   * (including `extraPaths`, `extraFolders` and `prefix`) is relative to it.
   */
  root?: string
}): Promise<
  Array<{
    path: string
    content: string
    omitted?: "too_large" | "binary"
    introducingCommitTimestamp?: string
    /** Time of the newest commit that changed the path. */
    lastCommitTimestamp?: string
  }>
> {
  const { prefix, onlyPaths } = input
  const paths = new Set(input.readPaths?.filter(isSafeGitPath))
  const scoped = !!prefix || paths.size > 0
  return withFetchedGitSha(
    { ...input, treesOnly: scoped || !!onlyPaths },
    async (dir, fetchBlobs) => {
      // A file of `paths` is read in full, also in an extra folder.
      const inFolder = (path: string) =>
        !paths.has(path) &&
        (input.extraFolders?.some((folder) => path.startsWith(folder)) ?? false)
      const listed = (
        await listTreeEntries(
          dir,
          scoped
            ? [...(prefix ? [prefix] : []), ...paths].map(
                (path) => `${input.root ? `${input.root}/` : ""}${path}`,
              )
            : undefined,
        )
      ).flatMap((entry) => {
        const path = workspaceRelativePath(input.root ?? "", entry.path)
        return path !== null &&
          isRegularFile(entry) &&
          (!scoped ||
            (!!prefix && path.startsWith(prefix)) ||
            paths.has(path)) &&
          (!onlyPaths || onlyPaths.has(path)) &&
          (paths.has(path) ||
            isMarkdownPath(path, { anyCase: input.anyCase }) ||
            input.extraPaths?.includes(path) ||
            inFolder(path))
          ? [{ ...entry, repositoryPath: entry.path, path }]
          : []
      })
      // Check the size before the read, so a large blob is never in memory.
      const tooLarge = (entry: (typeof listed)[number]) =>
        input.extraFolderMaxBytes !== undefined &&
        inFolder(entry.path) &&
        (entry.size ?? 0) > input.extraFolderMaxBytes
      const omitted = listed.filter(tooLarge).map((entry) => ({
        path: entry.path,
        content: "",
        omitted: "too_large" as const,
      }))
      const entries = listed.filter((entry) => !tooLarge(entry))
      if (entries.length === 0) return omitted
      await fetchBlobs(entries.map((entry) => entry.sha))
      // The caller keeps all blob contents in memory.
      const stdout = await gitOutput(
        ["-C", dir, "--no-lazy-fetch", "cat-file", "--batch"],
        60_000,
        `${entries.map((entry) => entry.sha).join("\n")}\n`,
      )
      const { introduced, lastChanged } = input.includeIntroducingCommits
        ? await readPathHistory(dir, {
            sha: input.sha,
            root: input.root ?? "",
            layoutPath: input.layoutPath,
            deletedPaths: input.deletedPaths,
          })
        : {
            introduced: new Map<string, string>(),
            lastChanged: new Map<string, string>(),
          }
      let offset = 0
      const read = entries.map((entry) => {
        const newline = stdout.indexOf(10, offset)
        if (newline < 0) throw new Error("Incomplete Git batch response")
        const [sha, kind, sizeText] = stdout
          .subarray(offset, newline)
          .toString("ascii")
          .split(" ")
        const size = Number(sizeText)
        const start = newline + 1
        const end = start + size
        if (
          sha !== entry.sha ||
          kind !== "blob" ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          end >= stdout.length ||
          stdout[end] !== 10
        )
          throw new Error("Invalid blob in immutable Git batch")
        offset = end + 1
        const bytes = stdout.subarray(start, end)
        if (
          input.extraFolderMaxBytes !== undefined &&
          inFolder(entry.path) &&
          bytes.includes(0)
        )
          return { path: entry.path, content: "", omitted: "binary" as const }
        return {
          path: entry.path,
          content: bytes.toString("utf8"),
          ...(introduced.has(entry.repositoryPath)
            ? {
                introducingCommitTimestamp: introduced.get(
                  entry.repositoryPath,
                ),
              }
            : {}),
          ...(lastChanged.has(entry.repositoryPath)
            ? { lastCommitTimestamp: lastChanged.get(entry.repositoryPath) }
            : {}),
        }
      })
      return [...read, ...omitted]
    },
  )
}

/** List every file path at a stored SHA. Token never logged. */
export async function listPathsAtGitSha(input: {
  url: string
  sha: string
  token?: string
}): Promise<string[]> {
  return withFetchedGitSha(input, async (dir) =>
    (await listTreeEntries(dir)).map((entry) => entry.path),
  )
}

/**
 * Read one file at a stored SHA. Token never logged. With `treesOnly`, the
 * fetch gets the trees and only the blob of this file.
 */
export async function readFileAtGitSha(input: {
  url: string
  sha: string
  path: string
  token?: string
  treesOnly?: boolean
}): Promise<GitShaFile> {
  return withFetchedGitSha(input, (dir, fetchBlobs) =>
    gitShowBytes(dir, input.path, input.treesOnly ? fetchBlobs : undefined),
  )
}

/**
 * Fetch the commits and the trees of the whole history of `sha` (one SHA or
 * more) into `dir`, also when an earlier fetch was shallow. The history walk
 * (`readPathHistory`) needs no old blob, and the blobs of a large history
 * are most of its bytes. The blobs that `dir` has stay, so the fetch adds
 * only the rest.
 */
export async function fetchGitHistory(
  dir: string,
  input: { url: string; sha: string | readonly string[]; token?: string },
): Promise<void> {
  // A remote that exists for this command only: a filtered fetch needs a
  // named promisor remote, and the settings of `dir` do not change.
  const remote = "ctxpipe-history"
  // Git refuses `--unshallow` for a repository that is not shallow, for
  // example after an earlier fetch of the history.
  const shallow =
    (await gitExec(["-C", dir, "rev-parse", "--is-shallow-repository"])).stdout
      .toString()
      .trim() === "true"
  await measuredGitFetch("git.fetch-history", (traced) =>
    gitExec(
      [
        "-c",
        `remote.${remote}.url=${input.url}`,
        "-c",
        `remote.${remote}.promisor=true`,
        "-c",
        `remote.${remote}.partialclonefilter=blob:none`,
        "-C",
        dir,
        "fetch",
        "--no-tags",
        "--filter=blob:none",
        ...(shallow ? ["--unshallow"] : []),
        remote,
        ...(typeof input.sha === "string" ? [input.sha] : input.sha),
      ],
      // The full history of a large repository takes much longer than
      // its newest commit.
      {
        timeout: 10 * 60_000,
        env: { ...gitRemoteEnvironment(input), ...traced },
      },
    ),
  )
}

/**
 * One walk of the Markdown history of `sha` in `dir`, newest first
 * (`fetchGitHistory` gets it). With `allPaths`, the walk reads the history
 * of each path, not only of the Markdown files. With `mergeChanges`, a
 * merge commit shows its diff from its first parent, so a change that a
 * merge brings to the branch (also the resolution of a conflict) has the
 * time of the merge. The maps are by repository path:
 * - `introduced`: the time of the newest commit that added the path, so a
 *   path that a commit removed and a later commit added again has the time
 *   of the later commit;
 * - `lastChanged`: the time of the newest commit that changed the path.
 *
 * `deletedPaths` gets each Markdown path (relative to `root`) that a commit
 * deleted. A commit that changes `layoutPath` (relative to `root`) is a
 * layout commit, such as an upgrade or its revert: its deletes do not go to
 * `deletedPaths`, because a person did not delete those files.
 */
export async function readPathHistory(
  dir: string,
  input: {
    sha: string
    root: string
    layoutPath?: string
    deletedPaths?: Set<string>
    allPaths?: boolean
    mergeChanges?: boolean
  },
): Promise<{
  introduced: Map<string, string>
  lastChanged: Map<string, string>
}> {
  const introduced = new Map<string, string>()
  const lastChanged = new Map<string, string>()
  const layoutPath = input.layoutPath
    ? workspaceRepositoryPath(input.root, input.layoutPath)
    : undefined
  // Raw -z keeps tabs and newlines in file names intact.
  const history = await gitOutput(
    [
      "-C",
      dir,
      "--no-lazy-fetch",
      "log",
      "--topo-order",
      "--format=%x00%ct",
      "--raw",
      "-z",
      // Adds give the introducing commit; edits give the last change;
      // deletes give the deleted paths.
      "--diff-filter=AMTD",
      "--no-renames",
      ...(input.mergeChanges ? ["--diff-merges=first-parent"] : []),
      input.sha,
      "--",
      ...(input.allPaths ? [] : ["*.md"]),
      ...(layoutPath ? [`:(literal)${layoutPath}`] : []),
    ],
    5 * 60_000,
  )
  const records = history.toString("utf8").split("\0")
  let timestamp: string | undefined
  // The deletes of the current commit, kept until the commit ends.
  let deletes: string[] = []
  let layoutCommit = false
  const endCommit = () => {
    if (!layoutCommit)
      for (const path of deletes) {
        const relative = workspaceRelativePath(input.root, path)
        if (relative !== null) input.deletedPaths?.add(relative)
      }
    deletes = []
    layoutCommit = false
  }
  for (let i = 0; i < records.length; i++) {
    const record = records[i] ?? ""
    if (/^[0-9]+$/.test(record)) {
      endCommit()
      timestamp = new Date(Number(record) * 1000).toISOString()
    } else {
      const status =
        /^\n?:[0-7]{6} [0-7]{6} [0-9a-f]+ [0-9a-f]+ ([A-Z])[0-9]*$/.exec(
          record,
        )?.[1]
      if (status) {
        const path = records[++i]
        if (!path || !timestamp)
          throw new Error("Invalid introducing-commit record")
        if (path === layoutPath) {
          layoutCommit = true
          continue
        }
        if (status === "D") {
          deletes.push(path)
          continue
        }
        if (!lastChanged.has(path)) lastChanged.set(path, timestamp)
        if (status === "A" && !introduced.has(path))
          introduced.set(path, timestamp)
      } else if (record) throw new Error("Invalid Git history response")
    }
  }
  endCommit()
  return { introduced, lastChanged }
}
