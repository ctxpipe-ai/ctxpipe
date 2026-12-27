import { z } from "zod"

/** The most changed items of one joined event. More give a full sync. */
const MAX_EVENT_ITEMS = 200

const changeSchema = z.object({
  /** The full project path, in lowercase. */
  project: z.string(),
  kind: z.enum(["mergeRequest", "issue"]),
  iid: z.string().regex(/^\d+$/),
})
const gitlabSourceEventSchema = z.object({ changes: z.array(changeSchema) })

export type GitlabItemChange = z.infer<typeof changeSchema>
export type GitlabSourceEvent = z.infer<typeof gitlabSourceEventSchema>

/** The changes of a queued event, or undefined for a full sync. */
export function gitlabEventChanges(
  event: unknown,
): GitlabItemChange[] | undefined {
  return gitlabSourceEventSchema.safeParse(event).data?.changes
}

/**
 * Join the events of the webhooks of one window (CTX-1595). The sync reads
 * each changed item one time, as it is now. An event that cannot be read, or
 * too many items, give `undefined`: a full sync.
 */
export function mergeGitlabSourceEvents(
  events: readonly unknown[],
): GitlabSourceEvent | undefined {
  const changes = new Map<string, GitlabItemChange>()
  for (const event of events) {
    const read = gitlabEventChanges(event)
    if (!read) return undefined
    for (const change of read)
      changes.set(`${change.project}:${change.kind}:${change.iid}`, change)
  }
  return changes.size <= MAX_EVENT_ITEMS
    ? { changes: [...changes.values()] }
    : undefined
}

const iid = z.number().int().positive()
const project = z.object({ path_with_namespace: z.string() })

const itemEventSchema = z.discriminatedUnion("object_kind", [
  z.object({
    object_kind: z.literal("merge_request"),
    project,
    object_attributes: z.object({ iid, state: z.string() }),
  }),
  z.object({
    object_kind: z.literal("issue"),
    project,
    object_attributes: z.object({ iid }),
  }),
  z.object({
    object_kind: z.literal("work_item"),
    project,
    object_attributes: z.object({ iid }),
  }),
  z.object({
    object_kind: z.literal("note"),
    project,
    merge_request: z.object({ iid, state: z.string() }).nullish(),
    issue: z.object({ iid }).nullish(),
  }),
])

/**
 * The item that a merge request, issue or comment webhook changed, or
 * undefined for another event. The mirror holds only merged merge requests,
 * so an event of an open one changes nothing.
 */
export function gitlabItemChange(
  payload: unknown,
): GitlabItemChange | undefined {
  const { data } = itemEventSchema.safeParse(payload)
  if (!data) return undefined
  const path = data.project.path_with_namespace.toLowerCase()
  const mergeRequest =
    data.object_kind === "merge_request"
      ? data.object_attributes
      : data.object_kind === "note"
        ? data.merge_request
        : null
  if (mergeRequest)
    return mergeRequest.state === "merged"
      ? {
          project: path,
          kind: "mergeRequest",
          iid: String(mergeRequest.iid),
        }
      : undefined
  const issue =
    data.object_kind === "issue" || data.object_kind === "work_item"
      ? data.object_attributes
      : data.object_kind === "note"
        ? data.issue
        : null
  return issue
    ? { project: path, kind: "issue", iid: String(issue.iid) }
    : undefined
}
