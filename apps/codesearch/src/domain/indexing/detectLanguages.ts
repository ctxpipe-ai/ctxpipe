import type { Dirent } from "node:fs"
import { lstat, realpath } from "node:fs/promises"
import { join } from "node:path"

import { readContainedDirectory } from "../repositories/paths.js"

/** The SCIP indexers, in the order of an index run. */
export const SCIP_INDEXER_IDS = [
  "go",
  "typescript",
  "python",
  "java",
  "rust",
  "clang",
  "ruby",
  "dotnet",
  "dart",
  "php",
  "debian",
] as const

export type ScipIndexerId = (typeof SCIP_INDEXER_IDS)[number]

export const SKIP_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "vendor",
  "target",
  "dist",
  "build",
  ".next",
  ".turbo",
  "__pycache__",
  ".venv",
  "venv",
  "Pods",
])

const MAX_ENTRIES = 20_000
const MAX_DEPTH = 8

const EXACT_FILE_MARKERS: ReadonlyArray<{
  name: string
  indexer: ScipIndexerId
}> = [
  { name: "go.mod", indexer: "go" },
  { name: "tsconfig.json", indexer: "typescript" },
  { name: "jsconfig.json", indexer: "typescript" },
  { name: "pyproject.toml", indexer: "python" },
  { name: "setup.py", indexer: "python" },
  { name: "requirements.txt", indexer: "python" },
  { name: "setup.cfg", indexer: "python" },
  { name: "pom.xml", indexer: "java" },
  { name: "build.gradle", indexer: "java" },
  { name: "build.gradle.kts", indexer: "java" },
  { name: "settings.gradle", indexer: "java" },
  { name: "settings.gradle.kts", indexer: "java" },
  { name: "Cargo.toml", indexer: "rust" },
  { name: "compile_commands.json", indexer: "clang" },
  { name: "CMakeLists.txt", indexer: "clang" },
  { name: "pubspec.yaml", indexer: "dart" },
  { name: "composer.json", indexer: "php" },
]

const EXTENSION_MARKERS: ReadonlyArray<{
  extension: string
  indexer: ScipIndexerId
}> = [
  // scip-ruby (Sorbet) reads only .rb and .rbi files. A Gemfile, a gemspec
  // or a rake file with no such file makes it exit 1.
  { extension: ".rb", indexer: "ruby" },
  { extension: ".rbi", indexer: "ruby" },
  { extension: ".csproj", indexer: "dotnet" },
  { extension: ".sln", indexer: "dotnet" },
  { extension: ".vbproj", indexer: "dotnet" },
  { extension: ".fsproj", indexer: "dotnet" },
  { extension: ".php", indexer: "php" },
  { extension: ".scala", indexer: "java" },
  { extension: ".kt", indexer: "java" },
  { extension: ".kts", indexer: "java" },
]

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "ENOENT"
  )
}

function noteFile(found: Set<ScipIndexerId>, name: string): void {
  for (const marker of EXACT_FILE_MARKERS) {
    if (name === marker.name) found.add(marker.indexer)
  }
  for (const marker of EXTENSION_MARKERS) {
    if (name.endsWith(marker.extension)) found.add(marker.indexer)
  }
}

/**
 * Detect SCIP indexer families present under a checkout.
 * Breadth-first walk with bounded depth/entry caps; skips common junk dirs.
 * TypeScript is selected by any `tsconfig.json` / `jsconfig.json`; the
 * indexer picks the projects (see `typeScriptProjects.ts`).
 * Unexpected I/O errors propagate; missing checkout returns [].
 */
export async function detectLanguages(
  checkoutPath: string,
): Promise<ScipIndexerId[]> {
  // lstat, and contained folder lists: the scan never follows a symlink that
  // a job wrote (ADR-079, decision 4), and it reads no file content.
  let rootStat: Awaited<ReturnType<typeof lstat>>
  try {
    rootStat = await lstat(checkoutPath)
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
  if (!rootStat.isDirectory()) return []
  const realCheckout = await realpath(checkoutPath)

  const found = new Set<ScipIndexerId>()

  let entriesScanned = 0
  const queue: Array<{ dir: string; depth: number }> = [
    { dir: realCheckout, depth: 0 },
  ]

  while (queue.length > 0 && entriesScanned < MAX_ENTRIES) {
    const current = queue.shift()
    if (!current || current.depth > MAX_DEPTH) continue

    let entries: Dirent[]
    try {
      entries = await readContainedDirectory(realCheckout, current.dir)
    } catch (error) {
      if (isEnoent(error)) continue
      throw error
    }

    entries.sort((a, b) => a.name.localeCompare(b.name))

    const childDirs: string[] = []
    for (const entry of entries) {
      if (entriesScanned >= MAX_ENTRIES) break
      entriesScanned += 1

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue
        if (entry.name === "debian") found.add("debian")
        childDirs.push(join(current.dir, entry.name))
        continue
      }

      if (entry.isFile()) noteFile(found, entry.name)
    }

    if (current.depth < MAX_DEPTH) {
      for (const child of childDirs) {
        queue.push({ dir: child, depth: current.depth + 1 })
      }
    }
  }

  return SCIP_INDEXER_IDS.filter((id) => found.has(id))
}
