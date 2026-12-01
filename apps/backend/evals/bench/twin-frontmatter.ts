/**
 * The frontmatter of the corpus for the source twin of the arm `tools`
 * (`source_twin.py`), as one JSON file.
 *
 * The mirrors write the frontmatter with the `yaml` package, so this script
 * reads it with the same package. The twin runs in a plain Python image of
 * each trial and reads this file with the `json` module: it has no YAML
 * parser of its own. `corpus.py` runs this script once for each corpus view.
 *
 *   bun twin-frontmatter.ts <corpus folder with github/ and chat/> <out.json>
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"

import { parse } from "yaml"

/** The metadata of a Markdown file of the context repo, or null with no frontmatter. */
export function frontmatterOf(text: string): unknown {
  if (!text.startsWith("---\n")) return null
  const end = text.indexOf("\n---\n", 3)
  if (end < 0) return null
  return parse(text.slice(4, end)) ?? {}
}

/** The metadata of each Markdown file below `github/` and `chat/` of `data`, by its path in `data`. */
export function twinFrontmatter(data: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const part of ["github", "chat"]) {
    const files = readdirSync(join(data, part), {
      recursive: true,
      withFileTypes: true,
    })
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".md")) continue
      const path = join(file.parentPath, file.name)
      const meta = frontmatterOf(readFileSync(path, "utf8"))
      if (meta !== null) out[relative(data, path)] = meta
    }
  }
  return out
}

if (import.meta.main) {
  const [data, target] = process.argv.slice(2)
  if (!data || !target)
    throw new Error("usage: bun twin-frontmatter.ts <corpus folder> <out.json>")
  writeFileSync(target, JSON.stringify(twinFrontmatter(data)))
}
