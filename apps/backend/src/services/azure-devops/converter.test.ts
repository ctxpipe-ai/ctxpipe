import { describe, expect, it } from "vitest"

import {
  azureDevOpsContentRoot,
  wikiFiles,
  workItemAttachmentPath,
  workItemAttachments,
  workItemFile,
} from "./converter.js"

const project = {
  id: "11111111-2222-4333-8444-000000000001",
  name: "Web Shop",
}
const root = azureDevOpsContentRoot("acme", project, "work-items")
const IMAGE = "99999999-2222-4333-8444-000000000001"
const FILE = "99999999-2222-4333-8444-000000000002"
const attachmentUrl = (id: string) =>
  `https://dev.azure.com/acme/${project.id}/_apis/wit/attachments/${id}`

type Item = Parameters<typeof workItemFile>[0]["item"]
const workItem = (
  fields: Partial<Item["fields"]> = {},
  over: Partial<Item> = {},
): Item => ({
  id: 12,
  fields: {
    "System.Title": "Checkout fails",
    "System.WorkItemType": "Bug",
    "System.State": "Active",
    ...fields,
  },
  ...over,
})
const render = (
  item: Item,
  comments: Parameters<typeof workItemFile>[0]["comments"] = [],
  copied: string[] = [],
) =>
  workItemFile({
    organization: "acme",
    root,
    item,
    comments,
    attachments: workItemAttachments(item, comments),
    copied: new Set(copied),
  })

