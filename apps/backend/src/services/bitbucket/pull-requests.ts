import { z } from "zod"

import type { BitbucketReadState } from "../../lib/connection-config.js"
import { getLogger } from "../../observability/logger.js"
import type { GitFileChange } from "../git/file-change.js"
import { GITHUB_PR_LIST_MAX } from "../github/pull-request-mirror/types.js"
import {
  type ChangedFiles,
  COMMIT,
  type PathBudget,
  readChangedFiles,
} from "./changed-files.js"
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

const PAGE = 50
/** A list that has more pages in one sync is a fault, and it stops. */
const MAX_PAGES = 100

class PageLimitError extends Error {
  constructor(list: string) {
    super(`Bitbucket gave more than ${MAX_PAGES} pages for the ${list}`)
    this.name = "PageLimitError"
  }
}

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
    state: item.state,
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
    source: item.source?.commit?.hash,
    merge: item.merge_commit?.hash,
    commentCount: item.comment_count,
    createdAt: item.created_on,
    updatedAt: item.updated_on,
    closedAt: item.closed_on ?? null,
  }))

type ListedPullRequest = z.infer<typeof pullRequestSchema>
type PullRequest = ListedPullRequest & { state: "MERGED" | "DECLINED" }

/** The query asks for no open one and no draft; this check does not trust it. */
const isMirrored = (item: ListedPullRequest): item is PullRequest =>
  (item.state === "MERGED" || item.state === "DECLINED") && !item.draft

type Get = (
  path: string,
  search: ReadonlyArray<readonly [string, string]>,
) => Promise<Response>

/** One page of merged and declined pull requests, or null without access. */
async function listPage(
  get: Get,
  repository: string,
  select:
    | { ids: readonly number[] }
    | { q: string; sort: string; page: number },
) {
  const fields = [
    ...["id", "title", "state", "draft", "summary.raw", "reason"],
    ...["author.display_name", "closed_by.display_name"],
    ...["participants.role", "participants.approved", "participants.state"],
    ...["participants.user.display_name", "source.branch.name"],
    ...["source.commit.hash", "destination.branch.name"],
    ...["destination.commit.hash", "merge_commit.hash", "comment_count"],
    ...["created_on", "updated_on", "closed_on"],
  ].map((field) => `values.${field}`)
  const response = await get(`/repositories/${repository}/pullrequests`, [
    ["state", "MERGED"],
    ["state", "DECLINED"],
    ["pagelen", String(PAGE)],
    ["fields", ["next", "size", ...fields].join(",")],
    ...("ids" in select
      ? [["q", select.ids.map((id) => `id=${id}`).join(" OR ")] as const]
      : [
          ...(select.q ? [["q", select.q] as const] : []),
          ["sort", select.sort] as const,
          ["page", String(select.page)] as const,
        ]),
  ])
  if (isBitbucketNotFound(response)) {
    response.body?.cancel().catch(() => {})
    return null
  }
  return readBitbucketJson(
    response,
    z.object({
      next: z.string().optional(),
      size: z.number().optional(),
      values: z.array(pullRequestSchema).default([]),
    }),
    "pull request list",
  )
}

