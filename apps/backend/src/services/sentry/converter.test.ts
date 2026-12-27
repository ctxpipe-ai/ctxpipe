import { describe, expect, it } from "vitest"

import {
  type SentryIssueForMirror,
  type SentryProjectForMirror,
  sentryProjectFiles,
} from "./converter.js"

const project: SentryProjectForMirror = {
  id: "1",
  slug: "web-app",
  name: "Web App",
  platform: "javascript-react",
  teams: ["storefront", "checkout"],
}

const issue: SentryIssueForMirror = {
  id: "4501",
  shortId: "WEB-APP-1A",
  title: "TypeError: cart is undefined",
  culprit: "checkout(src/cart)",
  url: "https://acme.sentry.io/issues/4501/",
  level: "error",
  status: "unresolved",
  substatus: "regressed",
  firstSeen: "2026-11-06T21:19:55Z",
  lastSeen: "2026-12-06T21:19:55Z",
  count: 345,
  file: "src/cart.ts",
  function: "checkout",
  assignee: { type: "team", name: "storefront" },
  fix: { release: null, nextRelease: false, commit: null },
  tickets: [],
}

const commit = {
  sha: "abc1234def5678",
  repositoryUrl: "https://github.com/acme/web-app",
  pullRequest: {
    number: "17",
    title: "Guard the [cart]",
    url: "https://github.com/acme/web-app/pull/17",
  },
}

function files(overrides: Partial<SentryIssueForMirror> = {}) {
  return sentryProjectFiles({
    organizationSlug: "acme",
    project,
    issues: [{ ...issue, ...overrides }],
  })
}

/** The text of the issue file. */
function render(overrides: Partial<SentryIssueForMirror> = {}): string {
  const content = files(overrides)[1]?.content
  if (typeof content !== "string") throw new Error("no issue file")
  return content
}

