// Rejects a workflow job whose runner label has no stated reason.
//
// The default `runs-on` in .github/workflows is the free GitHub-hosted arm64
// runner `ubuntu-<version>-arm` (ADR-065). The repository is public, so it
// costs nothing. A laptop runs linux/arm64 containers, so CI runs the same
// platform. The weekly dependency batch moves the version to the next image.
// Each other label (a Blacksmith label, an x64 label, `ubuntu-latest`, an
// expression) needs a reason comment on the line of `runs-on` or on the line
// before: `# runner: <reason>`.
//
// Usage: node scripts/ci/check-runners.mjs [directory]   (default .github/workflows)

import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const directory = resolve(process.argv[2] ?? ".github/workflows")
const root = fileURLToPath(new URL("../..", import.meta.url))
const failures = []

for (const name of readdirSync(directory).sort()) {
  if (!/\.ya?ml$/.test(name)) continue
  const lines = readFileSync(join(directory, name), "utf8").split("\n")
  lines.forEach((line, index) => {
    const match = line.match(/^\s*runs-on:\s*(.*)$/)
    if (!match) return
    const value = match[1].replace(/\s+#.*$/, "").trim()
    if (/^ubuntu-\d+\.\d+-arm$/.test(value)) return
    if (/#\s*runner:[ \t]*\S/.test(`${lines[index - 1] ?? ""}\n${line}`))
      return
    failures.push(
      `${join(directory, name).replace(`${root}/`, "")}:${index + 1}: runs-on "${value}" is not the GitHub-hosted arm64 runner. Use ubuntu-26.04-arm, or add "# runner: <reason>" (ADR-065).`,
    )
  })
}

if (failures.length > 0) {
  console.error(failures.join("\n"))
  process.exit(1)
}
