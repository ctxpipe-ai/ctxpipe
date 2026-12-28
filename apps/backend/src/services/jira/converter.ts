import { stringify } from "yaml"

import { sanitizeConnectorAssetName } from "../connectors/assets.js"
import { connectorPathSegment } from "../connectors/path-segment.js"
import type { GitFileChange } from "../git/file-change.js"
import { adfToMarkdown, isAdfDocument } from "./adf.js"
import {
  type JiraComment,
  type JiraFields,
  type JiraIssue,
  type JiraProject,
} from "./client.js"
import { jiraInline, jiraLine } from "./text.js"

/** The most characters of a description, a comment, or a custom field. */
const MAX_BODY_LENGTH = 100_000

/** The folder of one project in a Workspace source. */
export const jiraProjectRoot = (projectKey: string) =>
  `jira/projects/${connectorPathSegment(projectKey)}/`

const issueStem = (projectKey: string, issueKey: string) =>
  `${jiraProjectRoot(projectKey)}issues/${connectorPathSegment(issueKey)}`

export const jiraIssuePath = (projectKey: string, issueKey: string) =>
  `${issueStem(projectKey, issueKey)}.md`

/** The folder of the attachments of one issue. */
export const jiraIssueAssetPrefix = (projectKey: string, issueKey: string) =>
  `${issueStem(projectKey, issueKey)}/assets/`

/** An attachment never changes in Jira, so its id names its content. */
export const jiraAttachmentPath = (
  issue: JiraIssue,
  attachment: { id: string; filename: string },
) =>
  `${jiraIssueAssetPrefix(issue.fields.project.key, issue.key)}${connectorPathSegment(attachment.id)}--${sanitizeConnectorAssetName(attachment.filename)}`

const issueUrl = (siteUrl: string, key: string) =>
  `${siteUrl}/browse/${encodeURIComponent(key)}`

