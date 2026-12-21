import { spawnSync } from "node:child_process"
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { basename, dirname, join, relative, sep } from "node:path"

import type { JsonObject } from "./mcp/json.js"
import { isObject, parseJsonObject } from "./mcp/json.js"
import type { Operation } from "./mcp/mcp-operations.js"
import { relativePath } from "./mcp/paths.js"

export type ApplyOperationResult =
  | {
      status: "written" | "unchanged" | "created" | "skipped" | "removed"
      path: string
    }
  | { status: "ran" | "manual"; detail: string }

type ApplyResult = {
  status: "ok"
  operations: ApplyOperationResult[]
}

export function readJsonObject(path: string): JsonObject {
  return parseJsonObject(existsSync(path) ? readFileSync(path, "utf8") : null)
}

/**
 * Whether the file exists and has text that is not a JSON object, for
 * example because of a comment or a typo. An empty file, or one with only
 * white space, holds no user data: init writes it as {} (lead decision).
 */
export function isUnreadableJson(path: string): boolean {
  if (!existsSync(path)) return false
  try {
    const text = readFileSync(path, "utf8")
    return text.trim() !== "" && !isObject(JSON.parse(text))
  } catch {
    return true
  }
}

/**
 * Whether the operation would write over a file that is not valid JSON.
 * A write-json reads such a file as {}. A write that keeps {} as it is
 * (a strip of a legacy entry) changes nothing, so it does not count.
 */
export function writesOverUnreadableJson(op: Operation): boolean {
  return (
    op.type === "write-json" &&
    isUnreadableJson(op.path) &&
    JSON.stringify(op.content({})) !== "{}"
  )
}

/** For a file that is not valid JSON, change nothing and name the step. */
export function withoutUnreadableJsonWrite(
  op: Operation,
  cwd: string,
): Operation {
  if (op.type !== "write-json" || !writesOverUnreadableJson(op)) return op
  const file = relativePath(op.path, cwd)
  return {
    type: "manual",
    description: `change nothing in ${file}: it is not valid JSON`,
    detail: `${file} is not valid JSON, so init did not change it. Fix the file, and run init again.`,
  }
}

export function applyOperations(operations: Operation[]): ApplyResult {
  const results: ApplyOperationResult[] = []
  for (const op of operations) {
    results.push(applyOperation(op))
  }
  return { status: "ok", operations: results }
}

/**
 * Write into the file itself, so its owner, mode and ACL stay. A write goes to
 * the target of a symlink, so the link stays. A new file is made only when no
 * file or link has the name. The memory repair can run in two processes at
 * once (a session hook and an MCP server): see `writeOpenFile` for what a
 * reader sees.
 */
function writeFileInPlace(
  path: string,
  content: string,
  executable = false,
): void {
  mkdirSync(dirname(path), { recursive: true })
  let fd: number
  try {
    fd = openSync(path, "wx", executable ? 0o755 : 0o666)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK)
  }
  try {
    if (!fstatSync(fd).isFile())
      throw new Error(`${path} is not a plain file, so init did not change it.`)
    // A second hard link can tie the file to another file, such as a home
    // file to a repository file.
    if (fstatSync(fd).nlink > 1)
      throw new Error(
        `${path} has a second hard link, so init did not change it. Remove the link and run init again.`,
      )
    writeOpenFile(fd, content)
  } finally {
    closeSync(fd)
  }
}

/**
 * Write `content` into the open file: the new text, filled with blanks up to
 * the old length, from the start of the file, and then a cut to the new
 * text. POSIX makes one write to a regular file atomic for a reader, so when
 * the first call writes all of it, a reader in another process sees the old
 * text, the new text, or the new text with blanks at the end, which parse the
 * same. Only a short call (a full disk or a signal) can show a mix of the two
 * texts until the next call completes it.
 */