describe("Azure DevOps work item file", () => {
  it("renders the fields, links, attachments and comments of a work item", () => {
    const item = workItem(
      {
        "System.AreaPath": "Web Shop\\Checkout",
        "System.IterationPath": "Web Shop\\Sprint 4",
        "System.Tags": "payments; urgent",
        "System.AssignedTo": { displayName: "Robin Lee" },
        "System.CreatedDate": "2026-11-01T08:00:00Z",
        "System.ChangedDate": "2026-11-03T08:00:00Z",
        "System.Description": `<div>The <b>total</b> is wrong, see <a href="https://dev.azure.com/acme/_workitems/edit/9">#9</a>.</div><img src="${attachmentUrl(IMAGE)}?fileName=image.png" alt="Total">`,
        "Microsoft.VSTS.TCM.ReproSteps": "<ol><li>Pay</li></ol>",
        "Microsoft.VSTS.Common.AcceptanceCriteria":
          "<ul><li>The total is right</li></ul>",
      },
      {
        relations: [
          {
            rel: "System.LinkTypes.Hierarchy-Reverse",
            url: "https://dev.azure.com/acme/_apis/wit/workItems/3",
            attributes: { name: "Parent" },
          },
          {
            rel: "System.LinkTypes.Hierarchy-Forward",
            url: "https://dev.azure.com/acme/_apis/wit/workItems/14",
            attributes: { name: "Child" },
          },
          {
            rel: "ArtifactLink",
            url: `vstfs:///GitHub/PullRequest/${IMAGE}%2f42`,
            attributes: { name: "GitHub Pull Request" },
          },
          {
            rel: "ArtifactLink",
            url: `vstfs:///Git/PullRequestId/${project.id}%2f${FILE}%2f7`,
            attributes: { name: "Pull Request" },
          },
          {
            rel: "Hyperlink",
            url: "https://github.com/acme/shop/pull/5",
          },
          {
            rel: "AttachedFile",
            url: attachmentUrl(FILE),
            attributes: { name: "Trace [1].log", resourceSize: 10 },
          },
        ],
      },
    )

    const file = render(
      item,
      [
        {
          id: 1,
          text: "Fixed in `#4`, not in #5",
          format: "markdown",
          createdBy: { displayName: "Sam Park" },
          createdDate: "2026-11-02T08:00:00Z",
        },
      ],
      [IMAGE],
    )

    expect(file.path).toBe(`${root}12.md`)
    expect(file.content).toBe(`---
source: azure-devops
type: work-item
id: 12
url: https://dev.azure.com/acme/_workitems/edit/12
title: Checkout fails
workItemType: Bug
state: Active
areaPath: Web Shop\\Checkout
iterationPath: Web Shop\\Sprint 4
tags:
  - payments
  - urgent
assignee: Robin Lee
parent: 3
createdAt: 2026-11-01T08:00:00Z
updatedAt: 2026-11-03T08:00:00Z
---

# Checkout fails

## Description

The **total** is wrong, see [#9](https://dev.azure.com/acme/_workitems/edit/9).

![Total](assets/12/${IMAGE}--image.png)

## Repro steps

1. Pay

## Acceptance criteria

- The total is right

## Links

- Child: [#14](https://dev.azure.com/acme/_workitems/edit/14)
- GitHub pull request 42
- Link: <https://github.com/acme/shop/pull/5>
- Parent: [#3](https://dev.azure.com/acme/_workitems/edit/3)
- [Azure Repos pull request 7](https://dev.azure.com/acme/${project.id}/_git/${FILE}/pullrequest/7)

## Attachments

- Trace \\[1\\].log (not copied)
- [image.png](assets/12/${IMAGE}--image.png)

## Comments

### 2026-11-02T08:00:00Z · Sam Park

Fixed in \`#4\`, not in [#5](https://dev.azure.com/acme/_workitems/edit/5)
`)
  })

  it.each([0, "markdown", "Markdown"])(
    "keeps a description that is Markdown (format %s)",
    (format) => {
      const { content } = render(
        workItem(
          { "System.Description": "Use <T> in **code**" },
          { multilineFieldsFormat: { "System.Description": format } },
        ),
      )
      expect(content).toContain("Use <T> in **code**")
    },
  )

  it("writes no email address of a person", () => {
    const { content } = render(
      workItem({
        "System.Title": "Ask robin@example.com",
        "System.AssignedTo": { displayName: "robin@example.com" },
        "System.Description":
          '<a href="mailto:robin@example.com">Robin</a> or robin@example.com, <a href="#" data-vss-mention="version:2.0,x">@Sam Park</a>',
      }),
    )
    expect(content).not.toContain("robin@example.com")
    expect(content).toContain("Robin or [email removed], @Sam Park")
  })

  it("does not link to an image that is not copied", () => {
    const { content } = render(
      workItem({
        "System.Description": `<img src="${attachmentUrl(IMAGE)}" alt="Total">`,
      }),
    )
    expect(content).toContain("_Image not copied: Total_")
  })

  it("copies only the files of the work item, and keeps no link to another one", () => {
    const item = workItem({
      "System.Description": `<a href="${attachmentUrl(FILE)}">the log</a> <img alt="Total" src="${attachmentUrl(IMAGE)}?fileName=total.png">`,
    })
    const comments = [
      { id: 1, text: `![New](${attachmentUrl(FILE)})`, format: "markdown" },
    ]
    expect(workItemAttachments(item, []).map(({ id }) => id)).toEqual([IMAGE])
    expect(workItemAttachments(item, comments).map(({ id }) => id)).toEqual([
      IMAGE,
      FILE,
    ])
    const { content } = render(item)
    expect(content).toContain("the log _Image not copied: Total_")
    expect(content).not.toContain("_apis")
  })

  it.each([
    "https://files.example/a?sig=abc123&se=2027-01-01",
    "https://robin:secret@files.example/a",
    "https://files.example/a?access_token=abc123",
    "https://files.example/Report%20(1).pdf?sv=1&sig=abc123",
    "https://files.example/Robin's%20(1)(2).pdf?sig=abc123",
    "https://files.example/a#access_token=abc123",
    "https://files.example/token/abc123",
    "http://files.example/a?sig=abc123",
    "HTTPS://files.example/a?sig=abc123",
  ])("leaves out the private URL %s", (url) => {
    const html = url.replaceAll("&", "&amp;")
    for (const [text, format] of [
      [`See ${html} now`, 1],
      [`<a href="${html}">${html}</a>`, 1],
      [`See ${url} now`, 0],
      [`<${url}>`, 0],
      [`[${url}](${url})`, 0],
      [`\`${url}\``, 0],
    ] as const) {
      const { content } = render(
        workItem(
          { "System.Description": text },
          { multilineFieldsFormat: { "System.Description": format } },
        ),
      )
      expect(content).toContain("[private link omitted]")
      expect(content).not.toMatch(/abc123|secret/)
    }
    const { content } = render(
      workItem(
        { "System.Title": `See ${url}`, "System.Tags": url },
        {
          relations: [
            {
              rel: "AttachedFile",
              url: attachmentUrl(FILE),
              attributes: { name: url },
            },
          ],
        },
      ),
      [],
      [FILE],
    )
    expect(content).toContain("# See [private link omitted]")
    expect(content).not.toMatch(/abc123|secret/)
  })

  it.each([
    "[Report](<https://files.example/Q3 Report.pdf?sv=1&sig=abc123>)",
    "[Report](https://files.example/Q3 Report.pdf?sv=1&sig=abc123)",
    "See https://files.example/Q3 Report.pdf?X-Amz-Signature=abc123.",
  ])("leaves out the signature of a URL with a space: %s", (text) => {
    const { content } = render(
      workItem(
        { "System.Description": text, "System.Title": text },
        { multilineFieldsFormat: { "System.Description": 0 } },
      ),
    )
    expect(content).toContain("Report")
    expect(content).not.toContain("abc123")
  })

  it("keeps the marks around a URL", () => {
    const { content } = render(
      workItem(
        {
          "System.Description":
            "(see https://example.com/a(1)) and (https://files.example/a?sig=abc123).",
        },
        { multilineFieldsFormat: { "System.Description": 0 } },
      ),
    )
    expect(content).toContain(
      "(see https://example.com/a(1)) and ([private link omitted]).",
    )
  })

  it("copies an image with a size", () => {
    expect(
      workItemAttachments(workItem({}), [
        {
          id: 1,
          text: `![x](${attachmentUrl(IMAGE)}?fileName=a.png =500x250)`,
          format: "markdown",
        },
      ]),
    ).toEqual([{ id: IMAGE, name: "a.png", size: 0 }])
  })

  it("copies no image that a text shows as code", () => {
    const image = `![x](${attachmentUrl(IMAGE)})`
    for (const text of [
      `\`${image}\``,
      `\`a\n${image}\``,
      `\`${"a ".repeat(2_000)}${image}\``,
      `\`\`a \` ${image}\`\``,
      `Text\n\n    ${image}`,
      `\`\`\`\n${image}\n\`\`\``,
      `\`\`\`\`\n\`\`\`\n${image}\n\`\`\`\n\`\`\`\``,
      `~~~\n${image}\n~~~`,
    ])
      expect(
        workItemAttachments(workItem({}), [
          { id: 1, text, format: "markdown" },
        ]),
      ).toEqual([])
    expect(
      workItemAttachments(
        workItem({
          "System.Description": `<pre>&lt;img src="${attachmentUrl(IMAGE)}"&gt;</pre>`,
        }),
        [],
      ),
    ).toEqual([])
  })

  it("cuts a very long text, and stays fast for a text with no end of a mark", () => {
    const started = Date.now()
    for (const mark of [
      "![",
      "[a",
      "`",
      "(",
      "@<",
      "#1",
      "```\n",
      "[a](",
      "<img ",
      "https://a",
    ]) {
      const { content } = render(
        workItem(
          { "System.Description": mark.repeat(1_000_000 / mark.length) },
          { multilineFieldsFormat: { "System.Description": 0 } },
        ),
      )
      expect(content.length).toBeLessThan(502_000)
    }
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  it("names an attachment by its id, so that a name cannot leave the folder", () => {
    const [attachment] = workItemAttachments(
      workItem(
        {},
        {
          relations: [
            {
              rel: "AttachedFile",
              url: attachmentUrl(FILE),
              attributes: { name: "../../../sources/x.md" },
            },
          ],
        },
      ),
      [],
    )
    if (!attachment) throw new Error("no attachment")
    expect(workItemAttachmentPath(12, attachment)).toBe(
      `assets/12/${FILE}--x.md`,
    )
  })
})

describe("Azure DevOps wiki files", () => {
  const wiki = { id: IMAGE, name: "Shop.wiki" }
  const handbook = { id: 1, path: "/Handbook" }
  const onCall = { id: 2, path: "/Handbook/On-call rules" }
  const wikiRoot = azureDevOpsContentRoot("acme", project, "wiki")
  const files = wikiFiles({
    organization: "acme",
    root: wikiRoot,
    project: { name: "Web Shop" },
    wiki,
    pages: [handbook, onCall],
  })
  const body = (text: string) =>
    files.fileOf(handbook, text).content.split("# Handbook\n\n")[1]?.trim()

  it("writes the pages in the tree of the wiki", () => {
    const folder = `${wikiRoot}shop-wiki--${IMAGE}/handbook--1/`
    expect(files.pathOf(handbook)).toBe(`${folder}index.md`)
    expect(files.pathOf(onCall)).toBe(`${folder}on-call-rules--2/index.md`)
    expect(files.fileOf(onCall, "Text").content).toBe(`---
source: azure-devops
type: wiki-page
id: 2
url: https://dev.azure.com/acme/Web%20Shop/_wiki/wikis/Shop.wiki/2
title: On-call rules
wiki: Shop.wiki
---

# On-call rules

Text
`)
  })

  it.each([
    ["[[_TOC_]]\nHello [[_TOSP_]]", "Hello"],
    [
      "[rules](/Handbook/On%2Dcall-rules)",
      "[rules](on-call-rules--2/index.md)",
    ],
    [
      "[rules](/handbook/On-call-rules.md#top)",
      "[rules](on-call-rules--2/index.md)",
    ],
    [
      "[rules](./Handbook/On%2Dcall-rules)",
      "[rules](on-call-rules--2/index.md)",
    ],
    ["[gone](/Old-page)", "gone"],
    ["[site](https://example.com/a)", "[site](https://example.com/a)"],
    ["[bad](javascript:x)", "bad"],
    ["![Plan](/.attachments/plan-1.png =500x250)", "_Image not copied: Plan_"],
    [
      "![Plan](https://dev.azure.com/acme/_apis/wit/attachments/11111111-2222-4333-8444-000000000001)",
      "_Image not copied: Plan_",
    ],
    ["![Logo](https://example.com/a.png)", "_Image not copied: Logo_"],
    ["See #12", "See [#12](https://dev.azure.com/acme/_workitems/edit/12)"],
    ["`#12` and AB#12", "`#12` and AB#12"],
    ["https://example.com/a#12", "https://example.com/a#12"],
    ["Ask @<11111111-2222-4333-8444-000000000001>", "Ask @person"],
    ["```\n[x](/Old-page) #1\n```", "```\n[x](/Old-page) #1\n```"],
    ["", "_This page has no text._"],
  ])("converts %j", (text, expected) => {
    expect(body(text)).toBe(expected)
  })
})
