import { githubRepositoryUrl } from "../buildkite/converter.js"
import {
  customerLine,
  customerPlainLine,
  safeHref,
} from "../connectors/customer-text.js"
import { connectorPathSegment } from "../connectors/path-segment.js"
import type { GitFileChange } from "../git/file-change.js"
import { withoutNamedCredentials } from "./named-credentials.js"

export type SentryProjectForMirror = {
  id: string
  slug: string
  name: string
  platform: string | null
  teams: string[]
}

export type SentryIssueForMirror = {
  id: string
  shortId: string
  title: string
  culprit: string | null
  url: string | null
  level: string
  status: string
  substatus: string | null
  firstSeen: string | null
  lastSeen: string | null
  count: number
  file: string | null
  function: string | null
  /** For a team, `name` is its slug. */
  assignee: { type: string; name: string } | null
  /** What resolved the issue. */
  fix: {
    release: string | null
    nextRelease: boolean
    commit: {
      sha: string
      repositoryUrl: string | null
      pullRequest: {
        number: string
        title: string | null
        url: string | null
      } | null
    } | null
  }
  tickets: Array<{ name: string; url: string | null }>
}

/**
 * The folder of one project in a Workspace source (ADR-084). The sources sync
 * gives ownership by path prefix, so each project has its own folder.
 */
export function sentryProjectRoot(projectSlug: string): string {
  return `sentry/projects/${connectorPathSegment(projectSlug)}/`
}

/** The most characters of one text field. Sentry cuts a culprit at 200. */
const MAX_CHARS = 500

/**
 * Sentry text on one line, with no Markdown escape. The code of the customer
 * writes an error title, and it can hold personal data of an end user, so the
 * shared redaction removes email addresses and phone numbers. It also strips
 * hidden characters, so the credentials go after it.
 */
const plain = (value: string) =>
  withoutNamedCredentials(customerPlainLine(value, { maxChars: MAX_CHARS }))

/** Sentry text as inline Markdown. */
const text = (value: string) =>
  customerLine(plain(value), { maxChars: MAX_CHARS })

/** An https URL without its query, or null. */
const href = (url: string | null) => (url ? safeHref(url, "queries") : null)

function link(label: string, url: string | null): string {
  const target = href(url)
  return target ? `[${text(label)}](${target})` : text(label)
}

function frontMatter(fields: Array<[string, string | null]>): string[] {
  return [
    "---",
    ...fields.flatMap(([name, value]) =>
      value === null ? [] : [`${name}: ${JSON.stringify(value)}`],
    ),
    "---",
    "",
  ]
}

/** A Sentry text field for the front matter, with the same redaction. */
const field = (value: string | null) => (value === null ? null : plain(value))

/**
 * The count changes with each event, so the file has only its band. Then a
 * new event does not change the file, and makes no commit.
 */
function countBand(count: number): string {
  if (count >= 1_000) return "1,000+"
  if (count >= 100) return "100+"
  return count >= 10 ? "10+" : "Fewer than 10"
}

/** The date of the last event. The time changes with each event. */
const dateOf = (time: string | null) => time?.slice(0, 10) ?? null

/** The words of the Sentry UI: it shows an ignored issue as archived. */
function statusText(issue: SentryIssueForMirror): string {
  const status = issue.status === "ignored" ? "archived" : issue.status
  return issue.substatus
    ? `${status} (${issue.substatus.replaceAll("_", " ")})`
    : status
}

function commitUrl(commit: NonNullable<SentryIssueForMirror["fix"]["commit"]>) {
  const repository = githubRepositoryUrl(commit.repositoryUrl)
  return repository && /^[0-9a-f]{7,40}$/i.test(commit.sha)
    ? `${repository}/commit/${commit.sha}`
    : null
}