function writeOpenFile(fd: number, content: string): void {
  const text = Buffer.from(content, "utf8")
  const old = fstatSync(fd).size
  const filled =
    old > text.length
      ? Buffer.concat([text, Buffer.alloc(old - text.length, " ")])
      : text
  let done = 0
  while (done < filled.length)
    done += writeSync(fd, filled, done, filled.length - done, done)
  ftruncateSync(fd, text.length)
}

/** Whether `path` is a symlink. */
export function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/** Whether `path`, or a folder between it and `root`, is a symlink. */
export function linkOnPath(root: string, path: string): boolean {
  for (let at = path; at.startsWith(`${root}${sep}`); at = dirname(at))
    if (isLink(at)) return true
  return false
}

/**
 * Runs `fn` with the name of the file in the folder of `path`, which is the
 * working folder while `fn` runs. The process holds that folder, so a folder
 * name that another process swaps for a link later cannot move the step. The
 * folder must be the folder of that name in `root`, with no link on the way.
 * Null when the folder does not exist and `create` is false, or when the
 * platform cannot hold the folder.
 */
function inFolderOf<T>(
  root: string,
  path: string,
  create: boolean,
  fn: (name: string, inPlace: () => void) => T,
): T | null {
  const folder = dirname(path)
  // On Windows, Node resolves a relative name against the path of the working
  // folder, so a junction can still move a step in a folder below the root:
  // there the step changes nothing.
  if (process.platform === "win32" && folder !== root) return null
  if (linkOnPath(root, folder))
    throw new Error(
      `${path} is in a linked folder, so init did not change it. Run init again.`,
    )
  if (!existsSync(folder)) {
    if (!create) return null
    mkdirSync(folder, { recursive: true })
  }
  const expected = join(realpathSync(root), relative(root, folder))
  const previous = process.cwd()
  process.chdir(folder)
  // The held folder can be moved out of the repository by another process.
  // Each step checks its place again right before and after it changes a
  // file, and stops when the folder moved.
  // The folder at the expected path must be the held folder itself, by its
  // device and inode, with no link on the way.
  const inPlace = () => {
    const held = statSync(".")
    let there: ReturnType<typeof lstatSync> | undefined
    try {
      there = lstatSync(expected)
    } catch {
      there = undefined
    }
    if (
      !there ||
      there.isSymbolicLink() ||
      there.ino !== held.ino ||
      there.dev !== held.dev ||
      linkOnPath(root, folder)
    )
      throw new Error(
        `${path} is in a folder that moved or is linked, so init stopped. Run init again.`,
      )
  }
  try {
    inPlace()
    const result = fn(basename(path), inPlace)
    inPlace()
    return result
  } finally {
    process.chdir(previous)
  }
}

/**
 * The plain file of `name` in the working folder, opened: the open file must
 * be the file of that name, so a link swapped in cannot bring another file.
 * Null when there is no file, undefined when the name is no plain file.
 */
