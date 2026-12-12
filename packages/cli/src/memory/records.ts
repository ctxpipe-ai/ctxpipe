import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs"
import { join, relative, resolve } from "node:path"

import type {
  Operation,
  OperationContext,
  WriteTextOperation,
} from "../mcp/mcp-operations.js"
import { goesThroughSymlink } from "../system.js"
import { DECISIONS_INDEX_SEED, LESSONS_SEED } from "./seed.js"

/**
 * CLI 0.2.0 (ADR-021) wrote each memory record to `.ai/memory/<type>/<id>.md`,
 * with YAML frontmatter. ADR-024 keeps lessons in `lessons-learned.md` and
 * decisions in `decisions/` with a row in `decisions/index.md`, and ingestion
 * reads only that layout. These are the 0.2.0 folders that the move empties.
 */
const LEGACY_FOLDERS = ["decision", "lesson"] as const

type Kind = (typeof LEGACY_FOLDERS)[number]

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

type KeptRecord = { rel: string; reason: string }

type LegacyRecordMove = {
  operations: Operation[]
  lessons: number
  decisions: number
  kept: KeptRecord[]
}

/** Each 0.2.0 record folder that is a directory, with the sorted names in it. */
function legacyFolders(
  cwd: string,
): Array<{ kind: Kind; dir: string; names: string[] }> {
  const memoryRoot = resolve(cwd, ".ai", "memory")
  return LEGACY_FOLDERS.flatMap((kind) => {
    const dir = join(memoryRoot, kind)
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return []
    return [{ kind, dir, names: readdirSync(dir).sort() }]
  })
}

/** The number of `.md` files in each 0.2.0 record folder that has one, by folder (relative to the repository). */
export function legacyRecordCounts(cwd: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const { dir, names } of legacyFolders(cwd)) {
    const count = names.filter((name) => name.endsWith(".md")).length
    if (count > 0) out[relative(cwd, dir)] = count
  }
  return out
}

/**
 * The operations that move the 0.2.0 lesson and decision records into the
 * ADR-024 layout. Each moved record gets a visible "Moved from" line with its
 * old path (an older CLI wrote an HTML comment, which counts too). A record
 * whose line is already in the target is not written again, so a
 * run that stopped before it removed the old files does not add a record
 * twice. The old file goes after the write. A record that does not fit stays
 * where it is and is in `kept`. Throws when a target path goes through a
 * symlink, so that no caller writes a record out of the repository.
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
  const emptiedFolders: string[] = []
  for (const { kind, dir, names } of legacyFolders(cwd)) {
    let keptHere = names.some((name) => !name.endsWith(".md"))
    for (const name of names.filter((n) => n.endsWith(".md"))) {
      const path = join(dir, name)
      const rel = relative(cwd, path)
      const read = readRecord(cwd, path)
      if ("kept" in read) {
        result.kept.push({ rel, reason: read.kept })
        keptHere = true
        continue
      }
      records.push({ kind, rel, path, ...read.record })
    }
    if (!keptHere) emptiedFolders.push(dir)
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
        lessons.map((r) => ({
          markers: [movedFrom(r.rel), legacyMarker(r.rel)],
          text: lessonEntry(r),
        })),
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
      // CLI 0.5.x and older wrote the path in an HTML comment.
      const found = text.match(
        /(?:\*\*Moved from:\*\*|<!-- ctxpipe: moved from) (\S+)/,
      )
      if (found?.[1]) moved.set(found[1], name)
    }
    let next = Math.max(
      0,
      ...existing.map((name) => Number(/^ADR-(\d+)/.exec(name)?.[1] ?? 0)),
    )
    const rows: Array<{ markers: string[]; text: string }> = []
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
        markers: [`](${file})`],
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
  for (const dir of emptiedFolders) {
    result.operations.push({
      type: "remove-path",
      path: dir,
      description: `remove the empty 0.2.0 folder ${relative(cwd, dir)}`,
    })
  }
  for (const op of result.operations) {
    if ("path" in op && goesThroughSymlink(cwd, op.path)) {
      throw new Error(`${relative(cwd, op.path)} goes through a symlink`)
    }
  }
  return result
}

/** Appends each part that has none of its markers in the file yet. */
function appendOperation(
  path: string,
  seed: string,
  description: string,
  parts: Array<{ markers: string[]; text: string }>,
): WriteTextOperation {
  return {
    type: "write-text",
    path,
    description,
    content(existing) {
      const base = existing ?? seed
      const add = parts.filter(
        ({ markers }) => !markers.some((marker) => base.includes(marker)),
      )
      if (add.length === 0) return base
      const glue = base.endsWith("\n") ? "" : "\n"
      return `${base}${glue}${add.map(({ text }) => text).join("")}`
    },
  }
}

