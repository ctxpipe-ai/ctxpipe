import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { root, serve, step } from "./shared.mjs"

// The secret scrubber of the OrgBench judge (packages/orgbench/src/scrub.ts):
// the Kingfisher binary at the version and the hashes of requirements.txt. It
// installs only that package, not Harbor, in a folder for each version. Its
// test reads the path in ORGBENCH_SCRUBBER.
await serve(import.meta.url, () => {
  const lock = readFileSync(
    join(root, "packages/orgbench/runner/requirements.txt"),
    "utf8",
  )
  const pin = /^kingfisher-bin==(\S+) \\\n(?: {4}--hash=\S+(?: \\)?\n)+/m.exec(
    lock,
  )
  if (!pin)
    throw new Error("No kingfisher-bin with hashes in requirements.txt.")
  const folder = join(homedir(), ".cache/ctxpipe", `kingfisher-${pin[1]}`)
  const binary = join(folder, "bin", "kingfisher")
  if (!existsSync(binary)) {
    const fix = "Install Python 3.11 or newer with venv and pip."
    step("python3", ["-m", "venv", folder], fix)
    const requirement = join(folder, "requirement.txt")
    writeFileSync(requirement, pin[0])
    step(
      join(folder, "bin", "pip"),
      [
        "install",
        "--quiet",
        "--disable-pip-version-check",
        "--no-deps",
        "--only-binary=:all:",
        "--require-hashes",
        "-r",
        requirement,
      ],
      fix,
    )
  }
  process.env.ORGBENCH_SCRUBBER = binary
})
