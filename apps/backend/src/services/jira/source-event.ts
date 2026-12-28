import { z } from "zod"

import type { JiraSourceScope } from "../../domain/workspace-sources/providers/jira.js"

/**
 * The changes of one or more Jira events, for the sources sync. A change with no
 * issue and no key does not tell which files it touches: read all projects.
 */
const jiraSourceEventSchema = z.object({
  /** The projects that the change touches, or "any" when it does not tell. */
  projectKeys: z.union([z.literal("any"), z.array(z.string())]),
  /** The issues to read again. */
  issueIds: z.array(z.string()),
  /**
   * Each key that the changed issues have or had. The file of a key goes away
   * when the read does not give an issue with this key.
   */
  keys: z.array(z.string()),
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
  const full: JiraSourceEvent = { projectKeys: "any", issueIds: [], keys: [] }
  const byId = (...issueIds: string[]): JiraSourceEvent => ({
    ...full,
    issueIds,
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
      const change = (...keys: string[]): JiraSourceEvent => ({
        projectKeys: [...new Set(keys.map(jiraProjectOfKey))],
        issueIds: eventType === "avi:jira:deleted:issue" ? [] : [issue.id],
        keys,
      })
      if (eventType === "avi:jira:deleted:issue") return change(issue.key)
      const items = changelog?.items ?? []
      const changed = (field: string) =>
        items.find((item) => item.field.toLowerCase() === field)
      if (jiraEventTypeName !== "issue_moved" && !changed("project"))
        return change(issue.key)
      // A move gives the issue a new key. The old key names the old file.
      const old = [changed("key")?.fromString, changed("key")?.from].flatMap(
        (value) => {
          const key = issueKey.safeParse(value)
          return key.success ? [key.data] : []
        },
      )[0]
      return old ? change(issue.key, old) : full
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
  if (!parsed.success) return undefined
  const { issueIds, keys } = parsed.data
  return issueIds.length || keys.length ? parsed.data : undefined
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

/** Join the events of one window. `undefined` gives a full sync. */
export function mergeJiraSourceEvents(
  events: readonly unknown[],
): JiraSourceEvent | undefined {
  const parsed: JiraSourceEvent[] = []
  for (const event of events) {
    const change = parseJiraSourceEvent(event)
    if (!change) return undefined
    parsed.push(change)
  }
  const union = (lists: string[][]) => [...new Set(lists.flat())]
  const projects = parsed.map((event) => event.projectKeys)
  return {
    projectKeys: projects.includes("any")
      ? "any"
      : union(projects.filter((keys) => keys !== "any")),
    issueIds: union(parsed.map((event) => event.issueIds)),
    keys: union(parsed.map((event) => event.keys)),
  }
}
