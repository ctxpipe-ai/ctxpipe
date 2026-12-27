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
  issueIds: ["10001"],
  keys: ["ENG-12"],
  ...event,
})
const full = { projectKeys: "any", issueIds: [], keys: [] }

describe("Jira source event", () => {
  it.each([
    "avi:jira:created:issue",
    "avi:jira:updated:issue",
    "avi:jira:commented:issue",
    "avi:jira:deleted:comment",
  ])("%s reads the issue again", (eventType) => {
    expect(read(eventType, { issue })).toEqual(change({}))
  })

  it("removes a deleted issue", () => {
    expect(read("avi:jira:deleted:issue", { issue })).toEqual(
      change({ issueIds: [] }),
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
      change({ projectKeys: ["ENG", "OPS"], keys: ["ENG-12", "OPS-3"] }),
    )
    // Without the old key, a full sync finds the old file.
    expect(
      read("avi:jira:updated:issue", {
        issue,
        jiraEventTypeName: "issue_moved",
      }),
    ).toEqual(full)
  })

  it("reads the issues of an attachment and of an issue link by id", () => {
    expect(
      read("avi:jira:created:attachment", {
        attachment: { id: "9", issueId: "10001" },
      }),
    ).toEqual(change({ projectKeys: "any", keys: [] }))
    expect(
      read("avi:jira:deleted:issuelink", {
        sourceIssueId: 10001,
        destinationIssueId: 10002,
      }),
    ).toEqual(
      change({
        projectKeys: "any",
        issueIds: ["10001", "10002"],
        keys: [],
      }),
    )
  })

  it("makes a full sync of a payload that it cannot read, and ignores an unknown event", () => {
    expect(read("avi:jira:updated:issue", { issue: {} })).toEqual(full)
    expect(read("avi:jira:viewed:issue", { issue })).toBeNull()
  })

  it("matches the sources of the project", () => {
    const event = change({})
    expect(jiraEventMatches(event, { projects: ["ENG"] })).toBe(true)
    expect(jiraEventMatches(event, { projects: ["OPS"] })).toBe(false)
    expect(
      jiraEventMatches({ ...event, projectKeys: "any" }, { projects: ["OPS"] }),
    ).toBe(true)
  })

  it("joins events: each issue one time, and a full event gives a full sync", () => {
    const event = change({})
    expect(mergeJiraSourceEvents([event, event])).toEqual(event)
    // The issue moved between the two events, so both keys count.
    expect(
      mergeJiraSourceEvents([
        change({ projectKeys: ["OPS"], keys: ["OPS-3"] }),
        event,
      ]),
    ).toEqual(
      change({ projectKeys: ["OPS", "ENG"], keys: ["OPS-3", "ENG-12"] }),
    )
    expect(mergeJiraSourceEvents([event, full])).toBeUndefined()
    expect(mergeJiraSourceEvents([event, "unknown"])).toBeUndefined()
  })
})
