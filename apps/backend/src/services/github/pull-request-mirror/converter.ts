import { parse as parseYaml, stringify } from "yaml"

import { splitFrontmatter } from "../../../domain/codeIngestion/connectorFrontmatter.js"
import {
  actorLine,
  type GithubActor,
  type GithubMirrorFile,
  splitRepository,
} from "../github-mirror.js"
import { reduceBotComment } from "./bot-comment.js"
import type {
  GithubPrComment,
  GithubPrFileChange,
  GithubPrRequiredCheck,
  GithubPrReview,
  GithubPullRequestSnapshot,
} from "./types.js"
import { GITHUB_PR_FILE_STATUSES } from "./types.js"

export const GITHUB_PR_PULLS_PREFIX = "github/pulls/"

export function githubPullRequestMarkdownPath(
  repository: string,
  number: number,
  id: number,
): string {
  const { owner, repo } = splitRepository(repository)
  return `${GITHUB_PR_PULLS_PREFIX}${owner}/${repo}/${number}--${id}.md`
}

function frontmatter(metadata: Record<string, unknown>): string {
  return `---\n${stringify(metadata).trimEnd()}\n---`
}

function heading(title: string): string {
  const trimmed = title.trim() || "Untitled pull request"
  return `# ${trimmed}`
}

/**
 * The text of a review or a comment. A bot comment is reduced to its signal
 * (CTX-2134), with a link to the original. The text of a person never
 * changes.
 */
function entryText(entry: GithubPrReview | GithubPrComment): string {
  if (entry.author.type !== "bot") return entry.body
  const shortened = entry.shortened ?? reduceBotComment(entry.body)
  const text = `${shortened}\n\n[Original comment](${entry.url})`
  return text.length < entry.body.length ? text : entry.body
}

/** The model summaries that a mirror file holds, by the hash of the comment. */
export function storedBotSummaries(content: string): Record<string, string> {
  const stored = splitFrontmatter(content)?.data.botSummaries
  return Object.fromEntries(
    Object.entries(asRecord(stored) ?? {}).flatMap(([hash, text]) =>
      typeof text === "string" ? [[hash, text]] : [],
    ),
  )
}

export function renderGithubPullRequest(
  snapshot: GithubPullRequestSnapshot,
): GithubMirrorFile {
  const sections = [
    frontmatter({
      source: "github",
      type: "pull_request",
      id: snapshot.id,
      number: snapshot.number,
      repository: snapshot.repository,
      url: snapshot.url,
      title: snapshot.title,
      state: snapshot.state,
      merged: snapshot.merged,
      draft: snapshot.draft,
      author: snapshot.author.login,
      authorType: snapshot.author.type,
      base: snapshot.base,
      head: snapshot.head,
      reviewDecision: snapshot.reviewDecision,
      labels: snapshot.labels,
      requestedReviewers: snapshot.requestedReviewers,
      createdAt: snapshot.createdAt,
      updatedAt: snapshot.updatedAt,
      mergedAt: snapshot.mergedAt,
      files: snapshot.files,
      requiredChecks: snapshot.requiredChecks,
      ...(snapshot.botSummaries ? { botSummaries: snapshot.botSummaries } : {}),
    }),
    heading(snapshot.title),
    snapshot.body.trim() || "_No description._",
  ]

  if (snapshot.reviews.length > 0) {
    sections.push(
      "## Reviews",
      ...snapshot.reviews.map((review) => {
        const when = review.submittedAt ?? "unknown time"
        const body = entryText(review).trim() || "_No review body._"
        return `### ${actorLine(review.author)} — ${review.state}\n\n${when}\n\n${body}`
      }),
    )
  }

  if (snapshot.comments.length > 0) {
    sections.push(
      "## Conversation",
      ...snapshot.comments.map((comment) => {
        const loc =
          comment.path != null
            ? `\n\n\`${comment.path}${comment.line != null ? `:${comment.line}` : ""}\``
            : ""
        return `### ${comment.createdAt} · ${actorLine(comment.author)}${loc}\n\n${entryText(comment)}`
      }),
    )
  }

  return {
    path: githubPullRequestMarkdownPath(
      snapshot.repository,
      snapshot.number,
      snapshot.id,
    ),
    content: `${sections.join("\n\n").trim()}\n`,
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function parseActor(login: unknown, type: unknown): GithubActor | null {
  const name = asString(login)
  if (!name) return null
  return { login: name, type: type === "bot" ? "bot" : "human" }
}

/** The `files` of the front matter, without the rows that are not valid. */
export function parseGithubPrFiles(value: unknown): GithubPrFileChange[] {
  if (!Array.isArray(value)) return []
  const files: GithubPrFileChange[] = []
  for (const entry of value) {
    const row = asRecord(entry)
    if (!row) continue
    const path = asString(row.path)
    const status = asString(row.status)
    if (
      !path ||
      !status ||
      !GITHUB_PR_FILE_STATUSES.includes(
        status as (typeof GITHUB_PR_FILE_STATUSES)[number],
      )
    ) {
      continue
    }
    const previousPath = asString(row.previousPath)
    files.push({
      path,
      status: status as GithubPrFileChange["status"],
      ...(previousPath ? { previousPath } : {}),
    })
  }
  return files
}

function parseRef(value: unknown): { ref: string; sha: string } | null {
  const row = asRecord(value)
  if (!row) return null
  const ref = asString(row.ref)
  const sha = asString(row.sha)
  if (!ref || !sha) return null
  return { ref, sha }
}

function parseChecks(value: unknown): GithubPrRequiredCheck[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    const row = asRecord(entry)
    const name = row ? asString(row.name) : null
    if (!name) return []
    return [
      {
        name,
        conclusion: asString(row?.conclusion),
      },
    ]
  })
}

