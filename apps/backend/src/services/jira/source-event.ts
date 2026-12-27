import { z } from "zod"

import type { JiraSourceScope } from "../../domain/workspace-sources/providers/jira.js"

/** More changed issues than this in one sync cost as much as a full sync. */
const JIRA_EVENT_MAX_ISSUES = 1_000

/** The changes of one or more Jira events, for the sources sync. */
const jiraSourceEventSchema = z.object({
  /** The projects that the change touches, or "any" when it does not tell. */
  projectKeys: z.union([z.literal("any"), z.array(z.string())]),
  /** The issues to read again. An attachment event has only the issue id. */
  issues: z.array(z.object({ id: z.string(), key: z.string().optional() })),
  /** The keys that an issue no longer has: it is deleted, or it moved. */
  removedKeys: z.array(z.string()),
  /** The change does not tell which files it touches: read all projects. */
  full: z.boolean(),
})
export type JiraSourceEvent = z.infer<typeof jiraSourceEventSchema>

const issueKey = z.string().regex(/^[A-Z][A-Z0-9_]*-\d+$/)
const issueId = z.coerce.string().regex(/^\d+$/)

/** `ENG-12` gives `ENG`. */
export const jiraProjectOfKey = (key: string) =>
  key.slice(0, key.lastIndexOf("-"))

const issuePayload = z.object({
  issue: z.object({ id: issueId, key: issueKey }),
  jiraEventTypeName: z.string().nullish(),
  changelog: z
    .object({
      items: z
        .array(
          z.object({
            field: z.string(),
            from: z.unknown(),
            fromString: z.unknown(),
          }),
        )
        .default([]),
    })
    .nullish(),
})
const attachmentPayload = z.object({
  attachment: z.object({ issueId }),
})
const linkPayload = z.object({
  sourceIssueId: issueId,
  destinationIssueId: issueId,
})

/**
 * The change that a Jira event of Forge describes, or null for an event that
 * the mirror does not use. A payload that does not parse gives a full sync,
 * so that no change is lost.
 * https://developer.atlassian.com/platform/forge/events-reference/jira/
 */
export function jiraSourceEventFromPayload(
  eventType: string,
  payload: unknown,
): JiraSourceEvent | null {
  const full: JiraSourceEvent = {
    projectKeys: "any",
    issues: [],
    removedKeys: [],
    full: true,
  }
  const byId = (...ids: string[]): JiraSourceEvent => ({
    ...full,
    issues: ids.map((id) => ({ id })),
    full: false,
  })
  switch (eventType) {
    case "avi:jira:created:issue":
    case "avi:jira:updated:issue":
    case "avi:jira:commented:issue":
    case "avi:jira:deleted:comment":
    case "avi:jira:deleted:issue": {
      const parsed = issuePayload.safeParse(payload)
      if (!parsed.success) return full
      const { issue, changelog, jiraEventTypeName } = parsed.data
      const projectKeys = [jiraProjectOfKey(issue.key)]
      if (eventType === "avi:jira:deleted:issue")
        return {
          projectKeys,
          issues: [],
          removedKeys: [issue.key],
          full: false,
        }
      const items = changelog?.items ?? []
      const changed = (field: string) =>
        items.find((item) => item.field.toLowerCase() === field)
      if (jiraEventTypeName !== "issue_moved" && !changed("project"))
        return { projectKeys, issues: [issue], removedKeys: [], full: false }
      // A move gives the issue a new key. The old key names the old file.
      const old = [changed("key")?.fromString, changed("key")?.from].flatMap(
        (value) => {
          const key = issueKey.safeParse(value)
          return key.success ? [key.data] : []
        },
      )[0]
      return old
        ? {
            projectKeys: [...new Set([...projectKeys, jiraProjectOfKey(old)])],
            issues: [issue],
            removedKeys: [old],
            full: false,
          }
        : full
    }
    case "avi:jira:created:attachment":
    case "avi:jira:deleted:attachment": {
      const parsed = attachmentPayload.safeParse(payload)
      return parsed.success ? byId(parsed.data.attachment.issueId) : full
    }
    case "avi:jira:created:issuelink":
    case "avi:jira:deleted:issuelink": {
      const parsed = linkPayload.safeParse(payload)
      return parsed.success
        ? byId(parsed.data.sourceIssueId, parsed.data.destinationIssueId)
        : full
    }
    default:
      return null
  }
}

/** The change of a queued event, or undefined for a full sync. */
export function parseJiraSourceEvent(
  event: unknown,
): JiraSourceEvent | undefined {
  const parsed = jiraSourceEventSchema.safeParse(event)
  return parsed.success && !parsed.data.full ? parsed.data : undefined
}

/** Whether an event can touch a file of a source. */
export function jiraEventMatches(
  event: unknown,
  scope: JiraSourceScope,
): boolean {
  const projectKeys = parseJiraSourceEvent(event)?.projectKeys ?? "any"
  return (
    projectKeys === "any" ||
    scope.projects.some((key) => projectKeys.includes(key))
  )
}

/**
 * Join the events of one window. Each issue is read one time, as it is now.
 * `undefined` gives a full sync.
 */
export function mergeJiraSourceEvents(
  events: readonly unknown[],
): JiraSourceEvent | undefined {
  const parsed: JiraSourceEvent[] = []
  for (const event of events) {
    const change = parseJiraSourceEvent(event)
    if (!change) return undefined
    parsed.push(change)
  }
  const issues = new Map<string, JiraSourceEvent["issues"][number]>()
  for (const issue of parsed.flatMap((event) => event.issues))
    issues.set(issue.id, { ...issues.get(issue.id), ...issue })
  if (issues.size > JIRA_EVENT_MAX_ISSUES) return undefined
  const projectKeys: JiraSourceEvent["projectKeys"] = parsed.some(
    (event) => event.projectKeys === "any",
  )
    ? "any"
    : [
        ...new Set(
          parsed.flatMap((event) =>
            event.projectKeys === "any" ? [] : event.projectKeys,
          ),
        ),
      ]
  return {
    projectKeys,
    issues: [...issues.values()],
    // An issue can have two keys in one window, so each old key counts.
    removedKeys: [
      ...new Set([
        ...parsed.flatMap((event) => event.removedKeys),
        ...parsed.flatMap((event) =>
          event.issues.flatMap((issue) =>
            issue.key && issues.get(issue.id)?.key !== issue.key
              ? [issue.key]
              : [],
          ),
        ),
      ]),
    ],
    full: false,
  }
}
