import { z } from "zod"

import type { BitbucketReadState } from "../../lib/connection-config.js"
import { getLogger } from "../../observability/logger.js"
import type { GitFileChange } from "../git/file-change.js"
import { readChangedFiles } from "./changed-files.js"
import {
  BitbucketRateLimitError,
  BitbucketUnauthorizedError,
  bitbucketGet,
  isBitbucketNotFound,
  readBitbucketJson,
} from "./client.js"
import {
  type BitbucketComment,
  bitbucketPullRequestFile,
  bitbucketPullRequestsRoot,
} from "./converter.js"

/** The first import reads this many pull requests of one repository. */
export const BITBUCKET_IMPORT_MAX = 200

const PAGE = 50
const DAY_MS = 24 * 60 * 60 * 1000

const time = z.string().refine((value) => !Number.isNaN(Date.parse(value)), {
  message: "Use an ISO 8601 time",
})
const person = z
  .object({ display_name: z.string().optional() })
  .nullish()
  .transform((value) => value?.display_name ?? null)
const endpoint = z
  .object({
    branch: z.object({ name: z.string() }).nullish(),
    commit: z.object({ hash: z.string() }).nullish(),
  })
  .nullish()

const pullRequestSchema = z
  .object({
    id: z.number().int().positive(),
    title: z.string(),
    state: z.string(),
    draft: z.boolean(),
    summary: z.object({ raw: z.string().nullish() }).nullish(),
    reason: z.string().nullish(),
    author: person,
    closed_by: person,
    participants: z
      .array(
        z.object({
          role: z.string(),
          approved: z.boolean().optional(),
          state: z.string().nullish(),
          user: person,
        }),
      )
      .default([]),
    source: endpoint,
    destination: endpoint,
    merge_commit: z.object({ hash: z.string() }).nullish(),
    comment_count: z.number(),
    created_on: time,
    updated_on: time,
    closed_on: time.nullish(),
  })
  .transform((item) => ({
    id: item.id,
    title: item.title,
    state: item.state as "MERGED" | "DECLINED",
    draft: item.draft,
    description: item.summary?.raw ?? "",
    reason: item.reason ?? "",
    author: item.author,
    closedBy: item.closed_by,
    reviewers: item.participants
      .filter(({ role }) => role === "REVIEWER")
      .map(({ user, state }) => ({
        name: user,
        decision: state?.replaceAll("_", " ") ?? null,
      })),
    approvedBy: item.participants
      .filter(({ approved, state }) => approved || state === "approved")
      .map(({ user }) => user),
    sourceBranch: item.source?.branch?.name ?? null,
    targetBranch: item.destination?.branch?.name ?? null,
    base: item.destination?.commit?.hash,
    merge: item.merge_commit?.hash,
    commentCount: item.comment_count,
    createdAt: item.created_on,
    updatedAt: item.updated_on,
    closedAt: item.closed_on ?? null,
  }))

type PullRequest = z.infer<typeof pullRequestSchema>

const LIST_FIELDS = [
  "next",
  "size",
  ...[
    ...["id", "title", "state", "draft", "summary.raw", "reason"],
    ...["author.display_name", "closed_by.display_name"],
    ...["participants.role", "participants.approved", "participants.state"],
    ...["participants.user.display_name", "source.branch.name"],
    ...["destination.branch.name", "destination.commit.hash"],
    ...["merge_commit.hash", "comment_count"],
    ...["created_on", "updated_on", "closed_on"],
  ].map((field) => `values.${field}`),
].join(",")

const COMMENT_FIELDS = [
  "next",
  ...[
    ...["deleted", "pending", "content.raw", "user.display_name"],
    ...["created_on", "inline.path", "inline.from", "inline.to"],
  ].map((field) => `values.${field}`),
].join(",")

type Get = (
  path: string,
  search: ReadonlyArray<readonly [string, string]>,
) => Promise<Response>