type ParsedGithubPullRequest = {
  id: number
  number: number
  repository: string
  url: string
  title: string
  state: "open" | "closed"
  merged: boolean
  draft: boolean
  author: GithubActor
  base: { ref: string; sha: string }
  head: { ref: string; sha: string }
  reviewDecision: string | null
  labels: string[]
  requestedReviewers: string[]
  createdAt: string
  updatedAt: string
  mergedAt: string | null
  files: GithubPrFileChange[]
  requiredChecks: GithubPrRequiredCheck[]
  /** Description text after the title heading, before reviews / conversation. */
  body: string
  /** The first 2,000 characters of `body`, for the node summary. */
  bodyExcerpt: string
}

/** The description: the text after the title, before the reviews and the conversation. */
export function bodyAfterFrontmatter(rest: string): string {
  let body = rest.replace(/^\s+/, "")
  if (body.startsWith("# ")) {
    const newline = body.indexOf("\n")
    body = newline === -1 ? "" : body.slice(newline + 1)
  }
  const cut = body.search(/\n## (Reviews|Conversation)\b/)
  if (cut !== -1) body = body.slice(0, cut)
  return body.trim()
}

export function parseGithubPullRequestMarkdown(
  content: string,
): ParsedGithubPullRequest | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match?.[1]) return null
  let parsed: unknown
  try {
    parsed = parseYaml(match[1])
  } catch {
    return null
  }
  const data = asRecord(parsed)
  if (!data) return null
  if (data.source !== "github" || data.type !== "pull_request") return null

  const id = asNumber(data.id)
  const number = asNumber(data.number)
  const repository = asString(data.repository)
  const url = asString(data.url)
  const title = asString(data.title)
  const state =
    data.state === "open" || data.state === "closed" ? data.state : null
  const author = parseActor(data.author, data.authorType)
  const base = parseRef(data.base)
  const head = parseRef(data.head)
  const createdAt = asString(data.createdAt)
  const updatedAt = asString(data.updatedAt)
  if (
    id == null ||
    number == null ||
    !repository ||
    !url ||
    !title ||
    !state ||
    !author ||
    !base ||
    !head ||
    !createdAt ||
    !updatedAt
  ) {
    return null
  }

  const body = bodyAfterFrontmatter(content.slice(match[0].length))
  return {
    id,
    number,
    repository,
    url,
    title,
    state,
    merged: asBoolean(data.merged, false),
    draft: asBoolean(data.draft, false),
    author,
    base,
    head,
    reviewDecision: asString(data.reviewDecision),
    labels: Array.isArray(data.labels)
      ? data.labels.filter(
          (label): label is string => typeof label === "string",
        )
      : [],
    requestedReviewers: Array.isArray(data.requestedReviewers)
      ? data.requestedReviewers.filter(
          (login): login is string => typeof login === "string",
        )
      : [],
    createdAt,
    updatedAt,
    mergedAt: asString(data.mergedAt),
    files: parseGithubPrFiles(data.files),
    requiredChecks: parseChecks(data.requiredChecks),
    body,
    bodyExcerpt: body.slice(0, 2_000),
  }
}