function renderProjectMarkdown(input: {
  organizationSlug: string
  project: SentryProjectForMirror
}): string {
  const { organizationSlug, project } = input
  const url = `https://${organizationSlug}.sentry.io/projects/${project.slug}/`
  const lines = [
    ...frontMatter([
      ["source", "sentry"],
      ["organization", organizationSlug],
      ["project", project.slug],
      ["sentry_id", project.id],
      ["url", url],
      ["platform", field(project.platform)],
    ]),
    `# ${text(project.name)}`,
    "",
    `- Sentry: ${link(project.name, url)}`,
  ]
  if (project.platform) lines.push(`- Platform: ${text(project.platform)}`)
  if (project.teams.length)
    lines.push(`- Teams: ${text(project.teams.join(", "))}`)
  lines.push("")
  return lines.join("\n")
}

function renderIssueMarkdown(input: {
  organizationSlug: string
  project: SentryProjectForMirror
  issue: SentryIssueForMirror
}): string {
  const { project, issue } = input
  const { commit, release, nextRelease } = issue.fix
  const pullRequest = commit?.pullRequest
  const lastSeen = dateOf(issue.lastSeen)
  const lines = [
    ...frontMatter([
      ["source", "sentry"],
      ["organization", input.organizationSlug],
      ["project", project.slug],
      ["short_id", issue.shortId],
      ["sentry_id", issue.id],
      ["url", href(issue.url)],
      ["level", issue.level],
      ["status", issue.status],
      ["substatus", issue.substatus],
      ["file", field(issue.file)],
      ["function", field(issue.function)],
      ["resolved_in_release", field(release)],
      ["commit_url", commit ? commitUrl(commit) : null],
      ["pull_request_url", href(pullRequest?.url ?? null)],
      ["created_at", issue.firstSeen],
      ["updated_at", lastSeen],
    ]),
    `# ${text(issue.shortId)}: ${text(issue.title)}`,
    "",
    `- Project: [${text(project.name)}](../project.md)`,
    `- Sentry: ${link(issue.shortId, issue.url)}`,
    `- Status: ${text(statusText(issue))}`,
    `- Level: ${text(issue.level)}`,
  ]
  if (issue.assignee)
    lines.push(
      `- Assigned to: ${issue.assignee.type === "team" ? "team " : ""}${text(issue.assignee.name)}`,
    )
  if (issue.file) lines.push(`- File: ${text(issue.file)}`)
  if (issue.function) lines.push(`- Function: ${text(issue.function)}`)
  if (issue.culprit) lines.push(`- Culprit: ${text(issue.culprit)}`)
  if (issue.firstSeen) lines.push(`- First seen: ${text(issue.firstSeen)}`)
  if (lastSeen) lines.push(`- Last seen: ${text(lastSeen)}`)
  lines.push(`- Events: ${countBand(issue.count)}`)
  if (release) lines.push(`- Resolved in release: ${text(release)}`)
  else if (nextRelease) lines.push("- Resolved in: the next release")
  if (commit)
    lines.push(
      `- Resolved by commit: ${link(commit.sha.slice(0, 7), commitUrl(commit))}`,
    )
  if (pullRequest)
    lines.push(
      `- Resolved by pull request: ${link(
        `#${pullRequest.number}${pullRequest.title ? ` ${pullRequest.title}` : ""}`,
        pullRequest.url,
      )}`,
    )
  if (issue.tickets.length)
    lines.push(
      "",
      "## Linked tickets",
      "",
      ...issue.tickets.map((ticket) => `- ${link(ticket.name, ticket.url)}`),
    )
  lines.push("")
  return lines.join("\n")
}

/** The files of one project: `project.md`, and one file for each issue. */
export function sentryProjectFiles(input: {
  organizationSlug: string
  project: SentryProjectForMirror
  issues: SentryIssueForMirror[]
}): GitFileChange[] {
  const root = sentryProjectRoot(input.project.slug)
  return [
    { path: `${root}project.md`, content: renderProjectMarkdown(input) },
    ...input.issues.map((issue) => ({
      path: `${root}issues/${connectorPathSegment(issue.shortId)}.md`,
      content: renderIssueMarkdown({ ...input, issue }),
    })),
  ]
}