function openPlain(
  name: string,
): { fd: number; ino: number; dev: number } | null | undefined {
  let fd: number
  try {
    // No block on a FIFO, and no link: the checks below refuse both.
    fd = openSync(
      name,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    return undefined
  }
  const open = fstatSync(fd)
  let named: ReturnType<typeof lstatSync> | undefined
  try {
    named = lstatSync(name)
  } catch {
    named = undefined
  }
  if (
    !open.isFile() ||
    !named?.isFile() ||
    open.ino !== named.ino ||
    open.dev !== named.dev
  ) {
    closeSync(fd)
    return undefined
  }
  return { fd, ino: open.ino, dev: open.dev }
}

/** Whether `name` in the working folder is still the file that was opened. */
function stillSame(
  name: string,
  file: { ino: number; dev: number } | null,
): boolean {
  try {
    const now = lstatSync(name)
    return !!file && now.ino === file.ino && now.dev === file.dev
  } catch {
    return file === null
  }
}

/**
 * The text of the plain file of `name` in the working folder, with its
 * identity; null when there is no file, undefined when it is no plain file.
 */
function readPlain(name: string):
  | {
      text: string
      file: { ino: number; dev: number } | null
    }
  | undefined {
  const opened = openPlain(name)
  if (opened === undefined) return undefined
  if (opened === null) return { text: "", file: null }
  try {
    return { text: readFileSync(opened.fd, "utf8"), file: opened }
  } finally {
    closeSync(opened.fd)
  }
}

/**
 * The text of the file of a step for the plan, null when there is no file,
 * or undefined when the step leaves the file as it is. With `noLinkIn`, the
 * read follows no link (see `inFolderOf`).
 */
function readStepFile(op: {
  path: string
  noLinkIn?: string
}): string | null | undefined {
  const root = op.noLinkIn
  if (!root) return existsSync(op.path) ? readFileSync(op.path, "utf8") : null
  // A folder that the platform cannot hold: the step leaves the file.
  if (process.platform === "win32" && dirname(op.path) !== root)
    return undefined
  return inFolderOf(root, op.path, false, (name) => {
    const read = readPlain(name)
    return read === undefined ? undefined : read.file ? read.text : null
  })
}

/**
 * A protected write: in the held folder of the file, it opens the file with
 * no link, reads it, and writes the new text into that same open file. So
 * the owner, the mode and the ACL of the file stay, and a swap of the name
 * cannot bring another file. A file with a second hard link stays as it is.
 * A new file is made only when no file has the name. False when the file
 * stays as it is.
 */
function writeInFolder(
  root: string,
  op: Extract<Operation, { type: "write-json" | "write-text" }>,
): boolean {
  if (process.platform === "win32" && dirname(op.path) !== root) return false
  const { O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDWR, O_WRONLY } =
    constants
  return (
    inFolderOf(root, op.path, true, (name, inPlace) => {
      let fd: number | null
      try {
        fd = openSync(name, O_RDWR | O_NONBLOCK | O_NOFOLLOW)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false
        fd = null
      }
      try {
        if (fd !== null) {
          // The name must still be the plain file that is open: Windows has
          // no O_NOFOLLOW.
          const file = fstatSync(fd)
          const named = lstatSync(name, { throwIfNoEntry: false })
          if (
            !file.isFile() ||
            file.nlink !== 1 ||
            !named?.isFile() ||
            named.ino !== file.ino ||
            named.dev !== file.dev
          )
            return false
        }
        const next = nextText(op, fd === null ? null : readFileSync(fd, "utf8"))
        if (next === null) return false
        inPlace()
        if (fd === null) {
          try {
            fd = openSync(
              name,
              O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW,
              op.type === "write-text" && op.executable ? 0o755 : 0o666,
            )
          } catch {
            throw new Error(
              `${op.path} changed while init ran, so init stopped. Run init again.`,
            )
          }
        }
        writeOpenFile(fd, next)
        return true
      } finally {
        if (fd !== null) closeSync(fd)
      }
    }) ?? false
  )
}

/**
 * A removal of a plain file in its held folder, when `goes` takes its text
 * (or always, with no `goes`). It removes the file only while the name still
 * names the file that it read. False when nothing goes.
 */
function removeInFolder(
  root: string,
  path: string,
  goes: ((text: string) => boolean) | undefined,
): boolean {
  return (
    inFolderOf(root, path, false, (name, inPlace) => {
      const read = readPlain(name)
      if (!read?.file) return false
      if (goes && !goes(read.text)) return false
      inPlace()
      if (!stillSame(name, read.file)) return false
      unlinkSync(name)
      return true
    }) ?? false
  )
}

/** The new text of a write step from the text of its file, or null for no change. */
function nextText(
  op: Extract<Operation, { type: "write-json" | "write-text" }>,
  previous: string | null,
): string | null {
  if (op.type === "write-json") {
    const existing = parseJsonObject(previous)
    const next = op.content(existing)
    // Equal in content: keep the file with its own format.
    if (previous !== null && JSON.stringify(next) === JSON.stringify(existing))
      return null
    return `${JSON.stringify(next, null, 2)}\n`
  }
  if (previous !== null && op.skipIfExists) return null
  const next = op.content(previous)
  return next === previous ? null : next
}

/** The new text of a write operation, or null when the file stays as it is. */
function plannedWrite(op: Operation): string | null {
  if (op.type !== "write-json" && op.type !== "write-text") return null
  if (op.type === "write-json" && !op.noLinkIn) {
    const existing = readJsonObject(op.path)
    const next = op.content(existing)
    // Equal in content: keep the file with its own format.
    if (
      existsSync(op.path) &&
      JSON.stringify(next) === JSON.stringify(existing)
    ) {
      return null
    }
    return `${JSON.stringify(next, null, 2)}\n`
  }
  const previous = readStepFile(op)
  return previous === undefined ? null : nextText(op, previous)
}

export function entryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/** Whether applying the operation changes a file or runs a step. */
export function operationChanges(op: Operation): boolean {
  if (op.type === "write-json" || op.type === "write-text") {
    return plannedWrite(op) !== null
  }
  if (op.type === "mkdir") return !existsSync(op.path)
  if (op.type === "remove-path") return existsSync(op.path)
  if (op.type === "symlink") return !isLinkTo(op.path, op.target)
  return true
}

function isLinkTo(path: string, target: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink() && readlinkSync(path) === target
  } catch {
    return false
  }
}

