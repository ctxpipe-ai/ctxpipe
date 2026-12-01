import { join, posix } from "node:path"

import { readCheckoutText } from "../repositories/paths.js"
import { findBuildFiles } from "./buildRoots.js"

/**
 * One scip-go run: the module folder, and the folder of the `go.work` that
 * uses the module, if one does. Both are relative to the checkout (`""` is
 * the checkout root).
 */
type GoRun = { module: string; workspace?: string }

/**
 * The scip-go runs that index all Go modules of a checkout, one run for each
 * module, so that the memory of a run is that of one module.
 *
 * - A module that a `go.work` uses runs from the `go.work` folder, so that it
 *   sees the other modules of the workspace.
 * - A module that no `go.work` uses runs from its own folder.
 *
 * The pattern `./...` of a module does not go into a nested module, so each
 * package is indexed once. As in the Go tool, folders that start with `.` or
 * `_`, `testdata` and `vendor` are not read, and neither are the other
 * skipped folders. A `use` path outside the checkout is not a run.
 */
export async function findGoRuns(checkoutPath: string): Promise<GoRun[]> {
  const modules: string[] = []
  const workspaceOf = new Map<string, string>()
  const files = await findBuildFiles(
    checkoutPath,
    new Set(["go.mod", "go.work"]),
    (name) => name === "testdata" || name.startsWith("_"),
  )
  for (const { dir, name } of files) {
    if (name === "go.mod") {
      modules.push(dir)
      continue
    }
    const source = await readCheckoutText(checkoutPath, posix.join(dir, name))
    for (const use of workspaceUses(source)) {
      if (posix.isAbsolute(use)) continue
      const module = posix.join(dir || ".", use).replace(/\/+$/, "")
      if (module === ".." || module.startsWith("../")) continue
      workspaceOf.set(module === "." ? "" : module, dir)
    }
  }

  return modules.sort().map((module) => {
    const workspace = workspaceOf.get(module)
    return workspace === undefined ? { module } : { module, workspace }
  })
}

/**
 * The `use` paths of a `go.work`, in the one-line and the block form. A go.work
 * has only `//` comments, and a `//` in a quoted path is not a comment.
 */
function workspaceUses(source: string): string[] {
  const uses: string[] = []
  let inBlock = false
  for (const line of source.split("\n")) {
    const tokens = [
      ...line.matchAll(/"(?:[^"\\]|\\.)*"|`[^`]*`|\/\/.*|[^\s"`]+/g),
    ]
      .map(([token]) => token)
      .filter((token) => !token.startsWith("//"))
    if (inBlock) {
      if (tokens[0] === ")") inBlock = false
      else if (tokens[0] !== undefined) uses.push(unquote(tokens[0]))
    } else if (tokens[0] === "use" && tokens[1] === "(") {
      inBlock = true
    } else if (tokens[0] === "use" && tokens[1] !== undefined) {
      uses.push(unquote(tokens[1]))
    }
  }
  return uses
}

/**
 * A `use` path as the Go tool reads it: a raw string between back quotes, or
 * an interpreted string between double quotes with Go escapes (`\x` and octal
 * escapes are bytes of the UTF-8 text).
 */
function unquote(path: string): string {
  if (/^`.*`$/.test(path)) return path.slice(1, -1)
  if (!/^".*"$/.test(path)) return path
  const escapes: Record<string, string> = {
    a: "\x07",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
  }
  const encoder = new TextEncoder()
  const bytes: number[] = []
  const parts =
    /\\(?:x([0-9a-fA-F]{2})|([0-7]{3})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|(.))|([^\\]+)/gsu
  for (const [, hex, octal, u4, u8, other, plain] of path
    .slice(1, -1)
    .matchAll(parts)) {
    if (hex !== undefined) bytes.push(Number.parseInt(hex, 16))
    else if (octal !== undefined) bytes.push(Number.parseInt(octal, 8))
    else {
      const code = u4 ?? u8
      const text =
        code !== undefined
          ? String.fromCodePoint(Number.parseInt(code, 16))
          : (plain ?? escapes[other as string] ?? other)
      bytes.push(...encoder.encode(text))
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}
