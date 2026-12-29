import { z } from "zod"

import type { BitbucketReadState } from "../../lib/connection-config.js"
import { getLogger } from "../../observability/logger.js"
import type { GitFileChange } from "../git/file-change.js"
import { GITHUB_PR_LIST_MAX } from "../github/pull-request-mirror/types.js"
import {
  type ChangedFiles,
  COMMIT,
  withBitbucketHistory,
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

/** The part of the bytes of a sync that the reads leave for the paths. */
const RENDER_BYTES = 16 * 1024 * 1024

/** What the repositories of one sync share. */
type Pass = {
  get: Get
  /** A limit stopped the sync: it goes on in the next one. */
  stopped: boolean
  /** The bytes that the texts and the files of this sync can still take. */
  bytes: number
}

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

const bytesOf = (texts: readonly string[]) =>
  texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0)

/** The comments that are published and not deleted, the oldest first. */
async function readComments(
  get: Get,
  repository: string,
  id: number,
): Promise<{ comments: BitbucketComment[]; moreComments: boolean }> {
  const comments: BitbucketComment[] = []
  let next = true
  let bytes = 0
  let full = false
  // At most 2,000 comments, as in the GitHub mirror, and 8 MiB of text, so that
  // each pull request fits in one sync. Deleted and pending ones do not count,
  // so the pages have a limit of their own.
  const limit = 2000
  const maxBytes = 8 * 1024 * 1024
  for (let page = 1; next && !full && comments.length < limit; page += 1) {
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
    for (const comment of read.values) {
      if (comment.deleted || comment.pending) continue
      const body = comment.content?.raw ?? ""
      bytes += Buffer.byteLength(body)
      full = bytes > maxBytes
      if (full) break
      comments.push({
        author: comment.user,
        createdAt: comment.created_on,
        body,
        file: comment.inline?.path ?? null,
        line: comment.inline?.to ?? comment.inline?.from ?? null,
      })
    }
    next = read.next !== undefined
  }
  return {
    comments: comments.slice(0, limit).reverse(),
    moreComments: next || full || comments.length > limit,
  }
}

/**
 * The changed paths of one pull request whose commits git does not give, or
 * null when Bitbucket does not have them. The repository answers for a commit
 * of a fork too. The API answers the diffstat of a pull request with a redirect
 * to this address, and the client follows none.
 */
async function readDiffstat(
  get: Get,
  repository: string,
  { source, base }: PullRequest,
): Promise<ChangedFiles | null> {
  if (!source || !base || !COMMIT.test(source) || !COMMIT.test(base))
    return null
  const response = await get(
    `/repositories/${repository}/diffstat/${source}..${base}`,
    [
      ["topic", "true"],
      ["pagelen", String(GITHUB_PR_LIST_MAX)],
      ["fields", "next,values.new.path,values.old.path"],
    ],
  )
  if (isBitbucketNotFound(response)) {
    response.body?.cancel().catch(() => {})
    return null
  }
  const side = z.object({ path: z.string() }).nullish()
  const { values, next } = await readBitbucketJson(
    response,
    z.object({
      next: z.string().optional(),
      values: z.array(z.object({ new: side, old: side })).default([]),
    }),
    "diffstat",
  )
  const all = new Set(
    values.flatMap((file) =>
      [file.old?.path ?? [], file.new?.path ?? []].flat(),
    ),
  )
  return {
    paths: [...all].slice(0, GITHUB_PR_LIST_MAX),
    complete: !next && all.size <= GITHUB_PR_LIST_MAX,
  }
}

/**
 * The read of one repository, and its position.
 *
 * One rule holds for each failure of a request ({@link fail}): a pull request
 * that has no file yet goes to `retry`, and a list that fails ends its part,
 * the changes or the import. The files and the position stay, and the state
 * shows that the read is not complete. A limit also stops the whole sync.
 */
class Walk {
  readonly root: string
  readonly known: ReadonlySet<string>
  /** Read, and not written into a file yet. */
  readonly read = new Map<
    number,
    { item: PullRequest } & Awaited<ReturnType<typeof readComments>>
  >()
  readonly files: GitFileChange[] = []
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

  constructor(
    readonly repository: string,
    existing: ReadonlyArray<{ path: string; sha: string | null }>,
    state: BitbucketReadState | undefined,
    readonly start: Date,
    private readonly pass: Pass,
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
    return this.missing || this.pass.stopped
  }

  /** The one rule for a failure, of a list or of the pull request `id`. */
  private fail(error: unknown, id?: number): void {
    if (error instanceof BitbucketUnauthorizedError) throw error
    if (id !== undefined && this.state && !this.state.retry.includes(id))
      this.state.retry.push(id)
    if (error instanceof BitbucketRateLimitError) {
      this.pass.stopped = true
      return
    }
    getLogger().warn(
      "A Bitbucket request failed, and a later sync repeats it",
      {
        step: "bitbucket.pull_requests.read",
        repository: this.repository,
        pullRequest: id,
        error: error instanceof Error ? error.message : String(error),
      },
    )
  }

