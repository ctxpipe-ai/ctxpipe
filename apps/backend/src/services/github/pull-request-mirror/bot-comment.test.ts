import { describe, expect, it } from "vitest"

import { renderGithubPullRequest } from "./converter.js"
import comments from "./fixtures/bot-comments.json" with { type: "json" }
import type { GithubPullRequestSnapshot } from "./types.js"

/*
 * The bot comments of the pull request mirror (CTX-2134). The fixtures are
 * real public comments of the OpenMRS and pytest-dev organizations; `source`
 * is the link of each one. In `changesetRelease`, the owner of the fork in a
 * link is replaced.
 */

const URL = "https://github.com/acme/api/pull/42"

const pull: GithubPullRequestSnapshot = {
  id: 987654,
  number: 42,
  repository: "acme/api",
  url: URL,
  title: "Split the bundle",
  body: "",
  state: "closed",
  merged: true,
  draft: false,
  author: { login: "alice", type: "human" },
  base: { ref: "main", sha: "aaa1111" },
  head: { ref: "split", sha: "bbb2222" },
  reviewDecision: null,
  labels: [],
  requestedReviewers: [],
  createdAt: "2026-03-01T10:00:00Z",
  updatedAt: "2026-03-02T11:00:00Z",
  mergedAt: "2026-03-02T11:00:00Z",
  files: [],
  reviews: [],
  comments: [],
  requiredChecks: [],
}

/** The text of one conversation comment in the mirror file. */
function mirrored(body: string, type: "bot" | "human" = "bot"): string {
  const { content } = renderGithubPullRequest({
    ...pull,
    comments: [
      {
        id: 11,
        url: `${URL}#issuecomment-11`,
        kind: "conversation",
        author: { login: "reporter", type },
        body,
        createdAt: "2026-03-02T10:20:00Z",
      },
    ],
  })
  return content.slice(content.indexOf("### 2026-03-02T10:20:00Z"))
}

const LINK = `[Original comment](${URL}#issuecomment-11)`

describe("a bot comment with no signal", () => {
  it("becomes one short line with the counts and a link to the original", () => {
    const [, text, link] = mirrored(comments.sizeNoChange.body)
      .trim()
      .split("\n\n")
    expect(text).toBe(
      "**Size Change:** 0 B · **Total Size:** 6.79 MB · ℹ️ View Unchanged · (317 rows with no large change left out)",
    )
    expect(link).toBe(LINK)
  })

  it("keeps the numbers of a passed quality gate in one line", () => {
    const [, text] = mirrored(comments.qualityGatePassed.body)
      .trim()
      .split("\n\n")
    expect(text).toContain("Quality Gate passed")
    expect(text).toContain("0 Security Hotspots")
    expect(text).not.toContain("\n")
    expect(text).not.toContain("https://")
  })
})

