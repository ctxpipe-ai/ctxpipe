import { randomUUID } from "node:crypto"
import { constants, type Dirent } from "node:fs"
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path"

import {
  INDEXER_CACHE_DIR,
  REPO_CACHE_DIR,
  repositoryScopeDir,
  scopeDirs,
  scopeName,
} from "../../config/paths.js"

/** Matches backend `DEFAULT_CHECKOUT_KEY` for the primary branch checkout. */
export const DEFAULT_CHECKOUT_KEY = "default"

/**
 * Each repository has one shared bare clone. Each checkout key is a git
 * worktree of that clone at `checkouts/<name>` (`checkoutFolderName`), so the readers (Zoekt, SCIP,
 * file reads) keep their paths. Only the shared clone fetches, deepens, or
 * unshallows.
 */
export function repoSharedClonePath(orgId: string, repoId: string): string {
  return `${repositoryScopeDir(orgId, repoId)}/shared.git`
}

/** The directory of a repository that holds its checkouts and `.scip` files. */
export function repoCheckoutsDir(orgId: string, repoId: string): string {
  return scopeDirs(scopeName(orgId, repoId), {
    repoCacheDir: REPO_CACHE_DIR,
    indexerCacheDir: INDEXER_CACHE_DIR,
  }).checkouts
}

/**
 * The name in `checkouts/` of a checkout key: the key with each `:` replaced
 * by `-` (`rev:<sha>` is `rev-<sha>`). Java splits a classpath at each `:`,
 * so a build fails when a classpath entry is below a folder with a `:` in
 * its name (CTX-1929). A key with another character than a letter, a digit,
 * `_` or `:` throws, so that the name has no path or classpath separator, no
 * `.` (the `.scip` files of a key start with its name and a `.`), and no
 * two keys have the same name. Only the folder name changes: tokens, routes,
 * Zoekt names and store keys use the key.
 */
export function checkoutFolderName(checkoutKey: string): string {
  if (!/^[A-Za-z0-9_:]+$/.test(checkoutKey))
    throw new Error("Checkout key is not a safe folder name")
  return checkoutKey.replaceAll(":", "-")
}

/** Git working tree for a given ref checkout. */
export function repoCheckoutPath(
  orgId: string,
  repoId: string,
  checkoutKey: string = DEFAULT_CHECKOUT_KEY,
): string {
  return `${repoCheckoutsDir(orgId, repoId)}/${checkoutFolderName(checkoutKey)}`
}

/** Merged SCIP index beside the checkout directory (sibling `.scip` file). */
export function scipIndexPath(
  orgId: string,
  repoId: string,
  checkoutKey: string = DEFAULT_CHECKOUT_KEY,
): string {
  return `${repoCheckoutsDir(orgId, repoId)}/${checkoutFolderName(checkoutKey)}.scip`
}

/** Language-specific SCIP shard beside the checkout directory. */
export function scipLangShardPath(
  orgId: string,
  repoId: string,
  langId: string,
  checkoutKey: string = DEFAULT_CHECKOUT_KEY,
): string {
  return `${repoCheckoutsDir(orgId, repoId)}/${checkoutFolderName(checkoutKey)}.${langId}.scip`
}

/**
 * The folder of the last index run in a sandbox of a checkout (ADR-081),
 * beside its `.scip` files. The Zoekt phase writes the outcome of each SCIP
 * indexer (`outcome.json`) and each indexed shard (`<indexer>.scip`) in it.
 * Each SCIP phase installs its own indexer from it. Checkout GC deletes it
 * with the checkout.
 */
export function indexRunDir(
  orgId: string,
  repoId: string,
  checkoutKey: string = DEFAULT_CHECKOUT_KEY,
): string {
  return `${repoCheckoutsDir(orgId, repoId)}/${checkoutFolderName(checkoutKey)}.index-run`
}

/** True when a repo-relative path has a `.git` segment, in any letter case. */
export function hasGitSegment(path: string): boolean {
  return path.toLowerCase().split(/[\\/]/).includes(".git")
}

function notFound(): Error {
  return Object.assign(new Error("Path not found"), { code: "ENOENT" })
}

/**
 * Resolves a repo-relative path inside the checkout. A path with a `.git`
 * segment fails with ENOENT, the same as a missing path, because codesearch
 * never reads or searches inside `.git`.
 */
