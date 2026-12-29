import { stringify } from "yaml"

import { withoutEmails as redactEmails } from "../connectors/customer-text.js"
import type { GitFileChange } from "../git/file-change.js"
import type { ChangedFiles } from "./changed-files.js"

const withoutEmails = (text: string) =>
  redactEmails(text, () => "[email address]")

/** The pull requests of a repository, for example `bitbucket/pull-requests/acme/web/`. */
export function bitbucketPullRequestsRoot(repository: string): string {
  return `bitbucket/pull-requests/${repository.toLowerCase()}/`
}

export type BitbucketComment = {
  author: string | null
  createdAt: string
  body: string
  /** The file and the line that the comment is on, when it is on the code. */
  file: string | null
  line: number | null
}

export type BitbucketPullRequest = {
  id: number
  title: string
  description: string
  state: "MERGED" | "DECLINED"
  author: string | null
  reviewers: Array<{ name: string | null; decision: string | null }>
  approvedBy: Array<string | null>
  closedBy: string | null
  /** The reason of a decline. */
  reason: string
  sourceBranch: string | null
  targetBranch: string | null
  createdAt: string
  updatedAt: string
  closedAt: string | null
}

/**
 * A text without the email addresses and the account ids in it. Bitbucket
 * writes a mention as `@{<account id>}`.
 */
const clean = (text: string) =>
  withoutEmails(text.replace(/@\{[^{}\s]+\}/g, "[mention]")).trim()

const line = (text: string) => clean(text.replace(/\s+/g, " "))

const person = (name: string | null) => (name && line(name)) || "Unknown"

/** The file of one merged or declined pull request. */
export function bitbucketPullRequestFile(
  repository: string,
  item: BitbucketPullRequest,
  read: {
    /** The newest comments, the oldest first. */
    comments: BitbucketComment[]
    moreComments: boolean
    /** The changed files, or null when Bitbucket does not give them. */
    files: ChangedFiles | null
  },
): GitFileChange {
  const name = repository.toLowerCase()
  const title = line(item.title) || "Untitled"
  const url = `https://bitbucket.org/${name}/pull-requests/${item.id}`
  const merged = item.state === "MERGED"
  const paths = read.files?.paths ?? []
  const metadata = {
    source: "bitbucket",
    type: "pull_request",
    id: item.id,
    repository: name,
    url,
    title,
    author: person(item.author),
    state: merged ? "merged" : "declined",
    merged,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(merged
      ? { mergedAt: item.closedAt, mergedBy: person(item.closedBy) }
      : { declinedAt: item.closedAt, declinedBy: person(item.closedBy) }),
    sourceBranch: line(item.sourceBranch ?? ""),
    targetBranch: line(item.targetBranch ?? ""),
    reviewers: item.reviewers.map(({ name: reviewer, decision }) => ({
      name: person(reviewer),
      decision: decision ?? "none",
    })),
    approvedBy: item.approvedBy.map(person),
    ...(merged || paths.length ? { files: paths.map(withoutEmails) } : {}),
  }
  const reason = clean(item.reason)
  const branch = (name: string | null) =>
    `\`${line(name ?? "").replaceAll("`", "") || "unknown"}\``
  const sections = [
    `---\n${stringify(metadata).trimEnd()}\n---`,
    `# ${title}`,
    // The graph finds an issue key of the branch only in the body.
    `From ${branch(item.sourceBranch)} to ${branch(item.targetBranch)}.`,
    ...(read.files?.complete
      ? []
      : [
          `_The list of changed files is not ${paths.length ? "complete" : "available"}. See it on Bitbucket: ${url}_`,
        ]),
    clean(item.description) || "_No description._",
    ...(!merged && reason ? ["## Reason for the decline", reason] : []),
  ]
  if (read.comments.length > 0) {
    sections.push("## Comments")
    if (read.moreComments)
      sections.push(
        `_Older comments are not mirrored. See them on Bitbucket: ${url}_`,
      )
    for (const comment of read.comments) {
      const place = comment.file
        ? ` · \`${withoutEmails(comment.file).replaceAll("`", "")}${comment.line ? `:${comment.line}` : ""}\``
        : ""
      sections.push(
        `### ${comment.createdAt} · ${person(comment.author)}${place}`,
        clean(comment.body),
      )
    }
  }
  return {
    path: `${bitbucketPullRequestsRoot(name)}${item.id}.md`,
    content: `${sections.join("\n\n").trim()}\n`,
  }
}
