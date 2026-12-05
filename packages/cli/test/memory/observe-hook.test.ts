import { readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

/** Each module specifier of a static import, an export-from, or a dynamic import. */
function specifiers(file: string): string[] {
  const text = readFileSync(file, "utf8")
  return [...text.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
    (match) => match[1] ?? "",
  )
}

describe("memory/observe-hook", () => {
  it("imports only node builtins and repository files, so a stale node_modules cannot stop the hook", () => {
    const SRC = join(dirname(fileURLToPath(import.meta.url)), "../../src")
    const seen = new Set<string>()
    const outside: string[] = []
    const queue = [join(SRC, "memory/observe-hook.ts")]
    for (let file = queue.pop(); file; file = queue.pop()) {
      if (seen.has(file)) continue
      seen.add(file)
      for (const spec of specifiers(file)) {
        if (spec.startsWith("node:")) continue
        if (!spec.startsWith("./") && !spec.startsWith("../")) {
          outside.push(`${relative(SRC, file)}: ${spec}`)
          continue
        }
        queue.push(join(dirname(file), spec.replace(/\.js$/, ".ts")))
      }
    }
    expect(outside).toEqual([])
    // The walk reached the capture code, so it read the real graph.
    expect([...seen].map((file) => relative(SRC, file))).toContain(
      "memory/capture.ts",
    )
  })
})