export function resolveSafePath(
  basePath: string,
  relativePath: string,
): string {
  const base = resolve(basePath)
  const fullPath = resolve(basePath, relativePath)
  if (fullPath !== base && !fullPath.startsWith(`${base}${sep}`)) {
    throw new Error("Path traversal is not allowed")
  }
  if (hasGitSegment(relative(base, fullPath))) throw notFound()
  return fullPath
}

/**
 * Resolves a repo-relative path to its real path. Symlinks are followed only
 * when the final target stays inside the checkout. A path or a target with a
 * `.git` segment is refused, because `.git/config` can hold a clone token. A
 * refused path fails with ENOENT, the same as a missing path. Read from the
 * returned path, not from the original one.
 */
export async function resolveContainedRealPath(
  basePath: string,
  relativePath: string,
): Promise<string> {
  const candidate = resolveSafePath(basePath, relativePath)
  const [base, resolved] = await Promise.all([
    realpath(basePath),
    realpath(candidate),
  ])
  if (resolved !== base && !resolved.startsWith(`${base}${sep}`)) {
    throw notFound()
  }
  if (hasGitSegment(relative(base, resolved))) throw notFound()
  return resolved
}

/**
 * Runs `change` on the folder `relativeDir` of a checkout, for each write,
 * link or removal of the root broker in a folder that a job can change
 * (ADR-079, decision 4). The walk opens each segment from the real checkout
 * path without following a symlink, so a symlink at any segment fails with
 * ENOENT, and the change never leaves the checkout. With `create`, a missing
 * segment is made first. On Linux, each step and `change` go through the
 * open descriptor of the folder (`/proc/self/fd/<n>`), so a segment that is
 * replaced after the walk does not move the change. Other platforms have only
 * the walk. `change` must not follow a symlink at the entries that it names.
 */
export async function inCheckoutFolder<T>(
  checkoutPath: string,
  relativeDir: string,
  change: (dir: string) => Promise<T>,
  options: { create?: boolean } = {},
): Promise<T> {
  const base = await realpath(checkoutPath)
  const parts = relative(base, resolveSafePath(base, relativeDir))
    .split(sep)
    .filter((part) => part !== "")
  const openFolder = (path: string) =>
    open(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    ).catch((error: NodeJS.ErrnoException) => {
      // A symlink (ELOOP) or a file (ENOTDIR) is not a folder of the checkout.
      if (error.code === "ELOOP" || error.code === "ENOTDIR") throw notFound()
      throw error
    })
  const linux = process.platform === "linux"
  let path = base
  let handle = await openFolder(base)
  try {
    for (const part of parts) {
      const at = join(linux ? `/proc/self/fd/${handle.fd}` : path, part)
      if (options.create)
        await mkdir(at).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error
        })
      const next = await openFolder(at)
      await handle.close()
      handle = next
      path = join(path, part)
    }
    return await change(linux ? `/proc/self/fd/${handle.fd}` : path)
  } finally {
    await handle.close()
  }
}

/**
 * Whether `relativePath` is a regular file of the checkout: `lstat` in its
 * contained folder ({@link inCheckoutFolder}), so no symlink of the
 * repository is followed out of the checkout. A missing file is not one.
 */
export async function isCheckoutFile(
  checkoutPath: string,
  relativePath: string,
): Promise<boolean> {
  return inCheckoutFolder(checkoutPath, dirname(relativePath), async (dir) =>
    (await lstat(join(dir, basename(relativePath)))).isFile(),
  ).catch(() => false)
}

/** A refusal of {@link inCheckoutFolder}, or a missing folder: nothing to change. */
export function ignoreNotFound(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
  throw error
}

/**
 * Finds each symlink in the checkout whose target is outside the checkout,
 * with the rule of `resolveContainedRealPath`. A symlink whose target does
 * not exist is checked with its target as the kernel would resolve it: each
 * existing part of the path gets its real path before a `..` applies, so
 * `d/../x` after a symlink `d` is not read as `x`. A `..` after a part that
 * does not exist counts as outside: a link that appears later (for example
 * a workspace link of the TypeScript run) can decide where it goes. The
 * caller holds the checkout lock (`withCheckoutLock`), so no other indexer changes the checkout
 * between this scan and its run. The walk does not follow
 * symlinks and skips the `.git` folder. The result holds repo-relative
 * paths, sorted.
 */
