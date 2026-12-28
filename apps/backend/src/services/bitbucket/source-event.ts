import { z } from "zod"

const changeSchema = z.object({
  /** `<workspace>/<repository>`, in lowercase. */
  repository: z.string(),
  id: z.number().int().positive(),
})
const eventSchema = z.object({ changes: z.array(changeSchema) })

export type BitbucketPullRequestChange = z.infer<typeof changeSchema>
export type BitbucketSourceEvent = z.infer<typeof eventSchema>

/** The changes of a queued event, or undefined for a full sync. */
export function bitbucketEventChanges(
  event: unknown,
): BitbucketPullRequestChange[] | undefined {
  return eventSchema.safeParse(event).data?.changes
}

/**
 * Join the events of the webhooks of one window (CTX-1595). The sync reads
 * each changed pull request one time, as it is now. An event that cannot be
 * read, or more than 200 pull requests, give `undefined`: a full sync.
 */
export function mergeBitbucketSourceEvents(
  events: readonly unknown[],
): BitbucketSourceEvent | undefined {
  const changes = new Map<string, BitbucketPullRequestChange>()
  for (const event of events) {
    const read = bitbucketEventChanges(event)
    if (!read) return undefined
    for (const change of read)
      changes.set(`${change.repository}#${change.id}`, change)
  }
  return changes.size <= 200 ? { changes: [...changes.values()] } : undefined
}

const pullRequestEventSchema = z.object({
  repository: z.object({ full_name: z.string() }),
  pullrequest: z.object({
    id: z.number().int().positive(),
    state: z.string(),
  }),
})

/**
 * The pull request that a webhook changed, or undefined for another event. The
 * mirror holds only merged and declined ones, so an event of an open one
 * changes nothing.
 */
export function bitbucketPullRequestChange(
  payload: unknown,
): BitbucketPullRequestChange | undefined {
  const { data } = pullRequestEventSchema.safeParse(payload)
  if (!data || !["MERGED", "DECLINED"].includes(data.pullrequest.state))
    return undefined
  return {
    repository: data.repository.full_name.toLowerCase(),
    id: data.pullrequest.id,
  }
}