/** One page of merged and declined pull requests, the last changed first. */
async function listPage(
  get: Get,
  repository: string,
  select: { page: number } | { ids: readonly number[] },
) {
  const response = await get(`/repositories/${repository}/pullrequests`, [
    ["state", "MERGED"],
    ["state", "DECLINED"],
    ["pagelen", String(PAGE)],
    ["fields", LIST_FIELDS],
    ...("page" in select
      ? ([
          ["sort", "-updated_on"],
          ["page", String(select.page)],
        ] as const)
      : ([["q", select.ids.map((id) => `id=${id}`).join(" OR ")]] as const)),
  ])
  if (isBitbucketNotFound(response)) {
    response.body?.cancel().catch(() => {})
    return "not_found" as const
  }
  const page = await readBitbucketJson(
    response,
    z.object({
      next: z.string().optional(),
      size: z.number().optional(),
      values: z.array(pullRequestSchema).default([]),
    }),
    "pull request list",
  )
  return {
    listed: page.values,
    // The query asks for no open one and no draft; this check does not trust it.
    items: page.values.filter(
      (item) => ["MERGED", "DECLINED"].includes(item.state) && !item.draft,
    ),
    next: page.next !== undefined,
    size: page.size,
  }
}

/** The newest 100 comments that are published and not deleted. */
async function readComments(
  get: Get,
  repository: string,
  id: number,
): Promise<{ comments: BitbucketComment[]; moreComments: boolean }> {
  const page = await readBitbucketJson(
    await get(`/repositories/${repository}/pullrequests/${id}/comments`, [
      ["pagelen", "100"],
      ["sort", "-created_on"],
      ["fields", COMMENT_FIELDS],
    ]),
    z.object({
      next: z.string().optional(),
      values: z
        .array(
          z.object({
            deleted: z.boolean(),
            // A comment of a review that its author did not publish yet.
            pending: z.boolean(),
            content: z.object({ raw: z.string().nullish() }).nullish(),
            user: person,
            created_on: time,
            inline: z
              .object({
                path: z.string(),
                from: z.number().nullish(),
                to: z.number().nullish(),
              })
              .nullish(),
          }),
        )
        .default([]),
    }),
    "comment list",
  )
  return {
    comments: page.values
      .filter((comment) => !comment.deleted && !comment.pending)
      .map((comment) => ({
        author: comment.user,
        createdAt: comment.created_on,
        body: comment.content?.raw ?? "",
        file: comment.inline?.path ?? null,
        line: comment.inline?.to ?? comment.inline?.from ?? null,
      }))
      .reverse(),
    moreComments: page.next !== undefined,
  }
}

/** The read of one repository: its next pull requests, the last changed first. */
class Walk {
  readonly root: string
  readonly known: Set<string>
  readonly written: GitFileChange[] = []
  queue: PullRequest[] = []
  /** The last change of the oldest pull request that Bitbucket listed. */
  oldest: string | null = null
  listed = 0
  /** The listed ones that the mirror leaves out. */
  private dropped = 0
  total: number | null = null
  done = false
  missing = false
  error: unknown
  /** A pull request that has a file could not be read again. */
  failedUpdate = false
  /** Read again what changed after this time. */
  readonly since: number

  constructor(
    readonly repository: string,
    existing: ReadonlyArray<{ path: string; sha: string | null }>,
    readonly state: BitbucketReadState | undefined,
    now: Date,
  ) {
    this.root = bitbucketPullRequestsRoot(repository)
    // A path with no sha is not in each Workspace that selects the repository.
    this.known = new Set(
      existing
        .filter(({ path, sha }) => sha !== null && path.startsWith(this.root))
        .map(({ path }) => path),
    )
    const at = state ? Date.parse(state.at) : 0
    // The files of an earlier sync can be lost before their commit, so a
    // later sync reads the last two days again. The next part of an import
    // does not: it would spend its requests on the same pull requests.
    const again =
      now.getTime() - at > 2 * 60 * 60 * 1000 ? 2 * DAY_MS : 5 * 60 * 1000
    this.since = state ? at - again : Number.NEGATIVE_INFINITY
  }