/** Jira writes `2026-12-01T10:00:00.000+1100`. The files hold UTC times. */
function isoTime(value: string | null | undefined): string | null {
  const date = new Date(value ?? "")
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

const personName = (
  person: { displayName?: string | null } | null | undefined,
) => (person?.displayName ? jiraLine(person.displayName, 200) : null)

const names = (items: ReadonlyArray<{ name: string }> | null | undefined) =>
  (items ?? []).map((item) => jiraLine(item.name, 200))

function cutBody(markdown: string): string {
  return markdown.length > MAX_BODY_LENGTH
    ? `${markdown.slice(0, MAX_BODY_LENGTH).trimEnd()}\n\n_The text is longer in Jira._`
    : markdown
}

/**
 * The value of a custom field as Markdown. Jira gives a different shape for
 * each field type, and an app can add its own, so a shape that this version
 * does not know gives nothing.
 */
function fieldText(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return jiraInline(value, MAX_BODY_LENGTH)
  if (typeof value === "number" || typeof value === "boolean")
    return String(value)
  if (Array.isArray(value))
    return value.map(fieldText).filter(Boolean).join(", ")
  if (isAdfDocument(value)) return adfToMarkdown(value)
  const {
    displayName,
    value: option,
    name,
    child,
  } = value as Record<string, unknown>
  const text = [displayName, option, name].find(
    (item): item is string => typeof item === "string",
  )
  if (text === undefined) return ""
  const childText = child ? fieldText(child) : ""
  return `${jiraInline(text)}${childText ? ` / ${childText}` : ""}`
}

/** A sprint has a name in each version of the field. */
function sprintNames(value: unknown): string[] {
  return (Array.isArray(value) ? value : []).flatMap((sprint: unknown) => {
    const name = (sprint as { name?: unknown } | null)?.name
    return typeof name === "string" ? [jiraLine(name, 200)] : []
  })
}

/** A comment that only some people can see stays out of the mirror. */
const isPublicComment = (comment: JiraComment) =>
  (comment.visibility === null || comment.visibility === undefined) &&
  comment.jsdPublic !== false

/** The linked issues by key only: a linked issue can be restricted. */
function issueLinks(issue: JiraIssue): Array<{ type: string; key: string }> {
  return (issue.fields.issuelinks ?? []).flatMap(
    ({ type, inwardIssue, outwardIssue }) => {
      if (outwardIssue)
        return [
          {
            type: jiraLine(type.outward || "relates to", 200),
            key: outwardIssue.key,
          },
        ]
      return inwardIssue
        ? [
            {
              type: jiraLine(type.inward || "relates to", 200),
              key: inwardIssue.key,
            },
          ]
        : []
    },
  )
}

/** `cut` tells that not all issues fit, and the oldest issue in the mirror. */
export function jiraProjectFile(
  siteUrl: string,
  project: JiraProject,
  cut: { after: string | null } | null = null,
): GitFileChange {
  const name = jiraLine(project.name, 200)
  const lead = personName(project.lead)
  const url = issueUrl(siteUrl, project.key)
  return {
    path: `${jiraProjectRoot(project.key)}project.md`,
    content: `---\n${stringify({
      source: "jira",
      type: "project",
      key: project.key,
      title: name,
      url,
      lead,
    })}---\n\n# ${jiraInline(name)}\n\nJira project [${project.key}](${url})${lead ? `, led by ${jiraInline(lead)}` : ""}.${cut ? ` The issues of this project are more text than ctxpipe mirrors. ${cut.after ? `The folder has the newest issues, back to ${cut.after}. Read older issues in Jira.` : "The folder has no issues. Read them in Jira."}` : ""}\n`,
  }
}

/**
 * One issue as Markdown. An attachment in `copied` is a link to its file in the
 * repository; the others stay a name.
 */
export function jiraIssueFile(input: {
  siteUrl: string
  issue: JiraIssue
  fields: JiraFields
  customFields: readonly string[]
  /** The ids of the attachments that the repository holds. */
  copied: ReadonlySet<string>
}): GitFileChange {
  const { siteUrl, issue, fields } = input
  const values = issue.fields
  const path = jiraIssuePath(values.project.key, issue.key)
  const url = issueUrl(siteUrl, issue.key)
  const title = jiraLine(values.summary || "Untitled", 500)
  const links = issueLinks(issue)
  const issueLink = (key: string) => `[${key}](${issueUrl(siteUrl, key)})`

  const attachments = [...(values.attachment ?? [])].sort(
    (a, b) =>
      (a.created ?? "").localeCompare(b.created ?? "") ||
      a.id.localeCompare(b.id),
  )
  const attachmentText = (
    attachment: (typeof attachments)[number],
    image = false,
  ) => {
    const name = jiraInline(attachment.filename, 200)
    if (!input.copied.has(attachment.id))
      return `${name} (not copied, open the issue in Jira)`
    const href = jiraAttachmentPath(issue, attachment).slice(
      path.lastIndexOf("/") + 1,
    )
    return `${image && /\.(?:png|jpe?g|gif|webp|svg)$/i.test(href) ? "!" : ""}[${name}](${href})`
  }
  const body = (document: unknown) =>
    cutBody(
      adfToMarkdown(document, (filename) => {
        // Two files with one name: the text does not tell which one it shows.
        const [match, other] = attachments.filter(
          (attachment) => attachment.filename === filename,
        )
        return match && !other ? attachmentText(match, true) : null
      }),
    )

  const custom = input.customFields.flatMap((id) => {
    const text = cutBody(fieldText(values[id]))
    return text ? [{ name: fields.names.get(id) ?? id, text }] : []
  })
  const comments = (values.comment?.comments ?? [])
    .filter(isPublicComment)
    .sort(
      (a, b) =>
        (isoTime(a.created) ?? "").localeCompare(isoTime(b.created) ?? "") ||
        a.id.localeCompare(b.id),
    )

  const sections = [
    `---\n${stringify({
      source: "jira",
      type: "issue",
      key: issue.key,
      title,
      url,
      project: values.project.key,
      issueType: values.issuetype ? jiraLine(values.issuetype.name) : null,
      state: values.status ? jiraLine(values.status.name) : null,
      resolution: values.resolution ? jiraLine(values.resolution.name) : null,
      priority: values.priority ? jiraLine(values.priority.name) : null,
      labels: (values.labels ?? []).map((label) => jiraLine(label, 200)),
      components: names(values.components),
      fixVersions: names(values.fixVersions),
      sprints: fields.sprintId ? sprintNames(values[fields.sprintId]) : [],
      parent: values.parent?.key ?? null,
      links,
      reporter: personName(values.reporter),
      assignee: personName(values.assignee),
      createdAt: isoTime(values.created),
      updatedAt: isoTime(values.updated),
      resolvedAt: isoTime(values.resolutiondate),
      dueDate: values.duedate ?? null,
    }).trimEnd()}\n---`,
    `# ${issue.key}: ${jiraInline(title, 500)}`,
    body(values.description) || "_No description._",
    ...custom.map(({ name, text }) => `## ${jiraInline(name, 200)}\n\n${text}`),
    ...(values.parent || links.length
      ? [
          [
            "## Related issues\n",
            ...(values.parent
              ? [`- Parent: ${issueLink(values.parent.key)}`]
              : []),
            ...links.map(
              (link) => `- ${jiraInline(link.type)}: ${issueLink(link.key)}`,
            ),
          ].join("\n"),
        ]
      : []),
    ...(attachments.length
      ? [
          `## Attachments\n\n${attachments
            .map((attachment) => `- ${attachmentText(attachment)}`)
            .join("\n")}`,
        ]
      : []),
    ...(comments.length
      ? [
          "## Comments",
          ...comments.map((comment) => {
            const author = personName(comment.author) ?? "Unknown"
            return `### ${isoTime(comment.created) ?? "Unknown time"} · ${jiraInline(author)}\n\n${body(comment.body) || "_No text._"}`
          }),
        ]
      : []),
  ]
  return { path, content: `${sections.join("\n\n")}\n` }
}