export function applyOperation(op: Operation): ApplyOperationResult {
  if ((op.type === "write-json" || op.type === "write-text") && op.noLinkIn) {
    const written = writeInFolder(op.noLinkIn, op)
    return { status: written ? "written" : "unchanged", path: op.path }
  }
  if (op.type === "write-json" || op.type === "write-text") {
    const next = plannedWrite(op)
    if (next === null) {
      const skipped = op.type === "write-text" && op.skipIfExists
      return { status: skipped ? "skipped" : "unchanged", path: op.path }
    }
    const executable = op.type === "write-text" && op.executable === true
    if (op.type === "write-text" && op.createOnly) {
      mkdirSync(dirname(op.path), { recursive: true })
      try {
        // An exclusive create follows no link and replaces no file.
        writeFileSync(op.path, next, { encoding: "utf8", flag: "wx" })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          return { status: "unchanged", path: op.path }
        throw error
      }
      return { status: "written", path: op.path }
    }
    writeFileInPlace(op.path, next, executable)
    return { status: "written", path: op.path }
  }
  if (op.type === "mkdir") {
    if (existsSync(op.path)) {
      return { status: "unchanged", path: op.path }
    }
    mkdirSync(op.path, { recursive: true })
    return { status: "created", path: op.path }
  }
  if (op.type === "remove-path") {
    if (op.noLinkIn) {
      const removed = removeInFolder(op.noLinkIn, op.path, op.onlyIfText)
      return { status: removed ? "removed" : "unchanged", path: op.path }
    }
    if (!existsSync(op.path) || (op.onlyIf && !op.onlyIf())) {
      return { status: "unchanged", path: op.path }
    }
    rmSync(op.path, { recursive: true, force: true })
    return { status: "removed", path: op.path }
  }
  if (op.type === "symlink") {
    if (entryExists(op.path)) return { status: "unchanged", path: op.path }
    mkdirSync(dirname(op.path), { recursive: true })
    symlinkSync(op.target, op.path, "dir")
    return { status: "created", path: op.path }
  }
  if (op.type === "run") {
    const command = op.command[0]
    if (!command) throw new Error("Cannot run an empty command")
    const result = spawnSync(command, op.command.slice(1), {
      encoding: "utf8",
      stdio: "pipe",
      env: op.env ? { ...process.env, ...op.env } : undefined,
    })
    if (result.status !== 0) {
      throw new Error(
        `${op.command.join(" ")} failed: ${result.stderr || result.stdout}`,
      )
    }
    return { status: "ran", detail: op.command.join(" ") }
  }
  return { status: "manual", detail: op.detail }
}