  pathOf(item: PullRequest): string {
    return `${this.root}${item.id}.md`
  }

  private isDue(item: PullRequest): boolean {
    const updated = Date.parse(item.updatedAt)
    return (
      !this.known.has(this.pathOf(item)) ||
      updated > this.since ||
      (this.state?.downTo != null && updated <= Date.parse(this.state.downTo))
    )
  }

  /** List pages until one pull request waits, or the repository is read. */
  async fill(get: Get): Promise<void> {
    while (!this.queue.length && !this.done) {
      const page = await listPage(get, this.repository, {
        page: Math.floor(this.listed / PAGE) + 1,
      })
      if (page === "not_found") {
        this.missing = true
        this.done = true
        return
      }
      this.listed += PAGE
      this.oldest = page.listed.at(-1)?.updatedAt ?? this.oldest
      this.dropped += page.listed.length - page.items.length
      this.total =
        Math.min(BITBUCKET_IMPORT_MAX, page.size ?? BITBUCKET_IMPORT_MAX) -
        this.dropped
      this.queue = page.items.filter((item) => this.isDue(item))
      this.done =
        !page.next ||
        this.listed >= BITBUCKET_IMPORT_MAX ||
        // Each older one has its file and did not change.
        (this.state?.downTo === null &&
          this.known.size >= this.total &&
          Date.parse(this.oldest ?? "") <= this.since)
    }
  }

  /**
   * How far this sync came. `unread` is the first pull request that it planned
   * and did not read. Undefined when Bitbucket gave no list.
   */
  stateAfter(
    unread: PullRequest | undefined,
    start: Date,
  ): BitbucketReadState | undefined {
    if (this.missing || this.error || this.total === null) return undefined
    const old = this.state
    const stop =
      unread?.updatedAt ??
      this.queue[0]?.updatedAt ??
      (this.done ? null : this.oldest)
    const paths = new Set([
      ...this.known,
      ...this.written.map(({ path }) => path),
    ])
    const progress = { read: paths.size, total: this.total }
    if (old && (this.failedUpdate || (stop && Date.parse(stop) > this.since)))
      return { ...old, ...progress }
    const downTo =
      stop === null || old?.downTo === null
        ? null
        : old && Date.parse(old.downTo ?? "") < Date.parse(stop)
          ? old.downTo
          : stop
    return { at: start.toISOString(), downTo, ...progress }
  }
}

export type BitbucketRead = {
  /** The files of each repository, or why there are none. */
  repositories: Map<
    string,
    { files: GitFileChange[] } | { missing: true } | { error: unknown }
  >
  states: Record<string, BitbucketReadState>
  /** The hour has no request left, and pull requests wait. */
  stopped: boolean
}

/**
 * Read the pull requests of the repositories, the last changed of all of them
 * first, until the requests of the hour are used up. A list page gives 50 pull
 * requests with their description and reviewers. Only a new or changed pull
 * request with comments costs one request more (ADR-095). The read never says
 * that a file must go: Bitbucket opens no merged or declined pull request
 * again. With `ids`, it reads only these pull requests.
 */
