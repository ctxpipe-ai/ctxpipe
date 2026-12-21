import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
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
 * Write through a temp file and a rename. The memory repair can run in two
 * processes at once (a session hook and an MCP server). A reader then sees the
 * old or the new file, never a partial one that parses as an empty object.
 * Writes go to the target of a symlink, so the link stays. The temp file has a
 * random name and is created only when it does not exist, so a planted file or
 * link at that name is never written through.
 */
function writeFileAtomic(
  path: string,
  content: string,
  executable = false,
): void {
  const target = existsSync(path) ? realpathSync(path) : path
  mkdirSync(dirname(target), { recursive: true })
  const temp = `${target}.${randomUUID()}.tmp`
  writeFileSync(temp, content, {
    encoding: "utf8",
    flag: "wx",
    mode: existsSync(target)
      ? statSync(target).mode
      : executable
        ? 0o755
        : 0o666,
  })
  try {
    renameSync(temp, target)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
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
 * The text of the file of a step, null when there is no file, or undefined
 * when the step leaves the file as it is. With `noLinkIn`, the read follows
 * no link: the open file must be the plain file of that name in its folder,
 * so a link swapped in during the read cannot bring the text of another file
 * into the repository.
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
  return inFolderOf(root, op.path, false, (name, inPlace) => {
    let fd: number
    try {
      fd = openSync(name, "r")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    }
    try {
      const open = fstatSync(fd)
      const named = lstatSync(name)
      const same =
        open.isFile() &&
        named.isFile() &&
        open.ino === named.ino &&
        open.dev === named.dev
      if (!same) return undefined
      const text = readFileSync(fd, "utf8")
      inPlace()
      return text
    } finally {
      closeSync(fd)
    }
  })
}

/** A write in the held folder of the file: it replaces the file itself. */
function writeInFolder(
  root: string,
  path: string,
  content: string,
  executable: boolean,
): void {
  const done = inFolderOf(root, path, true, (name, inPlace) => {
    const temp = `${name}.${randomUUID()}.tmp`
    let mode = executable ? 0o755 : 0o666
    try {
      const named = lstatSync(name)
      if (named.isFile()) mode = named.mode
    } catch {
      // A new file.
    }
    writeFileSync(temp, content, { encoding: "utf8", flag: "wx", mode })
    try {
      inPlace()
      renameSync(temp, name)
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
    return true
  })
  if (!done)
    throw new Error(
      `${path} is in a folder that init cannot hold on this platform, so init did not change it.`,
    )
}

/**
 * A removal of a plain file in its held folder, when `goes` takes its text
 * (or always, with no `goes`). The step reads the file there, and removes it only while the name
 * still names that same file. False when nothing goes.
 */
function removeInFolder(
  root: string,
  path: string,
  goes: ((text: string) => boolean) | undefined,
): boolean {
  return (
    inFolderOf(root, path, false, (name, inPlace) => {
      let fd: number
      try {
        fd = openSync(name, "r")
      } catch {
        return false
      }
      let file: ReturnType<typeof fstatSync>
      try {
        file = fstatSync(fd)
        const named = lstatSync(name)
        if (
          !file.isFile() ||
          !named.isFile() ||
          named.ino !== file.ino ||
          named.dev !== file.dev
        )
          return false
        if (goes && !goes(readFileSync(fd, "utf8"))) return false
      } finally {
        closeSync(fd)
      }
      inPlace()
      const now = lstatSync(name)
      if (now.ino !== file.ino || now.dev !== file.dev) return false
      unlinkSync(name)
      return true
    }) ?? false
  )
}

/** The new text of a write operation, or null when the file stays as it is. */
function plannedWrite(op: Operation): string | null {
  if (op.type === "write-json") {
    const text = op.noLinkIn ? readStepFile(op) : undefined
    if (op.noLinkIn && text === undefined) return null
    const existing = op.noLinkIn
      ? parseJsonObject(text ?? null)
      : readJsonObject(op.path)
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
  if (op.type === "write-text") {
    const previous = readStepFile(op)
    if (previous === undefined) return null
    if (previous !== null && op.skipIfExists) return null
    const next = op.content(previous)
    return next === previous ? null : next
  }
  return null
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
    if (op.noLinkIn) writeInFolder(op.noLinkIn, op.path, next, executable)
    else writeFileAtomic(op.path, next, executable)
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
