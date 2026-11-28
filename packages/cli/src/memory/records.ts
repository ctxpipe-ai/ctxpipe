import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs"
import { join, relative, resolve } from "node:path"

import type {
  Operation,
  OperationContext,
  WriteTextOperation,
} from "../mcp/mcp-operations.js"
import { DECISIONS_INDEX_SEED, LESSONS_SEED } from "./seed.js"

/**
 * CLI 0.2.0 (ADR-021) wrote each memory record to `.ai/memory/<type>/<id>.md`,
 * with YAML frontmatter. ADR-024 keeps lessons in `lessons-learned.md` and
 * decisions in `decisions/` with a row in `decisions/index.md`, and ingestion
 * reads only that layout. These are the 0.2.0 folders that the move empties.
 */
const LEGACY_FOLDERS = { lesson: "lesson", decision: "decision" } as const

type Kind = keyof typeof LEGACY_FOLDERS

type LegacyRecord = {
  kind: Kind
  /** Relative to the repository, for example `.ai/memory/lesson/x.md`. */
  rel: string
  path: string
  id: string
  title: string
  body: string
  fields: Record<string, string | string[]>
}

export type KeptRecord = { rel: string; reason: string }

export type LegacyRecordMove = {
  operations: Operation[]
  lessons: number
  decisions: number
  kept: KeptRecord[]
}

/** The `.md` files in each 0.2.0 record folder, by folder (relative to the repository). */
export function legacyRecordFiles(cwd: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const memoryRoot = resolve(cwd, ".ai", "memory")
  for (const folder of Object.values(LEGACY_FOLDERS).sort()) {
    const dir = join(memoryRoot, folder)
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue
    const files = readdirSync(dir)
      .filter((name) => name.endsWith(".md"))
      .sort()
    if (files.length > 0) out.set(relative(cwd, dir), files)
  }
  return out
}

/**
 * The operations that move the 0.2.0 lesson and decision records into the
 * ADR-024 layout. Each moved record gets a marker comment with its old path.
 * A record whose marker is already in the target is not written again, so a
 * run that stopped before it removed the old files does not add a record
 * twice. The old file goes after the write. A record that does not fit stays
 * where it is and is in `kept`.
 */
