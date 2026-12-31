import { stripVTControlCharacters } from "node:util"

import { isObject, type JsonObject } from "./json.js"

// Files, issues and discussions can contain terminal control sequences.
export function stripControls(text: string) {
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

function text(field: unknown) {
  return typeof field === "string" || typeof field === "number"
    ? String(field)
    : ""
}

function line(...fields: unknown[]) {
  return fields.map(text).filter(Boolean).join("  ")
}

function revision(served: unknown) {
  if (
    !isObject(served) ||
    typeof served.branch !== "string" ||
    typeof served.sha !== "string"
  )
    return ""
  return line(served.workspace, `${served.branch}@${served.sha}`)
}

function skipped(value: unknown) {
  return rows(value).map((skip) =>
    line("Skipped", skip.repository ?? skip.workspace, skip.reason),
  )
}

function linked(value: unknown) {
  return rows(value).map((link) =>
    line(" ", link.relation, link.ref, link.state, link.reason),
  )
}

function source(item: JsonObject) {
  const range =
    typeof item.startLine === "number"
      ? `:${item.startLine}${typeof item.endLine === "number" ? `-${item.endLine}` : ""}`
      : ""
  return [
    line(`${text(item.ref)}${range}`, item.title, revision(item.served)),
    text(item.content),
    ...linked(item.linked),
    isObject(item.error) ? line(item.error.code, item.error.message) : "",
    typeof item.nextStartLine === "number"
      ? `Continue with --start-line ${item.nextStartLine}`
      : "",
    item.truncated === true ? "Truncated line." : "",
  ]
}

const render = {
  list_workspaces({
    orgs,
    org,
    workspace,
    title,
    description,
    readiness,
    repositories,
    sources,
  }: JsonObject) {
    if (Array.isArray(orgs))
      return rows(orgs).flatMap((group) => [
        text(group.org),
        ...rows(group.workspaces).map((ws) =>
          line(
            " ",
            ws.slug,
            ws.ready === true ? "ready" : "not ready",
            ws.title,
          ),
        ),
        ...skipped(group.skipped),
      ])
    return [
      line(org, workspace, title),
      text(description),
      ...(isObject(readiness)
        ? Object.entries(readiness).map(([key, value]) => line(key, value))
        : []),
      ...(Array.isArray(repositories) ? repositories.map(text) : []),
      ...rows(sources).map((source) => line(source.key, source.status)),
    ]
  },
  search_knowledge({ hits }: JsonObject) {
    return rows(hits).flatMap((hit) => [
      line(
        `${text(hit.ref)}${hit.lines ? `:${text(hit.lines)}` : ""}`,
        hit.title,
      ),
      text(hit.text),
      ...linked(hit.linked),
    ])
  },
  read_file({ files }: JsonObject) {
    return rows(files).flatMap(source)
  },
  follow_links({ results }: JsonObject) {
    return rows(results).flatMap((item) => [
      line(item.ref, item.title),
      text(item.summary),
      ...rows(item.path).map((step) =>
        line(" ", step.from, step.predicate, step.to),
      ),
    ])
  },
  file_history({ noHistory, incomplete, pullRequests }: JsonObject) {
    return [
      text(noHistory),
      text(incomplete),
      ...rows(pullRequests).flatMap((pull) => [
        line(pull.ref, pull.title, pull.state, pull.date),
        text(pull.passage),
        ...rows(pull.files).map((file) =>
          line(
            " ",
            file.status,
            file.path,
            file.previousPath ? `from ${text(file.previousPath)}` : "",
          ),
        ),
        pull.moreFiles ? `  ${text(pull.moreFiles)} more files` : "",
        ...linked(pull.linked),
      ]),
    ]
  },
  search_code({ files }: JsonObject) {
    return rows(files).flatMap((item) => [
      line(item.ref, revision(item.served)),
      ...rows(item.matches).map((match) =>
        line(" ", match.startLine, match.snippet),
      ),
    ])
  },
  find_symbol({ results }: JsonObject) {
    return rows(results).map((item) =>
      line(
        item.ref,
        item.startLine,
        item.name ?? item.symbol,
        item.caller,
        item.callee,
        revision(item.served),
      ),
    )
  },
  list_files({ entries }: JsonObject) {
    return rows(entries).map((item) => line(item.ref ?? item.path, item.type))
  },
}

export type ReadTool = keyof typeof render

export function renderResult(tool: ReadTool, page: JsonObject) {
  const lines = [
    revision(page.served),
    page.partial === true ? line("Partial results:", page.partialReason) : "",
    text(page.noRelevantMatch),
    ...render[tool](page),
    ...skipped(page.skipped),
    text(page.hint),
    ...rows(page.notices).map((notice) => text(notice.message)),
    typeof page.cursor === "string"
      ? `Continue with --cursor ${page.cursor}`
      : page.truncated === true
        ? "Truncated results."
        : "",
  ]
  return stripControls(lines.filter(Boolean).join("\n") || "No results.")
}