/** The visible line that names the 0.2.0 record of a moved entry. */
function movedFrom(rel: string): string {
  return `**Moved from:** ${rel.split("\\").join("/")}`
}

/** CLI 0.5.x and older named the record in an HTML comment: found, never written. */
function legacyMarker(rel: string): string {
  return `<!-- ctxpipe: moved from ${rel.split("\\").join("/")}`
}

function lessonEntry(record: LegacyRecord): string {
  const lines = [
    "",
    `### ${record.title}`,
    `- ${movedFrom(record.rel)}`,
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
    `${movedFrom(record.rel)} (CLI 0.2.0 record \`${record.id}\`)`,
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
 * conflict markers. Returns the reason in `kept` when the record does not
 * fit. A record that goes through a symlink does not fit, so that the move
 * never copies a file from outside the repository into it.
 */
function readRecord(
  cwd: string,
  path: string,
): { record: Omit<LegacyRecord, "kind" | "rel" | "path"> } | { kept: string } {
  // lstat first: a symlink with no target does not exist for a realpath.
  if (lstatSync(path).isSymbolicLink() || goesThroughSymlink(cwd, path)) {
    return { kept: "goes through a symlink" }
  }
  if (!lstatSync(path).isFile()) return { kept: "not a file" }
  const source = readFileSync(path, "utf8").replace(/\r\n/g, "\n")
  if (/^(<{7}|={7}|>{7})( |$)/m.test(source))
    return { kept: "merge conflict markers" }
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(
    source,
  )
  if (!match) return { kept: "no frontmatter" }
  const fields: Record<string, string | string[]> = {}
  const lines = (match[1] ?? "").split("\n")
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ""
    if (!line.trim() || line.startsWith("#")) continue
    const field = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(line)
    if (!field) return { kept: "the frontmatter does not parse" }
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
  if (typeof id !== "string" || !id)
    return { kept: "the frontmatter has no id" }
  const body = (match[2] ?? "").replace(/^\n+/, "").trimEnd()
  const title = /^#\s+(.+)$/m.exec(body.split("\n")[0] ?? "")?.[1]?.trim()
  return {
    record: {
      id,
      title: title ?? id,
      body: title
        ? body.split("\n").slice(1).join("\n").replace(/^\n+/, "")
        : body,
      fields,
    },
  }
}

/** The sentences of the move for a one-line report: what moved, and what stays. */
export function describeRecordMove(move: LegacyRecordMove): {
  moved: string
  kept: string
} {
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
  return {
    moved:
      into.length > 0
        ? `Moved ${into.join(" and ")} from the 0.2.0 layout.`
        : "",
    kept:
      kept > 0
        ? `Kept ${kept} 0.2.0 ${kept === 1 ? "record that does" : "records that do"} not fit: ${move.kept
            .map(({ rel, reason }) => `${rel} (${reason})`)
            .join(
              ", ",
            )}. Fix ${kept === 1 ? "it" : "them"} and run \`npx ctxpipe memory init\`.`
        : "",
  }
}