describe("the signal of a bot comment", () => {
  it("keeps the large changes of a bundle-size table, and counts the rest", () => {
    const text = mirrored(comments.sizeLargeChange.body)
    expect(text).toContain("**Size Change:** -3.2 MB (-33.97%)")
    expect(text).toContain(
      "| `packages/framework/esm-framework/dist/openmrs-esm-framework.js` | 461 kB | -498 kB (-51.92%) | 🏆 |",
    )
    expect(text).not.toContain("esm-devtools-app/dist/373.js")
    expect(text).toMatch(/\(\d+ rows with no large change left out\)/)
    expect(text).toContain(LINK)
    expect(text.length).toBeLessThan(comments.sizeLargeChange.body.length / 10)
  })

  it("keeps a failed check and its cause", () => {
    const text = mirrored(comments.qualityGateFailed.body)
    expect(text).toContain("Quality Gate failed")
    expect(text).toContain("1 Security Hotspot")
  })

  it("keeps the failure of a backport, without the instructions", () => {
    const text = mirrored(comments.backportFailed.body)
    expect(text).toContain("cherry-picking failed — conflicts found")
    expect(text).toContain("❌ Failed to cleanly apply b08b6d122fa8")
    expect(text).not.toContain("git remote add upstream")
  })

  it("keeps the packages of a release note", () => {
    const text = mirrored(comments.changesetRelease.body)
    expect(text).toContain("Changeset detected")
    expect(text).toMatch(/\| @?openmrs\S* +\| (Patch|Minor|Major) +\|/)
    expect(text).not.toContain("Click here")
  })

  it("keeps the finding of a review bot with its severity", () => {
    const text = mirrored(comments.reviewFinding.body)
    expect(text).toContain("P1 **Network-Only Setup Enabled Offline**")
    expect(text).toContain("both registrations should be unavailable offline.")
    expect(text).not.toContain("<img")
  })

  it("keeps the code of a review finding as it is", () => {
    const code = "```html\n<details><summary>x</summary></details>\n```"
    expect(
      mirrored(`Close the block:\n\n${code}\n\n<!-- state: abc -->`),
    ).toContain(code)
  })

  it("keeps each failed row, also when its table has only words and numbers", () => {
    const rows = Array.from(
      { length: 200 },
      (_, i) => `| ✅ | suite-${i} | 1.${i} s |`,
    )
    const text = mirrored(
      [
        "| Status | Suite | Time |",
        "| --- | --- | --- |",
        ...rows,
        "| ❌ | checkout-e2e | 94 s |",
      ].join("\n"),
    )
    expect(text).toContain("| ❌ | checkout-e2e | 94 s |")
    expect(text).toContain("(200 rows with no large change left out)")
  })

  it.each([
    ["a count in a row", "| Passed | 118 |", "| Failed | 3 |"],
    ["a severity in a row", "| Critical | 0 |", "| High | 2 |"],
    ["a mark before the name", "| ✅ unit | 3 s |", "| ❌ e2e | 94 s |"],
  ])("keeps the failure when %s names it", (_, quiet, failed) => {
    const text = mirrored(
      [
        "| Name | Value |",
        "| --- | --- |",
        failed,
        ...Array(40).fill(quiet),
      ].join("\n"),
    )
    expect(text).toContain(failed)
    expect(text).toContain("(40 rows with no large change left out)")
  })

  it("keeps a row with a count in a failure column, and not a row with zero", () => {
    const text = mirrored(
      [
        "| Suite | Passed | Failed |",
        "| --- | --- | --- |",
        "| api | 118 | 2 |",
        ...Array(40).fill("| ui | 50 | 0 |"),
      ].join("\n"),
    )
    expect(text).toContain("| api | 118 | 2 |")
    expect(text).toContain("(40 rows with no large change left out)")
  })

  it("keeps the versions of a release table", () => {
    const text = mirrored(
      [
        "| Package | Version |",
        "| --- | --- |",
        "| @acme/core | 2.3.0 |",
        "| lodash | 4.17.20 → 4.17.21 |",
        "<!-- x -->".repeat(20),
      ].join("\n"),
    )
    expect(text).toContain("| @acme/core | 2.3.0 |")
    expect(text).toContain("| lodash | 4.17.20 → 4.17.21 |")
  })

  it("keeps a small change that crosses the budget", () => {
    const text = mirrored(
      [
        "| File | Size | Budget | Change |",
        "| --- | --- | --- | --- |",
        "| app.js | 101 kB | 100 kB | +1 kB |",
        ...Array(40).fill("| ok.js | 90 kB | 100 kB | +1 kB |"),
      ].join("\n"),
    )
    expect(text).toContain("| app.js | 101 kB | 100 kB | +1 kB |")
    expect(text).toContain("(40 rows with no large change left out)")
  })

  it("keeps the failed check of a later table when an earlier table has many large changes", () => {
    const text = mirrored(
      [
        "| File | Change |",
        "| --- | --- |",
        ...Array.from(
          { length: 200 },
          (_, i) => `| c${i}.js | +${900 + i} kB |`,
        ),
        "",
        "| Check | Result |",
        "| --- | --- |",
        "| deploy | failed: no quota |",
      ].join("\n"),
    )
    expect(text).toContain("| deploy | failed: no quota |")
    expect(text).toContain("c199.js")
    expect(text.indexOf("c199.js")).toBeLessThan(text.indexOf("| deploy"))
  })

  it("reads a table with no outer pipes", () => {
    const text = mirrored(
      [
        "File | Size | Change",
        "--- | --- | ---",
        ...Array(40).fill("a.js | 12 kB | 0 B"),
        "b.js | 90 kB | +60 kB",
        "",
        "Run `a | b` again.",
      ].join("\n"),
    )
    expect(text).toContain("b.js | 90 kB | +60 kB")
    expect(text).not.toContain("a.js")
    expect(text).toContain("(40 rows with no large change left out)")
    expect(text).toContain("Run `a | b` again.")
  })

  it("reads the titles of an HTML table", () => {
    const row = (...cells: string[]) =>
      `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>\n`
    const text = mirrored(
      `<table><thead><tr><th>Suite</th><th>Passed</th><th>Failed</th></tr></thead>\n<tbody>${row("ui", "50", "0").repeat(20)}${row("api", "118", "2")}</tbody></table>`,
    )
    expect(text).toContain("|api|118|2|")
    expect(text).toContain("(20 rows with no large change left out)")
  })

  it("keeps a finding that uses a word of the bot help", () => {
    const finding = "This effect will retrigger the fetch on each render."
    expect(mirrored(`${finding}\n${"<!-- x -->".repeat(20)}`)).toContain(
      finding,
    )
  })

  it("reads an HTML table as a table", () => {
    const row = (name: string, change: string) =>
      `<tr><td>${name}</td>\n<td>${change}</td></tr>`
    const text = mirrored(
      `<table>${row("a.js", "0 B")}${row("b.js", "+120 kB (+40%)")}${row("c.js", "+1 B").repeat(20)}</table>`,
    )
    expect(text).toContain("|b.js| +120 kB (+40%)|")
    expect(text).toContain("(21 rows with no large change left out)")
  })

  it("keeps the largest changes when the changed rows do not fit, and counts the others", () => {
    const rows = Array.from(
      { length: 500 },
      (_, i) => `| chunk-${i}.js | 1 MB | +${20 + i} kB (+9%) |`,
    )
    const text = mirrored(
      ["| File | Size | Change |", "| --- | --- | --- |", ...rows].join("\n"),
    )
    expect(text).toContain("chunk-499.js")
    expect(text).not.toContain("chunk-0.js")
    expect(text).toMatch(/\(\d+ more rows left out\)/)
    expect(Buffer.byteLength(text)).toBeLessThan(2_500)
  })

  it("keeps a help line that also names a failure", () => {
    expect(
      mirrored(
        `Vulnerability GHSA-1234 is critical. Learn more.\n\n${"<!-- x -->".repeat(20)}`,
      ),
    ).toContain("GHSA-1234")
  })
})

