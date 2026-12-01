import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import type { DoctorCheck } from "./run-meta.js"

/**
 * An agent lists the rules with `grep '^### ' lessons-learned.md` and reads the
 * ones whose heading fits its task. A heading of fewer than four words names a
 * topic ("IDs", "Environment variables"), not a rule, so a search for the task
 * misses it.
 */
export function lessonHeadingsCheck(memoryRoot: string): DoctorCheck {
  const path = join(memoryRoot, "lessons-learned.md")
  const text = existsSync(path) ? readFileSync(path, "utf8") : ""
  // The format example of the file sits in a code fence; it is not a lesson.
  const headings = text
    .replace(/^```[\s\S]*?^```/gm, "")
    .split("\n")
    .filter((line) => line.startsWith("### "))
    .map((line) => line.slice(4).trim())
  // A word holds a letter or a digit; "/" or "-" is not a word.
  const words = (h: string) =>
    h.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length
  const topics = headings.filter((h) => words(h) < 4)
  if (topics.length === 0)
    return {
      name: "lesson-headings",
      status: "ok",
      detail: `${headings.length} lesson headings state a rule`,
    }
  const shown = topics
    .slice(0, 8)
    .map((h) => `"${h}"`)
    .join(", ")
  return {
    name: "lesson-headings",
    status: "warn",
    detail: `${topics.length} lesson headings name a topic, not a rule: ${shown}${
      topics.length > 8 ? ", …" : ""
    }. Write each heading as the rule, with the words of the task where it applies`,
  }
}
