import {
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { INBOX_DAYS_MS, privateInbox, shortHash } from "./judge.js"

/**
 * The run files of the private inbox (ADR-024, the amendment of 2026-12-20):
 * one file for each session, `<session>.<first prompt>.first`, or `.repeat`
 * when capture skipped the session as a repeated run. The name holds only
 * hashes, and the text is the start time of the session. The 30-day sweep of
 * the inbox deletes a file 30 days after the last prompt of its session.
 */
function runFiles(dir: string) {
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names.flatMap((name) => {
    const [session, prompt, kind, ...rest] = name.split(".")
    if (rest.length > 0 || (kind !== "first" && kind !== "repeat")) return []
    return [{ name, session, prompt, repeat: kind === "repeat" }]
  })
}

/** True when the session of a run file started in the last 30 days. */
function recent(dir: string, name: string): boolean {
  try {
    const start = Number(readFileSync(join(dir, name), "utf8"))
    return start > Date.now() - INBOX_DAYS_MS
  } catch {
    return false
  }
}

/**
 * Record a prompt of a session, and return true when capture skips it as a
 * repeated run of a scheduled agent: at least 2 other sessions that started
 * in the last 30 days started with the same normalized prompt. A later
 * prompt of a skipped session is skipped when it repeats the first prompt of
 * that session or of 2 other sessions; new text still goes to capture.
 */
export function recordRun(
  cwd: string,
  sessionId: string,
  prompt: string,
): boolean {
  const dir = privateInbox(cwd)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const session = shortHash(sessionId)
  // Each word with a digit (an id, a number, a date) and each long hex string
  // is one token, so that only the id of a run does not make its prompt new.
  const key = shortHash(
    prompt
      .replace(/\S*(?:\d|\b[0-9a-f]{8,}\b)\S*/gi, "#")
      .replace(/\s+/g, " ")
      .trim(),
  )
  const files = runFiles(dir)
  const own = files.find((f) => f.session === session)
  const now = Date.now()
  const earlier = files.filter(
    (f) => f.prompt === key && f.session !== session && recent(dir, f.name),
  ).length
  if (own) {
    try {
      // The sweep keeps the file of a session that still runs.
      const time = new Date(now)
      utimesSync(join(dir, own.name), time, time)
    } catch {
      // The sweep of another hook removed it.
    }
    return own.repeat && (own.prompt === key || earlier >= 2)
  }
  const repeat = earlier >= 2
  try {
    writeFileSync(
      join(dir, `${session}.${key}.${repeat ? "repeat" : "first"}`),
      String(now),
      { flag: "wx", mode: 0o600 },
    )
  } catch {
    // Another copy of the hook recorded the same prompt.
  }
  return repeat
}

/**
 * The count of the sessions of the last 30 days that capture skipped as
 * repeated runs, for `memory doctor`.
 */
export function skippedRuns(cwd: string): number {
  const dir = privateInbox(cwd)
  return runFiles(dir).filter((f) => f.repeat && recent(dir, f.name)).length
}