describe("a comment that stays as it is", () => {
  it("does not change a human comment", () => {
    const body = comments.sizeNoChange.body.trim()
    const text = mirrored(body, "human")
    expect(text).toContain(body)
    expect(text).not.toContain("Original comment")
  })

  it("does not change a short bot comment that has nothing to leave out", () => {
    expect(mirrored("Superseded by #43.")).toBe(
      "### 2026-03-02T10:20:00Z · reporter (bot)\n\nSuperseded by #43.\n",
    )
  })
})

it("links a bot review to the review", () => {
  const { content } = renderGithubPullRequest({
    ...pull,
    reviews: [
      {
        id: 21,
        url: `${URL}#pullrequestreview-21`,
        author: { login: "reviewer", type: "bot" },
        state: "COMMENTED",
        body: comments.reviewNitpick.body,
        submittedAt: "2026-03-02T10:10:00Z",
      },
    ],
  })
  expect(content).toContain("Nitpick comments")
  expect(content).toContain(`[Original comment](${URL}#pullrequestreview-21)`)
})

it("reads hostile markup in linear time", () => {
  for (const part of [
    "<details>",
    "<tr>",
    "<img ",
    "<a ",
    "[",
    "[a](",
    "[[a](b)",
    "![",
    "<!--",
    "`",
    "| ",
    " ",
  ]) {
    const start = performance.now()
    mirrored(`${part.repeat(65_536 / part.length)}x`)
    expect(performance.now() - start, part).toBeLessThan(1_000)
  }
})