export async function findSymlinksOutsideCheckout(
  checkoutPath: string,
): Promise<string[]> {
  const base = await realpath(checkoutPath)
  const contained = (path: string | undefined) =>
    path !== undefined && (path === base || path.startsWith(`${base}${sep}`))
  const outside: string[] = []
  const pending = [base]
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      // Only `.git` itself: a name such as `pkg\.git\x` is a normal folder
      // on Linux, and pyrefly reads it.
      if (entry.name.toLowerCase() === ".git") continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        pending.push(path)
      } else if (entry.isSymbolicLink()) {
        const target = await realpath(path).catch(async () =>
          physicalPath(dir, await readlink(path)),
        )
        if (!contained(target)) outside.push(relative(base, path))
      }
    }
  }
  return outside.sort()
}

/**
 * The path that `target` names from `dir`, resolved part by part as the
 * kernel does: the existing prefix gets its real path before each `..`.
 * Undefined when a `..` follows a part that does not exist: then the path
 * depends on a file that is not there yet.
 */
async function physicalPath(
  dir: string,
  target: string,
): Promise<string | undefined> {
  let current = isAbsolute(target) ? sep : dir
  for (const part of target.split(sep)) {
    if (part === "" || part === ".") continue
    const real = await realpath(current).catch(() => undefined)
    if (real === undefined && part === "..") return undefined
    current = real ?? current
    current = part === ".." ? dirname(current) : join(current, part)
  }
  return (await realpath(current).catch(() => undefined)) ?? current
}

/** Resolves a repo-relative path to the real path of a regular file inside the checkout. */
export async function resolveSafeReadableFilePath(
  basePath: string,
  relativePath: string,
): Promise<string> {
  const resolved = await resolveContainedRealPath(basePath, relativePath)
  if (!(await stat(resolved)).isFile()) {
    throw new Error("Not a file")
  }
  return resolved
}

/**
 * Reads a regular file inside the checkout. A symlink is followed only when
 * its final target stays inside the checkout and outside `.git`. The read
 * refuses a path or a target with a `.git` segment, the same as a missing
 * path, because `.git/config` can hold a clone token. The file is opened
 * without following a symlink at its last component. On Linux, the real path
 * of the open descriptor is checked again, so a path that a checkout changes
 * after the first check is not read. Other platforms have only the first
 * check. A regular file with more than one hard link is refused like a
 * missing path.
 *
 * With `root`, a repo-relative folder, `relativePath` is relative to that
 * folder, and the real path of the file must be below the real checkout path
 * joined with `root`. Thus a root folder with a symlink at any segment holds
 * no files, and a symlink below the root folder must stay below it. The read
 * time checks above apply to this limit too.
 */
export async function readContainedFile(
  basePath: string,
  relativePath: string,
  root?: string,
): Promise<Buffer<ArrayBuffer>>
/**
 * With `maxBytes`, a file larger than the limit is not read: the result has
 * only its size, from the stat of the open descriptor.
 */
export async function readContainedFile(
  basePath: string,
  relativePath: string,
  root: string,
  maxBytes: number,
): Promise<Buffer<ArrayBuffer> | { size: number; tooLarge: true }>
export async function readContainedFile(
  basePath: string,
  relativePath: string,
  root = "",
  maxBytes?: number,
): Promise<Buffer<ArrayBuffer> | { size: number; tooLarge: true }> {
  const rootPath = resolveSafePath(basePath, root)
  const resolved = await resolveSafeReadableFilePath(
    basePath,
    relative(resolve(basePath), resolve(rootPath, relativePath)),
  )
  const base = await realpath(basePath)
  const limit = join(base, relative(resolve(basePath), rootPath))
  if (!resolved.startsWith(`${limit}${sep}`)) throw notFound()
  // O_NONBLOCK: a FIFO that a job made never blocks the open (ADR-079,
  // decision 4); the fstat below then refuses it.
  const handle = await open(
    resolved,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    if (process.platform === "linux") {
      const opened = await readlink(`/proc/self/fd/${handle.fd}`)
      if (
        !opened.startsWith(`${limit}${sep}`) ||
        hasGitSegment(relative(base, opened))
      ) {
        throw notFound()
      }
    }
    const stats = await handle.stat()
    if (!stats.isFile()) {
      throw new Error("Not a file")
    }
    // A second hard link can name a file of another folder, so the read
    // refuses it like a missing path.
    if (stats.nlink > 1) throw notFound()
    if (maxBytes !== undefined && stats.size > maxBytes) {
      return { size: stats.size, tooLarge: true }
    }
    if (maxBytes === undefined) return await handle.readFile()
    // The file can grow after the stat. Read one byte past the limit, from the
    // same descriptor, into a fixed buffer.
    const buffer = Buffer.alloc(maxBytes + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        length,
      )
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length > maxBytes) return { size: length, tooLarge: true }
    return buffer.subarray(0, length)
  } finally {
    await handle.close()
  }
}