  /** Run a part of the read. True when it got to its end. */
  async run(part: () => Promise<void>): Promise<boolean> {
    if (this.ended) return false
    try {
      await part()
    } catch (error) {
      this.fail(error)
      return false
    }
    return !this.ended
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
    part: "changes" | "import",
    select: { q: string; sort: string; page: number },
  ) {
    this.pages[part] += 1
    if (this.pages[part] > MAX_PAGES)
      throw new PageLimitError("pull request list")
    if (this.pass.bytes <= RENDER_BYTES) throw new BitbucketRateLimitError()
    const list = await listPage(this.pass.get, this.repository, select)
    this.missing = !list
    return list
  }

  /** Read one pull request, and hold it until {@link render}. */
  private async readItem(item: PullRequest): Promise<void> {
    this.tried.add(item.id)
    try {
      if (this.pass.bytes <= RENDER_BYTES) throw new BitbucketRateLimitError()
      const discussion =
        item.commentCount > 0
          ? await readComments(this.pass.get, this.repository, item.id)
          : { comments: [], moreComments: false }
      this.read.set(item.id, { item, ...discussion })
      this.pass.bytes -= textBytes({ item, ...discussion })
      if (this.state)
        this.state.retry = this.state.retry.filter((id) => id !== item.id)
    } catch (error) {
      this.fail(error, item.id)
    }
  }

  /** Read these pull requests, for an event or for another try. */
  async readIds(ids: readonly number[]): Promise<void> {
    for (let index = 0; index < ids.length; index += PAGE) {
      const page = await listPage(this.pass.get, this.repository, {
        ids: ids.slice(index, index + PAGE),
      })
      this.missing = !page
      if (!page) return
      for (const item of page.values) {
        if (isMirrored(item)) await this.readItem(item)
        if (this.pass.stopped) return
      }
      // One that is gone needs no other try.
      const given = new Set(page.values.map(({ id }) => id))
      if (this.state)
        this.state.retry = this.state.retry.filter(
          (id) => !ids.slice(index, index + PAGE).includes(id) || given.has(id),
        )
    }
  }

  /** Read only the pull requests of an event. */
  async readEvent(ids: readonly number[]): Promise<void> {
    // The mark shows a failure until a full sync read the rest.
    if (!(await this.run(() => this.readIds(ids))) && this.state)
      this.state.stopped = true
  }

  /** Try again those that failed in an earlier sync. */
  readFailed(): Promise<void> {
    return this.readIds(
      this.state?.retry.filter((id) => !this.tried.has(id)) ?? [],
    )
  }

  /**
   * Read each change after the position, the oldest first. The position moves
   * with each one, so a stop continues there and reads none again.
   */
  async readChanges(): Promise<void> {
    const { state } = this
    if (!state) return
    state.stopped = true
    await this.run(async () => {
      const seen = new Set<number>()
      for (let page = 1; ;) {
        const list = await this.list("changes", {
          q: `updated_on >= ${state.at}`,
          sort: "updated_on",
          page,
        })
        if (!list) return
        const fresh = list.values.filter(({ id }) => !seen.has(id))
        for (const item of fresh) {
          seen.add(item.id)
          if (isMirrored(item)) await this.readItem(item)
          if (this.pass.stopped) return
          state.at = item.updatedAt
        }
        if (!list.next) break
        // A change during the read moves the pages, so the next list starts at
        // the position. Only equal times need the next page.
        page = fresh.length ? 1 : page + 1
      }
      state.stopped = false
      state.at = this.position()
    })
  }

  /** List the import, the last changed first, until one waits in the queue. */
  async fill(): Promise<void> {
    while (!this.queue.length && !this.ended) {
      const { state } = this
      const restart = !state || (this.again && !this.listed)
      if (!restart && state.left <= 0) return
      const before = restart ? null : state.before
      const list = await this.list("import", {
        q: before ? `updated_on <= ${before}` : "",
        sort: "-updated_on",
        page: this.page,
      })
      if (!list) return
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
      this.pass.bytes -= queueBytes(fresh)
      this.page = fresh.length ? 1 : this.page + 1
      if (!list.next && !fresh.length && this.state) this.state.left = 0
    }
  }

