import { describe, expect, it } from "vitest"

import {
  type GitlabIssue,
  type GitlabMergeRequest,
  gitlabEpicFile,
  gitlabIssueFile,
  gitlabMergeRequestFile,
} from "./converter.js"

const item = {
  iid: "12",
  title: "Fix the checkout\ntotal",
  description:
    "Closes #7.\n\n```ts\nconst total = 1\n```\n\nCo-authored-by: Sam Rivera <sam@example.com>\n\nClone `git@gitlab.com:acme/web.git`.",
  url: "https://gitlab.com/acme/platform/web/-/merge_requests/12",
  author: "Robin Lee",
  labels: ["bug"],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-03T00:00:00Z",
  comments: [
    {
      author: "Alex Kim",
      createdAt: "2026-12-02T00:00:00Z",
      body: "See !11, or mail alex.kim@example.com.",
    },
  ],
  moreComments: false,
}

const mergeRequest: GitlabMergeRequest = {
  ...item,
  mergedAt: "2026-12-03T00:00:00Z",
  mergedBy: "Alex Kim",
  sourceBranch: "fix-total",
  targetBranch: "main",
  approvedBy: ["Alex Kim"],
  files: ["src/cart.ts"],
}
const issue: GitlabIssue = { ...item, state: "opened", closedAt: null }

describe("the GitLab converter", () => {
  it("writes a merge request with its approvals, files and comments", () => {
    const file = gitlabMergeRequestFile("Acme/platform/web", mergeRequest)
    expect(file.path).toBe("gitlab/merge-requests/acme/platform/web/12.md")
    expect(file.content).toBe(`---
source: gitlab
type: merge_request
iid: 12
repository: acme/platform/web
url: https://gitlab.com/acme/platform/web/-/merge_requests/12
title: Fix the checkout total
author: Robin Lee
labels:
  - bug
createdAt: 2026-12-01T00:00:00Z
updatedAt: 2026-12-03T00:00:00Z
state: merged
merged: true
mergedAt: 2026-12-03T00:00:00Z
mergedBy: Alex Kim
sourceBranch: fix-total
targetBranch: main
approvedBy:
  - Alex Kim
files:
  - src/cart.ts
---

# Fix the checkout total

Closes #7.

\`\`\`ts
const total = 1
\`\`\`

Co-authored-by: Sam Rivera <[email address]>

Clone \`[email address]:acme/web.git\`.

## Comments

### 2026-12-02T00:00:00Z · Alex Kim

See !11, or mail [email address].
`)
  })

  it("gives a merge request, an issue and an epic with the same number their own files", () => {
    expect([
      gitlabMergeRequestFile("acme/web", mergeRequest).path,
      gitlabIssueFile("acme/web", issue).path,
      gitlabEpicFile("acme/web", issue).path,
      // An epic of a group is not under the folder of its parent group.
      gitlabEpicFile("acme", issue).path,
    ]).toEqual([
      "gitlab/merge-requests/acme/web/12.md",
      "gitlab/issues/acme/web/12.md",
      "gitlab/epics/acme/web/-/12.md",
      "gitlab/epics/acme/-/12.md",
    ])
  })

  it("writes no email address from a label, a branch, a path or a text that looks like a clone URL", () => {
    const { content } = gitlabMergeRequestFile("acme/web", {
      ...mergeRequest,
      description:
        "Ask git@example.com: it knows. Clone git@gitlab.com:acme/web.git.",
      labels: ["owner sam@example.com"],
      sourceBranch: "fix/sam@example.com",
      targetBranch: "release/sam@example.com",
      files: ["people/sam@example.com/cart.ts"],
    })
    expect(content).not.toContain("@example.com")
    // A clone URL loses its first part too: no exception can tell it from an
    // address.
    expect(content).toContain("Clone [email address]:acme/web.git.")
    expect(content).toContain("fix/[email address]")
  })

  it("says that older comments are missing, and names a deleted account", () => {
    const { content } = gitlabIssueFile("acme/web", {
      ...issue,
      author: null,
      description: null,
      moreComments: true,
    })
    expect(content).toContain("author: Unknown")
    expect(content).toContain("_No description._")
    expect(content).toContain("_Older comments are not mirrored.")
  })
})
