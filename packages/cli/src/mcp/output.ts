import { stripVTControlCharacters } from "node:util"

import { isObject, type JsonObject } from "./json.js"

// Files, issues and discussions can contain terminal control sequences.
export function terminal(text: string) {
  return Array.from(stripVTControlCharacters(text))
    .filter((c) => {
      const code = c.charCodeAt(0)
      return (
        c === "\n" || c === "\t" || (code >= 32 && (code < 127 || code > 159))
      )
    })
    .join("")
}

function rows(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : []
}

function revision(served: unknown) {
  return isObject(served)
    ? [served.workspace, `${served.branch}@${served.sha}`]
        .filter(Boolean)
        .join(" ")
    : ""
}

export function readText(page: JsonObject) {
  const lines: string[] = []
  if (page.served) lines.push(revision(page.served))
  if (page.partial)
    lines.push(`Partial results: ${page.partialReason ?? "see --json"}`)
  if (page.noRelevantMatch) lines.push(String(page.noRelevantMatch))
  for (const group of rows(page.orgs)) {
    lines.push(String(group.org))
    for (const ws of rows(group.workspaces))
      lines.push(
        `  ${ws.slug}  ${ws.ready ? "ready" : "not ready"}  ${ws.title}`,
      )
    for (const skip of rows(group.skipped))
      lines.push(`  Skipped ${skip.workspace}: ${skip.reason}`)
  }
  if (page.readiness) {
    lines.push(
      `${page.org}/${page.workspace}  ${page.title}`,
      JSON.stringify(page.readiness),
    )
    if (page.description) lines.push(String(page.description))
    if (Array.isArray(page.repositories))
      lines.push(...page.repositories.map(String))
    for (const source of rows(page.sources))
      lines.push(`${source.key}  ${source.status}`)
  }
  for (const item of rows(
    page.hits ?? page.files ?? page.results ?? page.entries,
  )) {
    const ref = item.ref ?? item.callerRef ?? item.calleeRef ?? item.path
    const location = item.startLine
      ? `${ref}:${item.startLine}${item.endLine ? "-" + item.endLine : ""}`
      : ref
    lines.push(
      [
        location,
        item.type,
        item.title,
        item.name,
        item.caller,
        item.callee,
        revision(item.served),
      ]
        .filter(Boolean)
        .join("  "),
    )
    if (isObject(item.error))
      lines.push(`  ${item.error.code}: ${item.error.message}`)
    if (item.snippet || item.summary)
      lines.push("  " + (item.snippet ?? item.summary))
    for (const match of rows(item.matches))
      lines.push(`  ${match.startLine ?? "-"}  ${match.snippet}`)
    if (typeof item.content === "string") lines.push(item.content)
    for (const link of rows(item.linked))
      lines.push(`  ${link.relation}  ${link.ref}`)
    for (const step of rows(item.path))
      lines.push(`  ${step.from}  ${step.predicate}  ${step.to}`)
    if (item.nextStartLine)
      lines.push(`Continue with --start-line ${item.nextStartLine}`)
    if (item.truncated) lines.push("Truncated line.")
  }
  for (const skip of rows(page.skipped))
    lines.push(`Skipped ${skip.repository ?? skip.workspace}: ${skip.reason}`)
  if (page.hint) lines.push(String(page.hint))
  if (page.notices) lines.push(JSON.stringify(page.notices))
  if (page.cursor) lines.push(`Continue with --cursor ${page.cursor}`)
  else if (page.truncated) lines.push("Truncated results.")
  return terminal(lines.join("\n") || "No results.")
}
