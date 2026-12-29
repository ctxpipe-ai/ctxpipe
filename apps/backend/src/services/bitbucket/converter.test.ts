import { expect, it } from "vitest"

import {
  type BitbucketPullRequest,
  bitbucketPullRequestFile,
} from "./converter.js"

const merged: BitbucketPullRequest = {
  id: 12,
  title: "WEB-7: fix the total",
  description:
    "Follows pull request #11. Ask @{557058:0c1f-made-up}.\n\nCo-authored-by: Sam Rivera <sam@example.com>",
  state: "MERGED",
  author: "Robin Lee",
  reviewers: [
    { name: "Alex Kim", decision: "approved" },
    { name: null, decision: null },
  ],
  approvedBy: ["Alex Kim"],
  closedBy: "Alex Kim",
  reason: "",
  sourceBranch: "bugfix/WEB-7-total",
  targetBranch: "main",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-03T00:00:00Z",
  closedAt: "2026-12-03T00:00:00Z",
}

it("writes a merged pull request with its discussion, and no account id or email address", () => {
  const file = bitbucketPullRequestFile("Acme/web", merged, {
    comments: [
      {
        author: "Alex Kim",
        createdAt: "2026-12-02T00:00:00Z",
        body: "Round it, @{557058:0c1f-made-up}.",
        file: "src/cart.ts",
        line: 9,
      },
    ],
    moreComments: true,
    files: { paths: ["src/cart.ts"], complete: true },
  })
  expect(file.path).toBe("bitbucket/pull-requests/acme/web/12.md")
  expect(file.content).toBe(`---
source: bitbucket
type: pull_request
id: 12
repository: acme/web
url: https://bitbucket.org/acme/web/pull-requests/12
title: "WEB-7: fix the total"
author: Robin Lee
state: merged
merged: true
createdAt: 2026-12-01T00:00:00Z
updatedAt: 2026-12-03T00:00:00Z
mergedAt: 2026-12-03T00:00:00Z
mergedBy: Alex Kim
sourceBranch: bugfix/WEB-7-total
targetBranch: main
reviewers:
  - name: Alex Kim
    decision: approved
  - name: Unknown
    decision: none
approvedBy:
  - Alex Kim
files:
  - src/cart.ts
---

# WEB-7: fix the total

From \`bugfix/WEB-7-total\` to \`main\`.

Follows pull request #11. Ask [mention].

Co-authored-by: Sam Rivera <[email address]>

## Comments

_Older comments are not mirrored. See them on Bitbucket: https://bitbucket.org/acme/web/pull-requests/12_

### 2026-12-02T00:00:00Z · Alex Kim · \`src/cart.ts:9\`

Round it, [mention].
`)
})

it("writes the reason of a decline, and no changed files", () => {
  const { content } = bitbucketPullRequestFile(
    "acme/web",
    { ...merged, state: "DECLINED", reason: "Replaced by a new design" },
    { comments: [], moreComments: false, files: { paths: [], complete: true } },
  )
  expect(content).toContain("state: declined\nmerged: false")
  expect(content).toContain(
    "## Reason for the decline\n\nReplaced by a new design",
  )
  expect(content).not.toMatch(/^files:|^mergedAt:/m)
})

const described = (description: string) =>
  bitbucketPullRequestFile(
    "acme/web",
    { ...merged, description },
    { comments: [], moreComments: false, files: { paths: [], complete: true } },
  ).content

it.each([
  "_sam@example.com_",
  "__sam_r@example.com__",
  "*sam@example.com*",
  "`sam@example.com`",
  "<sam@example.com>",
  "[Sam](mailto:sam@example.com)",
  "jos\u00e9@example.com",
  "legit@example.com:notes",
  "sam_git@example.com:notes",
])("writes no email address from %s", (text) => {
  const content = described(`Ask ${text} first`)
  expect(content).toContain("[email address]")
  expect(content).not.toMatch(/@|example\.com/)
})

it("keeps an SSH clone URL", () => {
  for (const url of [
    "git@gitlab.com:acme/web.git",
    "_git@bitbucket.org:acme/web.git_",
  ])
    expect(described(`Clone ${url} first`)).toContain(`Clone ${url} first`)
})

it.each(["\u0436", "a_", "git@", "a@a."])(
  "reads 100,000 times %j fast, with no crash",
  (part) => {
    const start = performance.now()
    described(part.repeat(100_000))
    expect(performance.now() - start).toBeLessThan(2000)
  },
)

it("says when the list of changed files is cut or missing", () => {
  const content = (files: { paths: string[]; complete: boolean } | null) =>
    bitbucketPullRequestFile("acme/web", merged, {
      comments: [],
      moreComments: false,
      files,
    }).content
  expect(content({ paths: ["a.ts"], complete: false })).toContain(
    "_The list of changed files is not complete.",
  )
  for (const files of [null, { paths: [], complete: false }])
    expect(content(files)).toContain(
      "_The list of changed files is not available.",
    )
  expect(content({ paths: [], complete: true })).not.toContain(
    "list of changed",
  )
})
