import { describe, expect, it } from "vitest"

import { jiraIssue } from "../../test/jira-issue.js"
import { adfToMarkdown } from "./adf.js"
import {
  jiraAttachmentPath,
  jiraIssueFile,
  jiraProjectFile,
} from "./converter.js"

const SITE = "https://acme.atlassian.net"
const fields = {
  sprintId: "customfield_10020",
  names: new Map([
    ["customfield_10020", "Sprint"],
    ["customfield_10031", "Severity"],
  ]),
}
const render = (
  overrides: Parameters<typeof jiraIssue>[0] = {},
  options: { customFields?: string[]; copied?: string[] } = {},
) =>
  jiraIssueFile({
    siteUrl: SITE,
    issue: jiraIssue(overrides),
    fields,
    customFields: options.customFields ?? [],
    copied: new Set(options.copied ?? []),
  })

const doc = (...content: unknown[]) => ({ type: "doc", version: 1, content })
const text = (value: string, ...marks: unknown[]) => ({
  type: "text",
  text: value,
  ...(marks.length ? { marks } : {}),
})
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content })

describe("Jira issue file", () => {
  it("writes the fields, the description, the links and the comments in order", () => {
    const { path, content } = render()
    expect(path).toBe("jira/projects/ENG/issues/ENG-12.md")
    expect(content).toMatchInlineSnapshot(`
      "---
      source: jira
      type: issue
      key: ENG-12
      title: "Checkout: the total is wrong"
      url: https://acme.atlassian.net/browse/ENG-12
      project: ENG
      issueType: Bug
      state: In Progress
      resolution: null
      priority: High
      labels:
        - billing
      components:
        - Checkout
      fixVersions:
        - "2.1"
      sprints:
        - Sprint 7
      parent: ENG-1
      links:
        - type: blocks
          key: ENG-14
      reporter: Robin Lee
      assignee: Alex Kim
      createdAt: 2026-11-30T23:00:00.000Z
      updatedAt: 2026-12-01T23:00:00.000Z
      resolvedAt: null
      dueDate: 2026-12-24
      ---

      # ENG-12: Checkout: the total is wrong

      The total ignores the discount.

      ## Related issues

      - Parent: [ENG-1](https://acme.atlassian.net/browse/ENG-1)
      - blocks: [ENG-14](https://acme.atlassian.net/browse/ENG-14)

      ## Comments

      ### 2026-12-01T01:00:00.000Z · Robin Lee

      First comment

      ### 2026-12-01T23:00:00.000Z · Alex Kim

      Second comment
      "
    `)
  })

  it("leaves out restricted comments, internal comments and email addresses", () => {
    const { content } = render({
      reporter: { displayName: "robin@example.com" },
      description: doc(paragraph(text("Ask robin@example.com for access"))),
      comment: {
        total: 3,
        comments: [
          {
            id: "1",
            body: doc(paragraph(text("For admins"))),
            visibility: { type: "role", value: "Administrators" },
          },
          {
            id: "2",
            body: doc(paragraph(text("Internal note"))),
            jsdPublic: false,
          },
          { id: "3", body: doc(paragraph(text("For everyone"))) },
        ],
      },
    })
    expect(content).toContain("For everyone")
    expect(content).not.toContain("For admins")
    expect(content).not.toContain("Internal note")
    expect(content).not.toContain("@example.com")
  })

  it("removes each address, but keeps a git remote", () => {
    const { content } = render({
      reporter: { displayName: "git@example.com" },
      description: doc(
        paragraph(
          text("Mail git@example.com. Clone git@github.com:acme/web.git"),
        ),
      ),
    })
    expect(content).not.toContain("git@example.com")
    expect(content).toContain("git@github.com:acme/web.git")
  })

  it.each([
    [
      "a change of style",
      paragraph(
        text("Ask robin", { type: "strong" }),
        text("@exam", { type: "em" }),
        text("ple.com or kim@example.com today"),
      ),
      "Ask \\[email removed\\]** or \\[email removed\\] today",
    ],
    [
      "a code block",
      { type: "codeBlock", content: [text("to=robin@"), text("example.com;")] },
      "to=[email removed];",
    ],
    [
      "a URL",
      paragraph(text("https://example.com/?to=robin%40example.com")),
      "email removed",
    ],
  ])("removes an address that goes over %s", (_name, block, expected) => {
    const { content } = render({ description: doc(block) })
    expect(content).toContain(expected)
    expect(content).not.toMatch(/robin(?:\W|$)|ple\.com[ ;]|kim/)
  })

  it("writes no URL that carries a credential, and keeps the other parameters", () => {
    const signed =
      "https://files.example.com/a.pdf?X-Amz-Credential=c&X-Amz-Signature=secret-1"
    const board = "https://acme.atlassian.net/jira?projectKey=ENG&view=detail"
    const { content } = render({
      summary: "See https://files.example.com/a?token=secret-1",
      description: doc(
        paragraph(
          text("the file", { type: "link", attrs: { href: signed } }),
          text(" at "),
          text(signed, { type: "link", attrs: { href: signed } }),
          text(" on "),
          { type: "inlineCard", attrs: { url: signed } },
          text(` of ${board}`),
        ),
        { type: "blockCard", attrs: { url: signed } },
        { type: "codeBlock", content: [text(`curl ${signed}`)] },
      ),
    })
    expect(content).not.toContain("secret-1")
    expect(content).toContain(
      "the file at \\[link removed\\] on \\[link removed\\] of",
    )
    expect(content).toContain("curl [link removed]")
    expect(content).toContain("projectKey=ENG&view=detail")
  })

  it("names an external image by its host, without its URL", () => {
    const { content } = render({
      description: doc({
        type: "mediaSingle",
        content: [
          {
            type: "media",
            attrs: {
              type: "external",
              alt: "Chart",
              url: "https://cdn.example.com/chart.png?X-Amz-Signature=abc",
            },
          },
        ],
      }),
    })
    expect(content).toContain("image: Chart, on cdn.example.com")
    expect(content).not.toContain("Signature")
    expect(content).not.toContain("chart.png")
  })

  it("shows a custom field only when the source names it", () => {
    const overrides = { customfield_10031: { value: "High" } }
    expect(render(overrides).content).not.toContain("Severity")
    expect(
      render(overrides, { customFields: ["customfield_10031"] }).content,
    ).toContain("## Severity\n\nHigh")
  })

  it("links a copied attachment and names one that is not copied", () => {
    const attachment = [
      { id: "501", filename: "shot.png", created: "2026-12-01T00:00:00Z" },
      { id: "502", filename: "big.zip", created: "2026-12-02T00:00:00Z" },
    ]
    const description = doc({
      type: "mediaSingle",
      content: [
        { type: "media", attrs: { type: "file", id: "x", alt: "shot.png" } },
      ],
    })
    const { content } = render({ attachment, description }, { copied: ["501"] })
    expect(content).toContain("![shot.png](ENG-12/assets/501--shot.png)")
    expect(content).toContain("- big.zip (not copied, open the issue in Jira)")
    const [first] = attachment
    if (!first) throw new Error("No attachment")
    expect(jiraAttachmentPath(jiraIssue(), first)).toBe(
      "jira/projects/ENG/issues/ENG-12/assets/501--shot.png",
    )
  })

  it("writes the project with the name of its lead", () => {
    const { path, content } = jiraProjectFile(SITE, {
      id: "10000",
      key: "ENG",
      name: "Engineering",
      lead: { displayName: "Robin Lee" },
    })
    expect(path).toBe("jira/projects/ENG/project.md")
    expect(content).toContain("lead: Robin Lee")
    expect(content).toContain("# Engineering")
  })
})

