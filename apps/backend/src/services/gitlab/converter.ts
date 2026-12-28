import { stringify } from "yaml"

import type { GitFileChange } from "../git/file-change.js"

/** The merge requests of a project, for example `gitlab/merge-requests/acme/web/`. */
export function gitlabMergeRequestsRoot(project: string): string {
  return `gitlab/merge-requests/${project.toLowerCase()}/`
}

export function gitlabIssuesRoot(project: string): string {
  return `gitlab/issues/${project.toLowerCase()}/`
}

/**
 * The epics of a group. No group or project can have the name `-`, so the
 * folder of a group never holds the folder of its subgroup.
 */
export function gitlabEpicsRoot(group: string): string {
  return `gitlab/epics/${group.toLowerCase()}/-/`
}

type GitlabComment = {
  author: string | null
  createdAt: string
  body: string
}

type GitlabItem = {
  iid: string
  title: string
  description: string | null
  url: string
  author: string | null
  labels: string[]
  createdAt: string
  updatedAt: string
  /** The newest comments, the oldest first. */
  comments: GitlabComment[]
  /** GitLab has older comments than the file shows. */
  moreComments: boolean
}

export type GitlabMergeRequest = GitlabItem & {
  mergedAt: string | null
  mergedBy: string | null
  sourceBranch: string
  targetBranch: string
  approvedBy: string[]
  /** The paths of the changed files. */
  files: string[]
}

export type GitlabIssue = GitlabItem & {
  state: string
  closedAt: string | null
}

/**
 * A text without the email addresses in it, for example the one of a
 * `Co-authored-by` line. An SSH clone URL (`git@gitlab.com:acme/web.git`)
 * stays.
 */
function withoutEmails(text: string): string {
  return text.replace(
    /(?<![\w.+%-])(?!git@[\w.-]+:[\w./~-])[\w.+%-]+@(?:[a-z\d-]+\.)+[a-z]{2,}\b/gi,
    "[email address]",
  )
}

const line = (text: string) => withoutEmails(text.replace(/\s+/g, " ").trim())

const person = (name: string | null) => (name && line(name)) || "Unknown"

function itemFile(input: {
  path: string
  item: GitlabItem
  type: string
  repository: string | null
  metadata: Record<string, unknown>
}): GitFileChange {
  const { item } = input
  const title = line(item.title) || "Untitled"
  const metadata = {
    source: "gitlab",
    type: input.type,
    iid: Number(item.iid),
    ...(input.repository ? { repository: input.repository.toLowerCase() } : {}),
    url: item.url,
    title,
    author: person(item.author),
    labels: item.labels.map(line),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...input.metadata,
  }
  const sections = [
    `---\n${stringify(metadata).trimEnd()}\n---`,
    `# ${title}`,
    withoutEmails(item.description ?? "").trim() || "_No description._",
  ]
  if (item.comments.length > 0) {
    sections.push("## Comments")
    if (item.moreComments)
      sections.push(
        `_Older comments are not mirrored. See them on GitLab: ${item.url}_`,
      )
    sections.push(
      ...item.comments.map(
        (comment) =>
          `### ${comment.createdAt} · ${person(comment.author)}\n\n${withoutEmails(comment.body).trim()}`,
      ),
    )
  }
  return { path: input.path, content: `${sections.join("\n\n").trim()}\n` }
}

export function gitlabMergeRequestFile(
  project: string,
  item: GitlabMergeRequest,
): GitFileChange {
  return itemFile({
    path: `${gitlabMergeRequestsRoot(project)}${item.iid}.md`,
    item,
    type: "merge_request",
    repository: project,
    metadata: {
      state: "merged",
      merged: true,
      mergedAt: item.mergedAt,
      mergedBy: person(item.mergedBy),
      sourceBranch: line(item.sourceBranch),
      targetBranch: line(item.targetBranch),
      approvedBy: item.approvedBy.map(person),
      files: item.files.map(withoutEmails),
    },
  })
}

export function gitlabIssueFile(
  project: string,
  item: GitlabIssue,
): GitFileChange {
  return itemFile({
    path: `${gitlabIssuesRoot(project)}${item.iid}.md`,
    item,
    type: "issue",
    repository: project,
    metadata: { state: item.state, closedAt: item.closedAt },
  })
}

export function gitlabEpicFile(
  group: string,
  item: GitlabIssue,
): GitFileChange {
  return itemFile({
    path: `${gitlabEpicsRoot(group)}${item.iid}.md`,
    item,
    type: "epic",
    repository: null,
    metadata: {
      group: group.toLowerCase(),
      state: item.state,
      closedAt: item.closedAt,
    },
  })
}
