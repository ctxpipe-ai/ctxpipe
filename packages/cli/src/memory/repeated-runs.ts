import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { privateInbox } from "./judge.js"

/**
 * The store of repeated runs in the private inbox (ADR-024, the amendment of
 * 2026-12-20). It holds only hashes: of each normalized prompt that counts,
 * with the count of its sessions and the time of the last one, and of each
 * session id, with the hashes of its counted prompts.
 */
type Store = {
  prompts: Record<string, { count: number; at: number }>
  sessions: Record<string, { prompts: string[]; skip: boolean; at: number }>
}

const hash = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 16)

/** Read the store, without the entries that are older than 30 days. */
function readStore(path: string, now: number): Store {
  const store: Store = { prompts: {}, sessions: {} }
  let raw: Partial<Store> = {}
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>
  } catch {
    return store
  }
  const after = now - 30 * 24 * 60 * 60_000
  for (const [key, row] of Object.entries(raw.prompts ?? {}))
    if (row.at >= after) store.prompts[key] = row
  for (const [key, row] of Object.entries(raw.sessions ?? {}))
    if (row.at >= after) store.sessions[key] = row
  return store
}

/**
 * True when this prompt of the session is a repeated run of a scheduled
 * agent: at least 2 earlier sessions sent the same normalized prompt. The
 * first prompt of each session counts. A later prompt counts only in a
 * session whose first prompt was a repeated run, so a later prompt with new
 * text still goes to capture.
 */
export function isRepeatedRun(
  cwd: string,
  sessionId: string,
  prompt: string,
): boolean {
  const dir = privateInbox(cwd)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, "repeats.json")
  const now = Date.now()
  const store = readStore(path, now)
  const id = hash(sessionId)
  const session = store.sessions[id]
  if (session && !session.skip) return false
  // Each word with a digit (an id, a hex string, a number, a date) is one
  // token, so that only the id of a run does not make its prompt new.
  const key = hash(
    prompt
      .replace(/\S*\d\S*/g, "#")
      .replace(/\s+/g, " ")
      .trim(),
  )
  // Two copies of the hook for one prompt count the session once.
  const prompts = session?.prompts ?? []
  const counted = prompts.includes(key)
  const earlier = (store.prompts[key]?.count ?? 0) - (counted ? 1 : 0)
  const repeated = earlier >= 2
  store.prompts[key] = { count: earlier + 1, at: now }
  store.sessions[id] = {
    prompts: counted ? prompts : [...prompts, key],
    skip: session ? session.skip : repeated,
    at: now,
  }
  // A whole file in one step: another hook can read the store at this time.
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(store), { mode: 0o600 })
  renameSync(temporary, path)
  return repeated
}

/** The count of the sessions of the last 30 days that capture skipped as repeated runs, for `memory doctor`. */
export function skippedRuns(cwd: string): number {
  const store = readStore(join(privateInbox(cwd), "repeats.json"), Date.now())
  return Object.values(store.sessions).filter((s) => s.skip).length
}
