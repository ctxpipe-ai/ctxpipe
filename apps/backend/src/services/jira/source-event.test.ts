import { describe, expect, it } from "vitest"

import {
  jiraEventMatches,
  jiraSourceEventFromPayload,
  type JiraSourceEvent,
  mergeJiraSourceEvents,
} from "./source-event.js"

// The payloads follow
// https://developer.atlassian.com/platform/forge/events-reference/jira/
const issue = { id: "10001", key: "ENG-12", fields: {} }
const read = (eventType: string, payload: object) =>
  jiraSourceEventFromPayload(eventType, { eventType, ...payload })
const change = (event: Partial<JiraSourceEvent>): JiraSourceEvent => ({
  projectKeys: ["ENG"],
  issues: [],
  removedKeys: [],
  full: false,
  ...event,
})
const one = [{ id: "10001", key: "ENG-12" }]

describe("Jira source event", () => {
  it.each([
    "avi:jira:created:issue",
    "avi:jira:updated:issue",
    "avi:jira:commented:issue",
    "avi:jira:deleted:comment",
  ])("%s reads the issue again", (eventType) => {
    expect(read(eventType, { issue })).toEqual(change({ issues: one }))
  })

  it("removes a deleted issue", () => {
    expect(read("avi:jira:deleted:issue", { issue })).toEqual(
      change({ removedKeys: ["ENG-12"] }),
    )
  })

  it("removes the old key of an issue that moved to another project", () => {
    const items = [
      { field: "project", from: "10000", fromString: "Operations" },
      { field: "Key", from: null, fromString: "OPS-3" },
    ]
    expect(
      read("avi:jira:updated:issue", {
        issue,
        jiraEventTypeName: "issue_moved",
        changelog: { items },
      }),
    ).toEqual(
      change({
        projectKeys: ["ENG", "OPS"],
        issues: one,
        removedKeys: ["OPS-3"],
      }),
    )
    // Without the old key, a full sync finds the old file.
    expect(
      read("avi:jira:updated:issue", {
        issue,
        jiraEventTypeName: "issue_moved",
      })?.full,
    ).toBe(true)
  })

  it("reads the issues of an attachment and of an issue link by id", () => {
    expect(
      read("avi:jira:created:attachment", {
        attachment: { id: "9", issueId: "10001" },
      }),
    ).toEqual(change({ projectKeys: "any", issues: [{ id: "10001" }] }))
    expect(
      read("avi:jira:deleted:issuelink", {
        sourceIssueId: 10001,
        destinationIssueId: 10002,
      }),
    ).toEqual(
      change({
        projectKeys: "any",
        issues: [{ id: "10001" }, { id: "10002" }],
      }),
    )
  })

  it("makes a full sync of a payload that it cannot read, and ignores an unknown event", () => {
    expect(read("avi:jira:updated:issue", { issue: {} })?.full).toBe(true)
    expect(read("avi:jira:viewed:issue", { issue })).toBeNull()
  })

  it("matches the sources of the project", () => {
    const event = change({ issues: one })
    expect(jiraEventMatches(event, { projects: ["ENG"] })).toBe(true)
    expect(jiraEventMatches(event, { projects: ["OPS"] })).toBe(false)
    expect(
      jiraEventMatches({ ...event, projectKeys: "any" }, { projects: ["OPS"] }),
    ).toBe(true)
  })

  it("joins events: each issue one time, and a full event gives a full sync", () => {
    const event = change({ issues: one })
    expect(mergeJiraSourceEvents([event, event])).toEqual(event)
    // The issue moved between the two events, so its first key is old.
    expect(
      mergeJiraSourceEvents([
        change({
          projectKeys: ["OPS"],
          issues: [{ id: "10001", key: "OPS-3" }],
        }),
        event,
      ]),
    ).toEqual(
      change({
        projectKeys: ["OPS", "ENG"],
        issues: one,
        removedKeys: ["OPS-3"],
      }),
    )
    expect(
      mergeJiraSourceEvents([event, change({ full: true })]),
    ).toBeUndefined()
    expect(mergeJiraSourceEvents([event, "unknown"])).toBeUndefined()
  })
})