describe("sentryProjectFiles", () => {
  it("writes the project and one file for each issue", () => {
    const [projectFile, issueFile] = files()
    expect(projectFile).toEqual({
      path: "sentry/projects/web-app/project.md",
      content: `---
source: "sentry"
organization: "acme"
project: "web-app"
sentry_id: "1"
url: "https://acme.sentry.io/projects/web-app/"
platform: "javascript-react"
---

# Web App

- Sentry: [Web App](https://acme.sentry.io/projects/web-app/)
- Platform: javascript-react
- Teams: storefront, checkout
`,
    })
    expect(issueFile).toEqual({
      path: "sentry/projects/web-app/issues/WEB-APP-1A.md",
      content: `---
source: "sentry"
organization: "acme"
project: "web-app"
short_id: "WEB-APP-1A"
sentry_id: "4501"
url: "https://acme.sentry.io/issues/4501/"
level: "error"
status: "unresolved"
substatus: "regressed"
file: "src/cart.ts"
function: "checkout"
created_at: "2026-11-06T21:19:55Z"
updated_at: "2026-12-06"
---

# WEB-APP-1A: TypeError: cart is undefined

- Project: [Web App](../project.md)
- Sentry: [WEB-APP-1A](https://acme.sentry.io/issues/4501/)
- Status: unresolved (regressed)
- Level: error
- Assigned to: team storefront
- File: src/cart.ts
- Function: checkout
- Culprit: checkout(src/cart)
- First seen: 2026-11-06T21:19:55Z
- Last seen: 2026-12-06
- Events: 100+
`,
    })
  })

  it("gives the same bytes for more events in the same band on the same day", () => {
    expect(render({ count: 999, lastSeen: "2026-12-06T23:59:59Z" })).toBe(
      render(),
    )
  })

  it.each([
    [1, "Fewer than 10"],
    [9, "Fewer than 10"],
    [10, "10+"],
    [100, "100+"],
    [1_000, "1,000+"],
    [2_500_000, "1,000+"],
  ])("rounds %i events", (count, band) => {
    expect(render({ count })).toContain(`- Events: ${band}\n`)
  })

  it("links the commit and the pull request that resolved the issue", () => {
    const text = render({
      status: "resolved",
      substatus: null,
      fix: { release: null, nextRelease: false, commit },
    })
    expect(text).toContain(
      'commit_url: "https://github.com/acme/web-app/commit/abc1234def5678"',
    )
    expect(text).toContain(
      'pull_request_url: "https://github.com/acme/web-app/pull/17"',
    )
    expect(text).toContain("- Status: resolved\n")
    expect(text).toContain(
      "- Resolved by commit: [abc1234](https://github.com/acme/web-app/commit/abc1234def5678)",
    )
    expect(text).toContain(
      "- Resolved by pull request: [#17 Guard the \\[cart\\]](https://github.com/acme/web-app/pull/17)",
    )
  })

  it("names a commit of another host without a link", () => {
    const text = render({
      fix: {
        release: null,
        nextRelease: false,
        commit: {
          sha: commit.sha,
          repositoryUrl: "https://git.example.com/acme/web-app",
          pullRequest: null,
        },
      },
    })
    expect(text).toContain("- Resolved by commit: abc1234\n")
    expect(text).not.toContain("commit_url")
  })

  it.each([
    [
      { release: "web-app@2.1.0", nextRelease: false },
      "- Resolved in release: web-app@2.1.0\n",
    ],
    [{ release: null, nextRelease: true }, "- Resolved in: the next release\n"],
  ])("names the release that resolved the issue: %j", (fix, line) => {
    expect(render({ fix: { ...fix, commit: null } })).toContain(line)
  })

  it("lists the linked tickets, and drops the query of their links", () => {
    const text = render({
      tickets: [
        {
          name: "SHOP-12",
          url: "https://linear.app/acme/issue/SHOP-12?token=secret-fixture",
        },
        { name: "Internal note", url: "data:text/html,note" },
      ],
    })
    expect(text).toContain(
      "## Linked tickets\n\n- [SHOP-12](https://linear.app/acme/issue/SHOP-12)\n- Internal note\n",
    )
    expect(text).not.toContain("secret-fixture")
  })

  it("shows an ignored issue as archived, as Sentry does", () => {
    expect(
      render({ status: "ignored", substatus: "archived_until_escalating" }),
    ).toContain("- Status: archived (archived until escalating)\n")
  })

  it("removes personal data and live Markdown from the text of an error", () => {
    const text = render({
      title:
        "Error: no user jo.smith@example.com, call +61 491 570 156\n# [x](https://example.com)",
      culprit: "GET /users/jo.smith@example.com",
      file: "jo.smith@example.com.js",
      function: "f<script>",
      // Sentry shows the email address of a user who has no name.
      assignee: { type: "user", name: "jo.smith@example.com" },
    })
    expect(text).not.toContain("jo.smith")
    expect(text).not.toContain("491 570 156")
    expect(text).not.toContain("\n# [x]")
    expect(text).not.toContain("- Function: f<script>")
  })

  it.each([
    'Error: 401 {"token":"fixture-value"}',
    'Error: 401 {"Authorization":["Basic fixture-value"]}',
    "Error: X-API-Key: fixture-value",
    "Error: { password: 'a fixture-value' }",
    `Error: {"Cookie":"a=O'Reilly; sid=fixture-value"}`,
    'Error: {\\"token\\":\\"fixture-value\\"}',
    "Error: Authorization: ApiKey fixture-value",
    'Error: {"password"=>"a fixture-value"}',
    "Error: {Authorization=Basic fixture-value}",
    "Error: { authorization: [ 'Basic fixture-value' ] }",
    "Error: {'HTTP_AUTHORIZATION': 'Basic fixture-value'}",
    "Error: [('Authorization', 'Basic fixture-value')]",
    'Error: headers["Authorization"] = "Basic fixture-value"',
    "Error: invalid token: fixture-value",
    "Error: password: a;b&c#fixture-value",
    `Error: ${JSON.stringify(JSON.stringify({ Cookie: 'theme="dark"; sid=fixture-value' }))}`,
  ])("removes a credential from the title of an error: %s", (title) => {
    const text = render({ title })
    expect(text).toContain("removed")
    expect(text).not.toContain("fixture-value")
  })

  it("redacts a hidden name, a value on more lines, and a URL one time", () => {
    const text = render({
      title:
        "See https://u:p@x.example.com/a, to\u200bken\uff1a one\nfixture-value",
    })
    expect(text).toContain(
      "See https://\\[credentials removed\\]@x.example.com/a, token: \\[removed\\]",
    )
    expect(text).not.toContain("fixture-value")
  })

  it("keeps an unsafe short id inside the folder of its project", () => {
    expect(files({ shortId: "../../X-1" })[1]?.path).toBe(
      "sentry/projects/web-app/issues/-.-..-X-1.md",
    )
  })
})
