import { execFileSync } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { dirname, join } from "node:path"

import type { DoctorCheck } from "./run-meta.js"

/**
 * Codex reads the AGENTS.md files from the repository root to the folder of the
 * session, and only the first 32 KiB of them together (`project_doc_max_bytes`).
 * Other hosts load the same files in each session, so their size is a cost of
 * each session too.
 */
const CODEX_LIMIT = 32 * 1024

const kib = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`

/**
 * The AGENTS.md files that a session can load: tracked, untracked and ignored
 * ones (an agent reads an ignored file too), but none in node_modules, where no
 * session runs.
 */
function agentsFiles(repoRoot: string): string[] {
  try {
    return (
      execFileSync(
        "git",
        [
          // -z keeps a path with other letters as it is (no quoting).
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--",
          "AGENTS.md",
          "**/AGENTS.md",
        ],
        {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        },
      )
        .split("\0")
        // No session runs in node_modules, and a tracked file that is deleted
        // but not staged is not loaded.
        .filter(
          (f) =>
            f &&
            !/(^|\/)node_modules\//.test(f) &&
            existsSync(join(repoRoot, f)),
        )
    )
  } catch {
    return []
  }
}

/**
 * The largest set of AGENTS.md files that one session loads, against the Codex
 * limit. It warns from 90% of the limit, so that a team moves component rules
 * to a doc that agents read on demand before Codex loses text.
 */
export function instructionSizeCheck(repoRoot: string): DoctorCheck {
  const files = agentsFiles(repoRoot)
  const size = new Map(
    files.map((f) => [dirname(f), statSync(join(repoRoot, f)).size] as const),
  )
  const sets = [...size.keys()]
    .map((folder) => {
      let bytes = 0
      for (let d = folder; ; d = dirname(d)) {
        bytes += size.get(d) ?? 0
        if (d === ".") break
      }
      return { where: folder === "." ? "the root" : folder, bytes }
    })
    .sort((a, b) => b.bytes - a.bytes)
  const near = sets.filter((set) => set.bytes > CODEX_LIMIT * 0.9)
  if (near.length === 0) {
    const largest = sets[0] ?? { where: "the root", bytes: 0 }
    return {
      name: "instruction-size",
      status: "ok",
      detail: `largest set of AGENTS.md files: ${kib(largest.bytes)} of 32 KiB (${largest.where})`,
    }
  }
  const list = near.map((set) => `${set.where} ${kib(set.bytes)}`).join(", ")
  return {
    name: "instruction-size",
    status: "warn",
    detail: `${
      near.some((set) => set.bytes > CODEX_LIMIT)
        ? "the AGENTS.md files of these folders go over 32 KiB, and Codex reads only the first 32 KiB"
        : "the AGENTS.md files of these folders are near 32 KiB, the Codex limit"
    }: ${list}. Move the rules for one component to a doc that its AGENTS.md links`,
  }
}