export function buildLegacyRecordMove(
  context: OperationContext,
): LegacyRecordMove {
  const cwd = context.cwd
  const memoryRoot = resolve(cwd, ".ai", "memory")
  const result: LegacyRecordMove = {
    operations: [],
    lessons: 0,
    decisions: 0,
    kept: [],
  }
  const records: LegacyRecord[] = []
  const folderDone: string[] = []
  for (const kind of ["decision", "lesson"] as const) {
    const dir = join(memoryRoot, LEGACY_FOLDERS[kind])
    if (!existsSync(dir)) continue
    const names = readdirSync(dir).sort()
    let keptHere = names.some((name) => !name.endsWith(".md"))
    for (const name of names.filter((n) => n.endsWith(".md"))) {
      const path = join(dir, name)
      const rel = relative(cwd, path)
      const parsed = readRecord(cwd, path)
      if (typeof parsed === "string") {
        result.kept.push({ rel, reason: parsed })
        keptHere = true
        continue
      }
      records.push({ kind, rel, path, ...parsed })
    }
    if (!keptHere) folderDone.push(dir)
  }
  if (records.length === 0) return result

  const lessons = records.filter((r) => r.kind === "lesson")
  if (lessons.length > 0) {
    result.lessons = lessons.length
    result.operations.push(
      appendOperation(
        join(memoryRoot, "lessons-learned.md"),
        LESSONS_SEED,
        "move the 0.2.0 lesson records into lessons-learned.md",
        lessons.map((r) => ({ marker: marker(r.rel), text: lessonEntry(r) })),
      ),
    )
  }

  const decisions = records.filter((r) => r.kind === "decision")
  if (decisions.length > 0) {
    result.decisions = decisions.length
    const decisionsDir = join(memoryRoot, "decisions")
    const existing = existsSync(decisionsDir)
      ? readdirSync(decisionsDir).filter((name) => name.endsWith(".md"))
      : []
    const moved = new Map<string, string>()
    for (const name of existing) {
      const text = readFileSync(join(decisionsDir, name), "utf8")
      const found = text.match(/<!-- ctxpipe: moved from (\S+)/)
      if (found?.[1]) moved.set(found[1], name)
    }
    let next = Math.max(
      0,
      ...existing.map((name) => Number(/^ADR-(\d+)/.exec(name)?.[1] ?? 0)),
    )
    const rows: Array<{ marker: string; text: string }> = []
    for (const record of decisions) {
      let file = moved.get(record.rel)
      if (!file) {
        next += 1
        const number = `ADR-${String(next).padStart(3, "0")}`
        const slug = record.rel
          .replace(/^.*\//, "")
          .replace(/\.md$/, "")
          .replace(/[^a-z0-9-]+/gi, "-")
          .toLowerCase()
        file = `${number}-${slug}.md`
        const text = decisionFile(number, record)
        result.operations.push({
          type: "write-text",
          path: join(decisionsDir, file),
          description: `move the 0.2.0 decision record ${record.rel} into decisions/${file}`,
          content: (previous) => previous ?? text,
        })
      }
      const number = file.replace(/^(ADR-\d+).*$/, "$1")
      rows.push({
        marker: `](${file})`,
        text: `| [${number}](${file}) | ${record.title.replace(/\|/g, "\\|")} | ${status(record)} |\n`,
      })
    }
    result.operations.push(
      appendOperation(
        join(decisionsDir, "index.md"),
        DECISIONS_INDEX_SEED,
        "add the moved 0.2.0 decisions to decisions/index.md",
        rows,
      ),
    )
  }

  for (const record of records) {
    result.operations.push({
      type: "remove-path",
      path: record.path,
      description: `remove the moved 0.2.0 record ${record.rel}`,
    })
  }
  for (const dir of folderDone) {
    result.operations.push({
      type: "remove-path",
      path: dir,
      description: `remove the empty 0.2.0 folder ${relative(cwd, dir)}`,
    })
  }
  return result
}

/** Appends each part whose marker is not in the file yet. */
function appendOperation(
  path: string,
  seed: string,
  description: string,
  parts: Array<{ marker: string; text: string }>,
): WriteTextOperation {
  return {
    type: "write-text",
    path,
    description,
    content(existing) {
      const base = existing ?? seed
      const add = parts.filter(({ marker }) => !base.includes(marker))
      if (add.length === 0) return base
      const glue = base.endsWith("\n") ? "" : "\n"
      return `${base}${glue}${add.map(({ text }) => text).join("")}`
    },
  }
}

function marker(rel: string): string {
  return `<!-- ctxpipe: moved from ${rel.split("\\").join("/")}`
}

function lessonEntry(record: LegacyRecord): string {
  const lines = [
    "",
    `### ${record.title}`,
    `${marker(record.rel)} -->`,
    ...fieldLines(record).map(([key, value]) => `- **${key}:** ${value}`),
  ]
  const body = shiftHeadings(record.body, 3)
  return `${[...lines, ...(body ? ["", body] : [])].join("\n")}\n`
}

function decisionFile(number: string, record: LegacyRecord): string {
  const head = [`**Status:** ${status(record)}`]
  const date = isoDate(record.fields.createdAt)
  if (date) head.push(`**Date:** ${date}`)
  const concepts = list(record.fields.concepts)
  if (concepts) head.push(`**Tags:** ${concepts}`)
  const files = list(record.fields.files)
  const body = shiftHeadings(record.body, 1)
  return `${[
    `# ${number}: ${record.title}`,
    "",
    head.join(" | "),
    ...(files ? ["", `**Files:** ${files}`] : []),
    "",
    `${marker(record.rel)} (CLI 0.2.0 record \`${record.id}\`) -->`,
    ...(body ? ["", body] : []),
  ].join("\n")}\n`
}

function status(record: LegacyRecord): string {
  const value = record.fields.status
  return typeof value === "string" && value ? value : "Accepted"
}

/** The frontmatter of a lesson entry: each field of the record but its id, type and times. */
function fieldLines(record: LegacyRecord): Array<[string, string]> {
  const out: Array<[string, string]> = []
  const date = isoDate(record.fields.createdAt)
  if (date) out.push(["Date", date])
  out.push(["Source", `CLI 0.2.0 record \`${record.id}\``])
  for (const [key, value] of Object.entries(record.fields)) {
    if (["id", "type", "createdAt", "updatedAt"].includes(key)) continue
    const text = list(value)
    if (!text) continue
    out.push([key.charAt(0).toUpperCase() + key.slice(1), text])
  }
  return out
}