/** The comments that are published and not deleted, the oldest first. */
async function readComments(
  get: Get,
  repository: string,
  id: number,
): Promise<{ comments: BitbucketComment[]; moreComments: boolean }> {
  const comments: BitbucketComment[] = []
  let next = true
  // At most 2,000 comments, as in the GitHub mirror. Deleted and pending ones
  // do not count, so the pages have a limit of their own.
  const limit = 2000
  for (let page = 1; next && comments.length < limit; page += 1) {
    if (page > MAX_PAGES)
      throw new PageLimitError(`comments of pull request ${id}`)
    const read = await readBitbucketJson(
      await get(`/repositories/${repository}/pullrequests/${id}/comments`, [
        ["pagelen", "100"],
        ["page", String(page)],
        ["sort", "-created_on"],
        [
          "fields",
          "next,values.deleted,values.pending,values.content.raw,values.user.display_name,values.created_on,values.inline.path,values.inline.from,values.inline.to",
        ],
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
    for (const comment of read.values)
      if (!comment.deleted && !comment.pending)
        comments.push({
          author: comment.user,
          createdAt: comment.created_on,
          body: comment.content?.raw ?? "",
          file: comment.inline?.path ?? null,
          line: comment.inline?.to ?? comment.inline?.from ?? null,
        })
    next = read.next !== undefined
  }
  return {
    comments: comments.slice(0, limit).reverse(),
    moreComments: next || comments.length > limit,
  }
}

/**
 * The changed paths of one pull request whose commits git does not give, or
 * null. The repository answers for a commit of a fork too. The API answers the
 * diffstat of a pull request with a redirect to this address, and the client
 * follows none.
 */
async function readDiffstat(
  get: Get,
  repository: string,
  { id, source, base }: PullRequest,
  budget: PathBudget,
): Promise<ChangedFiles | null> {
  if (!source || !base || !COMMIT.test(source) || !COMMIT.test(base))
    return null
  try {
    const { values, next } = await readBitbucketJson(
      await get(`/repositories/${repository}/diffstat/${source}..${base}`, [
        ["topic", "true"],
        ["pagelen", String(GITHUB_PR_LIST_MAX)],
        ["fields", "next,values.new.path,values.old.path"],
      ]),
      z.object({
        next: z.string().optional(),
        values: z
          .array(
            z.object({
              new: z.object({ path: z.string() }).nullish(),
              old: z.object({ path: z.string() }).nullish(),
            }),
          )
          .default([]),
      }),
      "diffstat",
    )
    const all = new Set(
      values.flatMap((file) =>
        [file.old?.path, file.new?.path].filter((path) => path !== undefined),
      ),
    )
    const paths: string[] = []
    for (const path of all) {
      const bytes = Buffer.byteLength(path)
      if (paths.length >= GITHUB_PR_LIST_MAX || bytes > budget.bytes) break
      budget.bytes -= bytes
      paths.push(path)
    }
    return { paths, complete: !next && paths.length === all.size }
  } catch (error) {
    if (error instanceof BitbucketUnauthorizedError) throw error
    getLogger().warn("The changed files of a Bitbucket pull request are lost", {
      step: "bitbucket.pull_request.diffstat",
      pullRequest: id,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/** The read of one repository, and its position. */
class Walk {
  readonly root: string
  readonly known: ReadonlySet<string>
  readonly read = new Map<
    number,
    { item: PullRequest } & Awaited<ReturnType<typeof readComments>>
  >()
  /** Undefined until the first list of the import. */
  state: BitbucketReadState | undefined
  /** Some files were lost, or a new Workspace needs them: import again. */
  readonly again: boolean
  readonly resumedAt: string | null
  queue: ListedPullRequest[] = []
  private readonly seen = new Set<number>()
  /** The pull requests that this sync read, or tried to read. */
  private readonly tried = new Set<number>()
  private readonly pages = { changes: 0, import: 0 }
  private page = 1
  private listed = false
  missing = false
  error: unknown

  constructor(
    readonly repository: string,
    existing: ReadonlyArray<{ path: string; sha: string | null }>,
    state: BitbucketReadState | undefined,
    readonly start: Date,
  ) {
    this.root = bitbucketPullRequestsRoot(repository)
    // A path with no sha is not in each Workspace that selects the repository.
    this.known = new Set(
      existing
        .filter(({ path, sha }) => sha !== null && path.startsWith(this.root))
        .map(({ path }) => path),
    )
    this.again = state !== undefined && this.known.size < state.files
    this.state = state && { ...state, retry: [...state.retry] }
    this.resumedAt = this.again ? null : (state?.before ?? null)
  }

  get ended(): boolean {
    return this.missing || this.error !== undefined
  }

  pathOf({ id }: { id: number }): string {
    return `${this.root}${id}.md`
  }

  /**
   * The next sync starts two days back: the commit of a queued write can still
   * fail, and then that sync writes the files again. The parts of an import
   * follow each other each hour, so they start only some minutes back. Else
   * the same changes could use up each hour.
   */
  private position(): string {
    const importing = !this.state || this.state.left > 0
    return apiTime(
      this.start.getTime() - (importing ? 5 : 2 * 24 * 60) * 60 * 1000,
    )
  }

  /**
   * One page of the changes or of the import. Each has its own limit, so an
   * endless list of changes does not hold the import.
   */
  private async list(
    get: Get,
    part: "changes" | "import",
    select: { q: string; sort: string; page: number },
  ) {
    this.pages[part] += 1
    if (this.pages[part] > MAX_PAGES)
      throw new PageLimitError("pull request list")
    return listPage(get, this.repository, select)
  }

  /** Read one pull request. A failure goes to the next sync. */
  async readItem(get: Get, item: PullRequest): Promise<void> {
    this.tried.add(item.id)
    let failed = false
    try {
      this.read.set(item.id, {
        item,
        ...(item.commentCount > 0
          ? await readComments(get, this.repository, item.id)
          : { comments: [], moreComments: false }),
      })
    } catch (error) {
      if (
        error instanceof BitbucketRateLimitError ||
        error instanceof BitbucketUnauthorizedError
      )
        throw error
      failed = true
      getLogger().warn("A Bitbucket pull request could not be read", {
        step: "bitbucket.pull_request.read",
        pullRequest: item.id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    if (this.state)
      this.state.retry = [
        ...this.state.retry.filter((id) => id !== item.id),
        ...(failed ? [item.id] : []),
      ].slice(-PAGE)
  }

  async readIds(get: Get, ids: readonly number[]): Promise<void> {
    for (let index = 0; index < ids.length; index += PAGE) {
      const page = await listPage(get, this.repository, {
        ids: ids.slice(index, index + PAGE),
      })
      if (!page) {
        this.missing = true
        return
      }
      for (const item of page.values)
        if (isMirrored(item)) await this.readItem(get, item)
      // One that is gone needs no other try.
      const given = new Set(page.values.map(({ id }) => id))
      if (this.state)
        this.state.retry = this.state.retry.filter(
          (id) => !ids.includes(id) || given.has(id),
        )
    }
  }

  /** Try again those that failed in an earlier sync. */
  async readFailed(get: Get): Promise<void> {
    const ids = this.state?.retry.filter((id) => !this.tried.has(id)) ?? []
    await this.readIds(get, ids)
  }

  /**
   * Read each change after the position, the oldest first. The position moves
   * with each one, so a stop continues there and reads none again.
   */
  async readChanges(get: Get): Promise<void> {
    const { state } = this
    if (!state) return
    const seen = new Set<number>()
    for (let page = 1; !this.missing;) {
      const list = await this.list(get, "changes", {
        q: `updated_on >= ${state.at}`,
        sort: "updated_on",
        page,
      })
      if (!list) {
        this.missing = true
        return
      }
      const fresh = list.values.filter(({ id }) => !seen.has(id))
      for (const item of fresh) {
        seen.add(item.id)
        if (isMirrored(item)) await this.readItem(get, item)
        state.at = item.updatedAt
      }
      if (!list.next) break
      // A change during the read moves the pages, so the next list starts at
      // the position. Only equal times need the next page.
      page = fresh.length ? 1 : page + 1
    }
    state.stopped = false
    state.at = this.position()
  }

  /** List the import, the last changed first, until one waits in the queue. */
  async fill(get: Get): Promise<void> {
    while (!this.queue.length && !this.ended) {
      const { state } = this
      const restart = !state || (this.again && !this.listed)
      if (!restart && state.left <= 0) return
      const before = restart ? null : state.before
      const list = await this.list(get, "import", {
        q: before ? `updated_on <= ${before}` : "",
        sort: "-updated_on",
        page: this.page,
      })
      if (!list) {
        this.missing = true
        return
      }
      if (restart) {
        // The first import reads the 200 that changed last.
        const total = Math.min(200, list.size ?? PAGE)
        this.state = {
          at: state?.at ?? this.position(),
          stopped: false,
          before: null,
          total,
          left: total,
          retry: state?.retry ?? [],
          files: 0,
        }
      }
      this.listed = true
      const fresh = list.values.filter(({ id }) => !this.seen.has(id))
      for (const { id } of fresh) this.seen.add(id)
      this.queue = fresh
      this.page = fresh.length ? 1 : this.page + 1
      if (!list.next && !fresh.length && this.state) this.state.left = 0
    }
  }

  /** Read the first one of the queue, and move the position of the import. */
  async readNext(get: Get): Promise<void> {
    const [item] = this.queue
    const { state } = this
    if (!item || !state) return
    const known = this.known.has(this.pathOf(item))
    // The last part of the import read and counted the one at its end.
    const counted = known && item.updatedAt === this.resumedAt
    if (
      isMirrored(item) &&
      !counted &&
      !(known && this.again) &&
      !this.read.has(item.id)
    )
      await this.readItem(get, item)
    this.queue.shift()
    if (!counted) state.left -= 1
    state.before = item.updatedAt
    if (state.left <= 0) this.queue = []
  }

  /** The state to save, with the files that the Workspaces have now. */
  stateAfter(ids: boolean): BitbucketReadState | undefined {
    if (this.ended || !this.state) return undefined
    if (ids) return this.state
    const files = new Set(this.known)
    for (const id of this.read.keys()) files.add(this.pathOf({ id }))
    return { ...this.state, files: files.size }
  }
}

/** A time as the filter of the API takes it. */
const apiTime = (time: number) =>
  new Date(time).toISOString().replace("Z", "+00:00")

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
 * Read the pull requests of the repositories until the requests of the hour
 * are used up: first each change since the last sync, then the import, the
 * last changed of all repositories first. A list page gives 50 pull requests
 * with their description and reviewers. Only a new or changed pull request
 * with comments costs one request more (ADR-095). The read never says that a
 * file must go: Bitbucket opens no merged or declined pull request again. With
 * `ids`, it reads only these pull requests.
 */
export async function readBitbucketPullRequests(input: {
  accessToken: string
  repositories: readonly string[]
  ids?: ReadonlyMap<string, readonly number[]> | undefined
  existing: ReadonlyArray<{ path: string; sha: string | null }>
  states: Readonly<Record<string, BitbucketReadState>>
  /** Take one request of the hour. False when there is none. */
  take: () => Promise<boolean>
}): Promise<BitbucketRead> {
  const start = new Date()
  let nearLimit = false
  let stopped = false
  const get: Get = async (path, search) => {
    if (nearLimit || !(await input.take())) throw new BitbucketRateLimitError()
    const response = await bitbucketGet(input.accessToken, path, search)
    nearLimit = response.headers.get("x-ratelimit-nearlimit") === "true"
    return response
  }
  /** A failure ends only its repository, and the limit stops all of them. */
  const attempt = async (walk: Walk, read: () => Promise<void>) => {
    if (stopped || walk.ended) return
    try {
      await read()
    } catch (error) {
      if (error instanceof BitbucketUnauthorizedError) throw error
      if (error instanceof BitbucketRateLimitError) stopped = true
      // The files that it read and its position stay, and its state shows that
      // it is not complete.
      else if (error instanceof PageLimitError)
        getLogger().error(error, {
          step: "bitbucket.pull_request.list",
          repository: walk.repository,
        })
      else walk.error = error
    }
  }

  const { ids } = input
  const walks = input.repositories.map(
    (repository) =>
      new Walk(repository, input.existing, input.states[repository], start),
  )
  for (const walk of walks) {
    // A stop below leaves the mark: the next full sync reads the rest.
    const wasStopped = walk.state?.stopped ?? false
    if (walk.state) walk.state.stopped = true
    await attempt(walk, async () => {
      if (!ids) return walk.readChanges(get)
      await walk.readIds(get, ids.get(walk.repository) ?? [])
      if (walk.state) walk.state.stopped = wasStopped
    })
  }
  if (!ids) {
    for (const walk of walks) await attempt(walk, () => walk.fill(get))
    while (!stopped) {
      const [walk] = walks
        .filter(({ queue, ended }) => queue.length > 0 && !ended)
        .sort((a, b) => updatedAt(b.queue[0]) - updatedAt(a.queue[0]))
      if (!walk) break
      await attempt(walk, async () => {
        await walk.readNext(get)
        await walk.fill(get)
      })
    }
    // The last ones, so that one that fails each time takes no request of the
    // others.
    for (const walk of walks) await attempt(walk, () => walk.readFailed(get))
  }

  const repositories: BitbucketRead["repositories"] = new Map()
  const states: BitbucketRead["states"] = {}
  const budget: PathBudget = { bytes: 64 * 1024 * 1024 }
  for (const walk of walks) {
    const reads = [...walk.read.values()]
    if (!walk.ended)
      try {
        const files = await readChangedFiles({
          accessToken: input.accessToken,
          repository: walk.repository,
          budget,
          changes: reads.flatMap(({ item }) => {
            const merged = item.state === "MERGED"
            const head = merged ? item.merge : item.source
            return item.base && head
              ? [{ id: item.id, base: item.base, head, merged }]
              : []
          }),
        })
        const written: GitFileChange[] = []
        for (const { item, ...read } of reads)
          written.push(
            bitbucketPullRequestFile(walk.repository, item, {
              ...read,
              files:
                files.get(item.id) ??
                (await readDiffstat(get, walk.repository, item, budget)),
            }),
          )
        repositories.set(walk.repository, { files: written })
      } catch (error) {
        walk.error = error
      }
    if (walk.error !== undefined)
      repositories.set(walk.repository, { error: walk.error })
    else if (walk.missing) repositories.set(walk.repository, { missing: true })
    const state = walk.stateAfter(ids !== undefined)
    if (state) states[walk.repository] = state
  }
  return { repositories, states, stopped }
}

const updatedAt = (item: ListedPullRequest | undefined) =>
  item ? Date.parse(item.updatedAt) : 0