  /** Read the first one of the queue, and move the position of the import. */
  async readNext(): Promise<void> {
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
      !this.tried.has(item.id)
    )
      await this.readItem(item)
    if (this.pass.stopped) return
    this.queue.shift()
    this.pass.bytes += queueBytes([item])
    if (!counted) state.left -= 1
    state.before = item.updatedAt
    if (state.left <= 0) this.dropQueue()
    await this.fill()
  }

  dropQueue(): void {
    this.pass.bytes += queueBytes(this.queue)
    this.queue = []
  }

  /**
   * Write the files of the pull requests that this sync read. The text of each
   * one goes when its file is there. A pull request whose changed files did not
   * come gets no file now, so that no file changes only because of a failure.
   */
  async render(accessToken: string): Promise<void> {
    const { pass, repository } = this
    await withBitbucketHistory({ accessToken, repository }, async (pathsOf) => {
      for (const [id, held] of this.read) {
        const { item, ...discussion } = held
        this.read.delete(id)
        try {
          const files =
            (await pathsOf(item)) ??
            (await readDiffstat(pass.get, repository, item))
          if (bytesOf(files?.paths ?? []) > pass.bytes + textBytes(held))
            throw new BitbucketRateLimitError()
          const file = bitbucketPullRequestFile(repository, item, {
            ...discussion,
            files,
          })
          this.files.push(file)
          pass.bytes -= bytesOf([file.content])
        } catch (error) {
          this.fail(error, id)
        } finally {
          pass.bytes += textBytes(held)
        }
      }
    })
  }

  /** The state to save, with the files that the Workspaces have now. */
  stateAfter(event: boolean): BitbucketReadState | undefined {
    if (event || !this.state) return this.state
    const files = new Set([
      ...this.known,
      ...this.files.map(({ path }) => path),
    ])
    return { ...this.state, files: files.size }
  }
}

/** The bytes of the texts that a pull request holds before it has a file. */
const textBytes = ({
  item,
  comments,
}: {
  item: ListedPullRequest
  comments: readonly BitbucketComment[]
}) =>
  bytesOf([
    item.title,
    item.description,
    item.reason,
    String(item.sourceBranch),
    String(item.targetBranch),
    ...[item.author, item.closedBy, ...item.approvedBy].map(String),
    ...item.reviewers.map(({ name }) => String(name)),
    ...comments.flatMap(({ author, body, file }) => [
      String(author),
      body,
      String(file),
    ]),
  ])

/** The bytes of the texts of the pull requests that wait in a queue. */
const queueBytes = (items: readonly ListedPullRequest[]) =>
  items.reduce((sum, item) => sum + textBytes({ item, comments: [] }), 0)

/** A time as the filter of the API takes it. */
const apiTime = (time: number) =>
  new Date(time).toISOString().replace("Z", "+00:00")

export type BitbucketRead = {
  /** The files of each repository that the token reads. */
  repositories: Map<string, { files: GitFileChange[] } | { missing: true }>
  states: Record<string, BitbucketReadState>
  /** A limit stopped the read, and pull requests wait. */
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
 *
 * All that stays in memory has one limit of 64 MiB: the texts, the changed
 * paths and the files. It stops the read as the limit of the requests does.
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
  const { accessToken, ids } = input
  let nearLimit = false
  const maxBytes = 64 * 1024 * 1024
  const pass: Pass = {
    stopped: false,
    bytes: maxBytes,
    async get(path, search) {
      if (nearLimit || !(await input.take()))
        throw new BitbucketRateLimitError()
      const response = await bitbucketGet(accessToken, path, search)
      nearLimit = response.headers.get("x-ratelimit-nearlimit") === "true"
      return response
    },
  }
  const walks = input.repositories.map(
    (repository) =>
      new Walk(
        repository,
        input.existing,
        input.states[repository],
        start,
        pass,
      ),
  )
  if (ids)
    for (const walk of walks)
      await walk.readEvent(ids.get(walk.repository) ?? [])
  else {
    for (const walk of walks) await walk.readChanges()
    let waiting = false
    for (const walk of walks) {
      // The lists of many repositories must leave space for the comments.
      if (pass.bytes < maxBytes / 2) waiting = true
      else await walk.run(() => walk.fill())
    }
    for (;;) {
      const [walk] = walks
        .filter(({ queue, ended }) => queue.length > 0 && !ended)
        .sort((a, b) => updatedAt(b.queue[0]) - updatedAt(a.queue[0]))
      if (!walk) break
      await walk.run(() => walk.readNext())
    }
    // The last ones, so that one that fails each time takes no request of the
    // others.
    for (const walk of walks) await walk.run(() => walk.readFailed())
    pass.stopped ||= waiting
  }

  const repositories: BitbucketRead["repositories"] = new Map()
  const states: BitbucketRead["states"] = {}
  for (const walk of walks) walk.dropQueue()
  for (const walk of walks) {
    await walk.render(accessToken)
    repositories.set(
      walk.repository,
      walk.missing && !walk.files.length
        ? { missing: true }
        : { files: walk.files },
    )
    const state = walk.stateAfter(ids !== undefined)
    if (state) states[walk.repository] = state
  }
  return { repositories, states, stopped: pass.stopped }
}

const updatedAt = (item: ListedPullRequest | undefined) =>
  item ? Date.parse(item.updatedAt) : 0
