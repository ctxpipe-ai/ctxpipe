import type { GithubActor } from "../github-mirror.js"

export const GITHUB_PR_FILE_STATUSES = [
  "added",
  "modified",
  "removed",
  "renamed",
  "copied",
  "changed",
] as const

/**
 * The most files, reviews or comments of one pull request that the mirror
 * reads: 20 REST pages of 100.
 */
export const GITHUB_PR_LIST_MAX = 2_000

export type GithubPrFileStatus = (typeof GITHUB_PR_FILE_STATUSES)[number]

export type GithubPrFileChange = {
  path: string
  status: GithubPrFileStatus
  previousPath?: string
}

export type GithubPrReview = {
  id: number
  author: GithubActor
  state: string
  body: string
  /** The page of the review on GitHub. */
  url: string
  /** The text of a bot review in the mirror (`reduceBotComment` when absent). */
  shortened?: string
  submittedAt: string | null
}

export type GithubPrComment = {
  id: number
  kind: "conversation" | "review"
  author: GithubActor
  body: string
  /** The page of the comment on GitHub. */
  url: string
  /** The text of a bot comment in the mirror (`reduceBotComment` when absent). */
  shortened?: string
  createdAt: string
  path?: string
  line?: number | null
}

export type GithubPrRequiredCheck = {
  name: string
  conclusion: string | null
}

export type GithubPullRequestSnapshot = {
  id: number
  number: number
  repository: string
  url: string
  title: string
  body: string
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
  reviews: GithubPrReview[]
  comments: GithubPrComment[]
  requiredChecks: GithubPrRequiredCheck[]
  /** The model summaries of its long bot comments, by the hash of the comment. */
  botSummaries?: Record<string, string>
}
