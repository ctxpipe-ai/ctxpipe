import { describe, expect, it } from "vitest"

import type { SearchHit } from "../../knowledge-reader/knowledge-reader.js"
import { searchKnowledgePage } from "./search-knowledge.js"

const workspace = {
  id: "ws_page",
  slug: "handbook",
  served: { branch: "main", sha: "b".repeat(40) },
}

const hit = (path: string, linked?: SearchHit["linked"]): SearchHit => ({
  workspaceId: workspace.id,
  unitId: path,
  path,
  kind: "Runbook",
  title: `Runbook ${path}`,
  source: "authored",
  createdAt: null,
  updatedAt: new Date("2026-11-01T00:00:00Z"),
  expiresAt: null,
  projectionSha: workspace.served.sha,
  startLine: 1,
  endLine: 3,
  text: "Runbook > Incidents\n\nRestart the gateway pods.",
  claims: [],
  score: 0.8,
  ...(linked ? { linked } : {}),
})

const pageOf = (hits: SearchHit[], query = "restart the gateway") =>
  searchKnowledgePage({
    query,
    hits,
    org: "acme",
    workspaces: [workspace],
    skipped: [],
    offset: 0,
    limit: 5,
  })

describe("searchKnowledgePage", () => {
  it("cuts the query in the expand line of a linked hit", () => {
    const { page } = pageOf(
      [
        hit("runbooks/a.md", [
          {
            path: "issues/1.md",
            title: "Gateway 503s",
            predicate: "MENTIONS",
            direction: "in",
          },
        ]),
      ],
      "restart ".repeat(500),
    )
    const expand = page.hits[0]?.linked?.expand ?? ""
    expect(expand).toMatch(/^get_related\(/)
    expect(expand.length).toBeLessThan(400)
  })

  it("keeps a hit without its linked documents when they do not fit the page", () => {
    // Linked documents far over the budget of the page.
    const huge = Array.from({ length: 3 }, (_, index) => ({
      path: `issues/${index}.md`,
      title: null,
      predicate: "P".repeat(20_000),
      direction: "out" as const,
    }))
    const { page, nextOffset } = pageOf([
      hit("runbooks/a.md", huge),
      hit("runbooks/b.md"),
    ])
    // A cut hit is a page alone (fitPage); the next page starts after it.
    expect(page.hits.map((one) => one.ref)).toEqual(["runbooks/a.md"])
    expect(page.hits[0]?.linked).toBeUndefined()
    expect(page.truncated).toBe(true)
    expect(nextOffset).toBe(1)
  })
})