export async function readBitbucketPullRequests(input: {
  accessToken: string
  repositories: readonly string[]
  ids?: ReadonlyMap<string, readonly number[]> | undefined
  existing: ReadonlyArray<{ path: string; sha: string | null }>
  states: Readonly<Record<string, BitbucketReadState>>
  /** The requests that the hour has at the start. */
  left: number
  /** Take one request of the hour. False when there is none. */
  take: () => Promise<boolean>
}): Promise<BitbucketRead> {
  const start = new Date()
  let left = input.left
  let nearLimit = false
  let stopped = false
  const get: Get = async (path, search) => {
    if (nearLimit || !(await input.take())) throw new BitbucketRateLimitError()
    left -= 1
    const response = await bitbucketGet(input.accessToken, path, search)
    nearLimit = response.headers.get("x-ratelimit-nearlimit") === "true"
    return response
  }
  /** False when the read of all repositories must stop. */
  const attempt = async (
    read: () => Promise<void>,
    failed: (error: unknown) => void,
  ): Promise<boolean> => {
    try {
      await read()
      return true
    } catch (error) {
      if (error instanceof BitbucketUnauthorizedError) throw error
      if (!(error instanceof BitbucketRateLimitError)) {
        failed(error)
        return true
      }
      stopped = true
      return false
    }
  }

  const walks = input.repositories.map(
    (repository) =>
      new Walk(repository, input.existing, input.states[repository], start),
  )
  const plan: Array<{ walk: Walk; item: PullRequest }> = []
  const failWalk = (walk: Walk) => (error: unknown) => {
    walk.error = error
    walk.done = true
    walk.queue = []
  }
  if (input.ids) {
    for (const walk of walks) {
      const ids = input.ids.get(walk.repository) ?? []
      for (let index = 0; index < ids.length && !stopped; index += PAGE)
        await attempt(async () => {
          const page = await listPage(get, walk.repository, {
            ids: ids.slice(index, index + PAGE),
          })
          if (page === "not_found") walk.missing = true
          else for (const item of page.items) plan.push({ walk, item })
        }, failWalk(walk))
    }
  } else {
    for (const walk of walks)
      if (!(await attempt(() => walk.fill(get), failWalk(walk)))) break
    let cost = 0
    while (!stopped) {
      const [walk] = walks
        .filter(({ queue }) => queue.length > 0)
        .sort((a, b) => updatedAt(b.queue[0]) - updatedAt(a.queue[0]))
      const item = walk?.queue[0]
      if (!walk || !item) break
      cost += item.commentCount > 0 ? 1 : 0
      if (cost > left) {
        stopped = true
        break
      }
      walk.queue.shift()
      plan.push({ walk, item })
      await attempt(() => walk.fill(get), failWalk(walk))
    }
  }

  const changedFiles = new Map<Walk, Map<number, string[]>>()
  for (const walk of walks) {
    const merges = plan.flatMap(({ walk: owner, item }) =>
      owner === walk && item.state === "MERGED" && item.base && item.merge
        ? [{ id: item.id, base: item.base, merge: item.merge }]
        : [],
    )
    if (!merges.length || walk.error) continue
    try {
      changedFiles.set(
        walk,
        await readChangedFiles({
          accessToken: input.accessToken,
          repository: walk.repository,
          merges,
        }),
      )
    } catch (error) {
      failWalk(walk)(error)
    }
  }

  const unread = new Map<Walk, PullRequest>()
  let outOfRequests = false
  for (const { walk, item } of plan) {
    if (walk.error) continue
    if (!outOfRequests)
      outOfRequests = !(await attempt(
        async () => {
          const read =
            item.commentCount > 0
              ? await readComments(get, walk.repository, item.id)
              : { comments: [], moreComments: false }
          walk.written.push(
            bitbucketPullRequestFile(walk.repository, item, {
              ...read,
              files: changedFiles.get(walk)?.get(item.id) ?? [],
            }),
          )
        },
        // One pull request that fails does not stop the others. A later sync
        // reads it again.
        (error) => {
          walk.failedUpdate ||= walk.known.has(walk.pathOf(item))
          getLogger().warn("A Bitbucket pull request could not be read", {
            step: "bitbucket.pull_request.read",
            pullRequest: item.id,
            error: error instanceof Error ? error.message : String(error),
          })
        },
      ))
    if (outOfRequests && !unread.has(walk)) unread.set(walk, item)
  }

  const states: Record<string, BitbucketReadState> = {}
  if (!input.ids)
    for (const walk of walks) {
      const state = walk.stateAfter(unread.get(walk), start)
      if (state) states[walk.repository] = state
    }
  return {
    repositories: new Map(
      walks.map((walk) => [
        walk.repository,
        walk.error
          ? { error: walk.error }
          : walk.missing
            ? { missing: true }
            : { files: walk.written },
      ]),
    ),
    states,
    stopped,
  }
}

const updatedAt = (item: PullRequest | undefined) =>
  item ? Date.parse(item.updatedAt) : 0
