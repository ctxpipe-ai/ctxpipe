import type { JiraIssue } from "../services/jira/client.js"

/**
 * An issue as `POST /rest/api/3/search/jql` gives it, with the fields that the
 * sync asks for and some that it drops.
 * https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/
 */
export function jiraIssue(
  fields: Record<string, unknown> = {},
  { id = "10001", key = "ENG-12" } = {},
): JiraIssue {
  const person = (displayName: string) => ({
    accountId: "5b10a2844c20165700ede21g",
    displayName,
    emailAddress: "someone@example.com",
  })
  return {
    id,
    key,
    fields: {
      project: { id: "10000", key: key.slice(0, key.lastIndexOf("-")) },
      summary: "Checkout: the total is wrong",
      description: {
        type: "doc",
        version: 1,
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "The total ignores the discount." },
            ],
          },
        ],
      },
      issuetype: { name: "Bug" },
      status: { name: "In Progress" },
      resolution: null,
      priority: { name: "High" },
      labels: ["billing"],
      components: [{ name: "Checkout" }],
      fixVersions: [{ name: "2.1" }],
      parent: { key: "ENG-1", fields: { summary: "Restricted epic" } },
      issuelinks: [
        {
          type: { inward: "is blocked by", outward: "blocks" },
          outwardIssue: { key: "ENG-14", fields: { summary: "Private" } },
        },
      ],
      customfield_10020: [{ id: 1, name: "Sprint 7", state: "active" }],
      reporter: person("Robin Lee"),
      assignee: person("Alex Kim"),
      created: "2026-12-01T10:00:00.000+1100",
      updated: "2026-12-02T10:00:00.000+1100",
      resolutiondate: null,
      duedate: "2026-12-24",
      security: null,
      attachment: [],
      comment: {
        total: 2,
        comments: [
          {
            id: "2",
            author: person("Alex Kim"),
            created: "2026-12-02T10:00:00.000+1100",
            body: {
              type: "doc",
              version: 1,
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "Second comment" }],
                },
              ],
            },
          },
          {
            id: "1",
            author: person("Robin Lee"),
            created: "2026-12-01T12:00:00.000+1100",
            body: {
              type: "doc",
              version: 1,
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "First comment" }],
                },
              ],
            },
          },
        ],
      },
      ...fields,
    },
  } as JiraIssue
}
