import { HttpResponse, http } from "msw"
import { describe, expect, it } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { listGitlabIssues } from "./mirror-client.js"

const at = "2026-12-01T00:00:00Z"
const server = useMswServer()

const note = (body: string, internal: boolean) => ({
  body,
  internal,
  system: false,
  createdAt: at,
  author: { name: "Robin Lee" },
})
const issue = (iid: number, change: object = {}) => ({
  iid: String(iid),
  title: `Issue ${iid}`,
  description: null,
  webUrl: `https://gitlab.com/acme/web/-/issues/${iid}`,
  createdAt: at,
  updatedAt: at,
  author: null,
  state: "opened",
  confidential: false,
  closedAt: null,
  labels: { nodes: [] },
  notes: { nodes: [], pageInfo: { hasPreviousPage: false } },
  ...change,
})

/** GitLab gives these pages in turn. Returns the cursor of each request. */
function pages(
  ...answers: Array<{ nodes: object[]; next: string | null; more?: boolean }>
) {
  const cursors: unknown[] = []
  server.use(
    http.post("https://gitlab.com/api/graphql", async ({ request }) => {
      const { variables } = (await request.json()) as {
        variables: { after: unknown }
      }
      const answer = answers[Math.min(cursors.length, answers.length - 1)]
      cursors.push(variables.after)
      return HttpResponse.json({
        data: {
          project: {
            issuesEnabled: true,
            issues: {
              nodes: answer?.nodes,
              pageInfo: {
                hasNextPage: answer?.more ?? answer?.next !== null,
                endCursor: answer?.next,
              },
            },
          },
        },
      })
    }),
  )
  return cursors
}

const read = () =>
  listGitlabIssues({ accessToken: "token", project: "acme/web" })
const range = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => issue(from + index))

describe("the pages of the GitLab mirror", () => {
  it("reads a second page with one more request, and stops at 200 items", async () => {
    const two = pages(
      { nodes: range(1, 50), next: "a" },
      { nodes: range(51, 10), next: null },
    )
    expect(await read()).toHaveLength(60)
    expect(two).toEqual([null, "a"])

    const many = pages(
      ...["a", "b", "c", "d", "e"].map((next, index) => ({
        nodes: range(index * 50 + 1, 50),
        next,
      })),
    )
    expect(await read()).toHaveLength(200)
    expect(many).toEqual([null, "a", "b", "c"])
  })

  it("fails on a repeated or a missing cursor, and gives no partial list", async () => {
    pages({ nodes: [], next: "a" })
    await expect(read()).rejects.toThrow("the same page cursor")
    pages({ nodes: range(1, 50), next: null, more: true })
    await expect(read()).rejects.toThrow("no page cursor")
  })

  it("drops an internal note and a confidential issue that GitLab gives", async () => {
    pages({
      nodes: [
        issue(1, {
          notes: {
            nodes: [note("Public", false), note("Secret", true)],
            pageInfo: { hasPreviousPage: false },
          },
        }),
        issue(2, { confidential: true }),
      ],
      next: null,
    })
    expect(await read()).toMatchObject([
      { iid: "1", comments: [{ body: "Public" }] },
    ])
  })
})