function list(value: string | string[] | undefined): string {
  if (value === undefined) return ""
  return Array.isArray(value) ? value.join(", ") : value
}

function isoDate(value: string | string[] | undefined): string {
  return typeof value === "string"
    ? (/^\d{4}-\d{2}-\d{2}/.exec(value)?.[0] ?? "")
    : ""
}

/** Moves each Markdown heading down by `levels` (to at most 6), outside code fences. */
function shiftHeadings(body: string, levels: number): string {
  let fence: string | null = null
  return body
    .split("\n")
    .map((line) => {
      const open = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
      if (open) {
        if (!fence) fence = open
        else if (open.startsWith(fence)) fence = null
        return line
      }
      if (fence) return line
      const heading = /^(#{1,6})(\s.*)$/.exec(line)
      if (!heading) return line
      const depth = Math.min(6, (heading[1] ?? "").length + levels)
      return `${"#".repeat(depth)}${heading[2] ?? ""}`
    })
    .join("\n")
}

/**
 * Reads a 0.2.0 record with the same rules as the 0.2.0 parser: frontmatter
 * with an `id`, `key: value` lines, flow lists and block lists, and no merge
 * conflict markers. Returns the reason as a string when the record does not
 * fit. A record that goes through a symlink does not fit, so that the move
 * never copies a file from outside the repository into it.
 */
function readRecord(
  cwd: string,
  path: string,
): Omit<LegacyRecord, "kind" | "rel" | "path"> | string {
  const real = join(realpathSync(cwd), relative(cwd, path))
  if (realpathSync(path) !== real || !lstatSync(path).isFile()) {
    return "goes through a symlink"
  }
  const source = readFileSync(path, "utf8").replace(/\r\n/g, "\n")
  if (/^(<{7}|={7}|>{7})( |$)/m.test(source)) return "merge conflict markers"
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(
    source,
  )
  if (!match) return "no frontmatter"
  const fields: Record<string, string | string[]> = {}
  const lines = (match[1] ?? "").split("\n")
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ""
    if (!line.trim() || line.startsWith("#")) continue
    const field = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(line)
    if (!field) return "the frontmatter does not parse"
    const key = field[1] ?? ""
    const value = (field[2] ?? "").trim()
    if (!value) {
      const items: string[] = []
      while (/^\s+-\s/.test(lines[i + 1] ?? "")) {
        i += 1
        items.push((lines[i] ?? "").replace(/^\s+-\s/, "").trim())
      }
      fields[key] = items
      continue
    }
    const flow = /^\[(.*)\]$/.exec(value)
    fields[key] = flow
      ? (flow[1] ?? "")
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : value.replace(/^(["'])(.*)\1$/, "$2")
  }
  const id = fields.id
  if (typeof id !== "string" || !id) return "the frontmatter has no id"
  const body = (match[2] ?? "").replace(/^\n+/, "").trimEnd()
  const title = /^#\s+(.+)$/m.exec(body.split("\n")[0] ?? "")?.[1]?.trim()
  return {
    id,
    title: title ?? id,
    body: title
      ? body.split("\n").slice(1).join("\n").replace(/^\n+/, "")
      : body,
    fields,
  }
}

/** The sentences of the move for a one-line report: what moved, and what stays. */
export function describeRecordMove(move: LegacyRecordMove): string[] {
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`
  const into = [
    move.lessons > 0
      ? `${count(move.lessons, "lesson")} into lessons-learned.md`
      : "",
    move.decisions > 0
      ? `${count(move.decisions, "decision")} into decisions/`
      : "",
  ].filter(Boolean)
  const kept = move.kept.length
  return [
    into.length > 0 ? `Moved ${into.join(" and ")} from the 0.2.0 layout.` : "",
    kept > 0
      ? `Kept ${kept} 0.2.0 ${kept === 1 ? "record that does" : "records that do"} not fit: ${move.kept
          .map(({ rel, reason }) => `${rel} (${reason})`)
          .join(
            ", ",
          )}. Fix ${kept === 1 ? "it" : "them"} and run \`npx ctxpipe memory init\`.`
      : "",
  ].filter(Boolean)
}