describe("Atlassian Document Format", () => {
  it("keeps the structure and makes the text of people literal", () => {
    const markdown = adfToMarkdown(
      doc(
        { type: "heading", attrs: { level: 1 }, content: [text("Steps")] },
        paragraph(
          text("# not a heading <b>x</b> [a](b) "),
          text("bold", { type: "strong" }),
          text(" and "),
          text("snake_case", { type: "code" }),
        ),
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [paragraph(text("One"))] },
            {
              type: "listItem",
              content: [
                paragraph(text("Two")),
                {
                  type: "orderedList",
                  content: [
                    { type: "listItem", content: [paragraph(text("Inner"))] },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "codeBlock",
          attrs: { language: "ts" },
          content: [text("const a = `x`\n```")],
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableHeader", content: [paragraph(text("A|B"))] },
                { type: "tableHeader", content: [paragraph(text("C"))] },
              ],
            },
            {
              type: "tableRow",
              content: [{ type: "tableCell", content: [paragraph(text("1"))] }],
            },
          ],
        },
      ),
    )
    expect(markdown).toMatchInlineSnapshot(`
      "### Steps

      \\# not a heading \\<b\\>x\\</b\\> \\[a\\](b) **bold** and \`snake_case\`

      - One
      - Two
        1. Inner

      \`\`\`\`ts
      const a = \`x\`
      \`\`\`
      \`\`\`\`

      | A\\|B | C |
      | --- | --- |
      | 1 |  |"
    `)
  })

  it("keeps a safe link and drops an unsafe one", () => {
    const link = (href: string) =>
      adfToMarkdown(
        doc(paragraph(text("here", { type: "link", attrs: { href } }))),
      )
    expect(link("https://user:pass@example.com/a")).toBe(
      "[here](https://example.com/a)",
    )
    expect(link("file:///etc/passwd")).toBe("here")
  })

  it("keeps the text of a node that it does not know, and stops at a deep nest", () => {
    expect(
      adfToMarkdown(doc({ type: "newBlock", content: [text("kept")] })),
    ).toBe("kept")
    let deep: unknown = paragraph(text("bottom"))
    for (let level = 0; level < 5_000; level += 1)
      deep = { type: "blockquote", content: [deep] }
    expect(adfToMarkdown(doc(deep))).not.toContain("bottom")
    expect(adfToMarkdown(null)).toBe("")
  })
})