/**
 * Lists a directory inside the checkout. `realBase` is the real path of the
 * checkout root, and `dirPath` is a real path below it that a caller resolved
 * before. The directory is opened without following a symlink at its last
 * component. On Linux, the real path of the open descriptor is checked again,
 * and the list is read through the descriptor, so a path that a checkout
 * changes after the first check is not listed. Other platforms have only the
 * first check. The list never holds a `.git` entry, in any letter case.
 */
export async function readContainedDirectory(
  realBase: string,
  dirPath: string,
): Promise<Dirent<string>[]> {
  const handle = await open(
    dirPath,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  )
  try {
    let listPath = dirPath
    if (process.platform === "linux") {
      listPath = `/proc/self/fd/${handle.fd}`
      const opened = await readlink(listPath)
      if (
        (opened !== realBase && !opened.startsWith(`${realBase}${sep}`)) ||
        hasGitSegment(relative(realBase, opened))
      ) {
        throw notFound()
      }
    }
    const entries = await readdir(listPath, { withFileTypes: true })
    return entries.filter((entry) => !hasGitSegment(entry.name))
  } finally {
    await handle.close()
  }
}

/** The size limit of a manifest that the broker parses (ADR-079, decision 4). */
const MAX_MANIFEST_BYTES = 1024 * 1024

/**
 * Reads a manifest of the checkout (a `package.json`, a `go.work`, a
 * `pom.xml`) as hostile data: with the rules of {@link readContainedFile}
 * (no symlink out, no FIFO, only a regular file) and a size limit. A file
 * above the limit fails like a file that cannot be read.
 */
export async function readCheckoutText(
  checkoutPath: string,
  relativePath: string,
): Promise<string> {
  const read = await readContainedFile(
    checkoutPath,
    relativePath,
    "",
    MAX_MANIFEST_BYTES,
  )
  if ("tooLarge" in read)
    throw new Error(
      `${relativePath} is larger than ${MAX_MANIFEST_BYTES} bytes, so it is not read`,
    )
  return read.toString("utf8")
}

/**
 * Opens a file that a job wrote, such as an output shard. A job can put a
 * symlink or a FIFO at that path, so the open never follows a symlink and
 * never blocks, and only a regular file stays open (ADR-079, decision 4). A
 * symlink fails with ELOOP, and each other kind of file with ENOTREG, as does
 * a regular file with a second hard link (another name of the same file). Read
 * and check only through the returned descriptor.
 */
export async function openJobOutputFile(path: string): Promise<FileHandle> {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const stats = await handle.stat()
    if (!stats.isFile() || stats.nlink > 1)
      throw Object.assign(new Error(`${path} is not a regular file`), {
        code: "ENOTREG",
      })
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

/**
 * Reads a file that a job wrote, with the rules of {@link openJobOutputFile}.
 * With `maxBytes`, a larger file fails with EFBIG.
 */
export async function readJobOutputFile(
  path: string,
  maxBytes?: number,
): Promise<Buffer> {
  const handle = await openJobOutputFile(path)
  try {
    if (maxBytes !== undefined && (await handle.stat()).size > maxBytes)
      throw Object.assign(new Error(`${path} is larger than ${maxBytes}`), {
        code: "EFBIG",
      })
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

/**
 * Writes the file `relativePath` below the folder `root` as the broker writes
 * into a folder that a job can change (ADR-079, decision 4), with the rules
 * of {@link inCheckoutFolder}. The new file is written beside the old entry
 * and renamed over it, so a symlink or a FIFO at the entry is replaced, never
 * followed.
 */
export async function replaceCheckoutFile(
  root: string,
  relativePath: string,
  content: string | Uint8Array,
): Promise<void> {
  resolveSafePath(root, relativePath)
  await inCheckoutFolder(root, dirname(relativePath), async (dir) => {
    const temporaryPath = join(dir, `.ctxpipe-${randomUUID()}.tmp`)
    await writeFile(temporaryPath, content, { flag: "wx" })
    try {
      await rename(temporaryPath, join(dir, basename(relativePath)))
    } catch (error) {
      await rm(temporaryPath, { force: true })
      throw error
    }
  })
}
