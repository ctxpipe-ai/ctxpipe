import { describe, expect, it } from "vitest"

import { HANDBOOK, imagePart, textPart } from "../../test/sharepoint.js"
import type { SharePointItem, SharePointPage } from "./client.js"
import {
  sharePointDocumentFile,
  sharePointDocuments,
  sharePointPageFile,
  sharePointPageImages,
} from "./converter.js"

const site = { id: HANDBOOK, name: "Handbook" }
const IMAGE = "44444444-2222-4333-8444-00000000000a"
const page = (
  webparts: unknown[],
  over: Partial<SharePointPage> = {},
): SharePointPage => ({
  id: "55555555-2222-4333-8444-00000000000a",
  name: "On-call.aspx",
  title: "On call",
  description: null,
  webUrl: "https://acme.sharepoint.com/sites/handbook/SitePages/On-call.aspx",
  createdDateTime: "2026-11-01T08:00:00Z",
  lastModifiedDateTime: "2026-11-05T08:00:00Z",
  lastModifiedBy: { user: { displayName: "Sam Park" } },
  publishingState: { level: "published" },
  canvasLayout: {
    horizontalSections: [{ columns: [{ webparts: webparts as never }] }],
  },
  ...over,
})
const pageText = (...parts: unknown[]) =>
  sharePointPageFile({ site, page: page(parts), copied: new Set() }).content

const item = (over: Partial<SharePointItem>): SharePointItem =>
  ({ name: "", size: 1, ...over }) as SharePointItem
const tree = (...items: SharePointItem[]) =>
  new Map(
    [item({ id: "ROOT", root: {}, folder: {} }), ...items].map((one) => [
      one.id,
      one,
    ]),
  )
const document = (name: string, content: string, webUrl?: string) => {
  const [found] =
    sharePointDocuments(
      tree(
        item({
          id: "01PLAN",
          name,
          file: {},
          webUrl,
          parentReference: { id: "ROOT" },
        }),
      ),
      undefined,
    ) ?? []
  if (!found) throw new Error("no document")
  return sharePointDocumentFile({
    site,
    library: { id: "b!AcmeHandbookDocumentsLibrary", name: "Documents" },
    libraryUrl: "https://acme.sharepoint.com/sites/handbook/Shared%20Documents",
    document: found,
    content: { text: content },
  })
}

describe("SharePoint pages", () => {
  it("writes the front matter and the text of a page", () => {
    const file = sharePointPageFile({
      site,
      page: page([
        textPart(
          '<h2>Rules</h2><ul><li>Answer in <strong>5</strong> minutes</li></ul><p>See <a href="/sites/handbook/SitePages/Rules.aspx">the rules</a></p>',
        ),
      ]),
      copied: new Set(),
    })
    expect(file.path).toBe(
      "sharepoint/sites/handbook--11111111-2222-4333-8444-00000000000b/pages/on-call--55555555-2222-4333-8444-00000000000a/index.md",
    )
    expect(file.content).toBe(`---
source: sharepoint
type: page
id: 55555555-2222-4333-8444-00000000000a
url: https://acme.sharepoint.com/sites/handbook/SitePages/On-call.aspx
title: On call
site: Handbook
lastModifiedBy: Sam Park
createdAt: 2026-11-01T08:00:00Z
updatedAt: 2026-11-05T08:00:00Z
---

# On call

## Rules

- Answer in **5** minutes

See [the rules](https://acme.sharepoint.com/sites/handbook/SitePages/Rules.aspx)
`)
  })

  it("shows a copied image, and a text for each other image", () => {
    const one = page([imagePart(IMAGE)])
    const [image] = sharePointPageImages(one, HANDBOOK)
    expect(image).toEqual({
      listId: "22222222-2222-4333-8444-00000000000a",
      itemId: IMAGE,
      path: `assets/${IMAGE}--flow.png`,
    })
    const content = (copied: string[]) =>
      sharePointPageFile({ site, page: one, copied: new Set(copied) }).content
    expect(content([image?.path ?? ""])).toContain(
      `![The on-call flow](assets/${IMAGE}--flow.png)`,
    )
    expect(content([])).toContain("_Image not copied: The on-call flow_")
  })

  it("copies an image in a text, and shows no other image", () => {
    const [, collection, web] = HANDBOOK.split(",")
    const inText = (webid: string | undefined) =>
      textPart(
        `<p>Before</p><div class="imagePlugin" data-imageurl="/sites/handbook/SiteAssets/Flow.png" data-captiontext="The flow" data-siteid="{${collection}}" data-webid="${webid}" data-listid="22222222-2222-4333-8444-00000000000A" data-uniqueid="${IMAGE.toUpperCase()}"></div><div>After</div><p><img src="https://example.com/a.png" alt="Other"></p>`,
      )
    const one = page([inText(web)])
    const [image, ...others] = sharePointPageImages(one, HANDBOOK)
    expect(others).toEqual([])
    expect(image?.path).toBe(`assets/${IMAGE}--flow.png`)
    expect(
      sharePointPageFile({
        site,
        page: one,
        copied: new Set([image?.path ?? ""]),
      }).content,
    ).toContain(
      `Before\n\n![The flow](assets/${IMAGE}--flow.png)\n\nAfter\n\n_Image not copied: Other_`,
    )
    expect(sharePointPageImages(page([inText(collection)]), HANDBOOK)).toEqual(
      [],
    )
    expect(pageText(inText(web))).toContain("_Image not copied: The flow_")
  })

  it("does not ask for an image of another site", () => {
    const other = imagePart(IMAGE, {
      siteid: "99999999-2222-4333-8444-00000000000a",
    })
    expect(sharePointPageImages(page([other]), HANDBOOK)).toEqual([])
    expect(pageText(other)).toContain("_Image not copied")
  })

  it("removes email addresses, scripts, and URLs with a credential", () => {
    const content = pageText(
      textPart(
        '<p>Ask robin@example.com or <a href="mailto:sam@example.com">Sam</a></p><script>alert(1)</script><p>https://acme.sharepoint.com/sites/handbook/_layouts/15/download.aspx?a=1&amp;tempauth=v1.secret</p><p><a href="javascript:alert(1)">run</a></p><p>https://example.com/a.png? sig=secret</p>',
      ),
    )
    expect(content).not.toMatch(/@example|secret|alert\(1\)|javascript/)
    expect(content).toContain("Sam")
    expect(content).toContain("[private link omitted]")
  })

  it("says that a page has no text", () => {
    expect(pageText()).toContain("_This page has no text._")
  })
})

describe("SharePoint documents", () => {
  const folder = (id: string, name: string, parent = "ROOT") =>
    item({ id, name, folder: {}, parentReference: { id: parent } })
  const file = (id: string, name: string, parent = "ROOT") =>
    item({ id, name, file: {}, parentReference: { id: parent } })
  const items = tree(
    // A child can come before its folder.
    file("01DEEP", "Plan v2.docx", "0F2026"),
    folder("0FSPECS", "Specs"),
    folder("0F2026", "2026", "0FSPECS"),
    file("01TOP", "Readme.md"),
    file("01LOST", "Lost.md", "0FUNKNOWN"),
  )

  it("puts each file in the folders of the library", () => {
    expect(
      sharePointDocuments(items, undefined)?.map(({ path }) => path),
    ).toEqual(["specs/2026/plan-v2--01DEEP.md", "readme--01TOP.md"])
  })

  it("takes only the files of the selected folder", () => {
    expect(
      sharePointDocuments(items, "0FSPECS")?.map(({ path }) => path),
    ).toEqual(["2026/plan-v2--01DEEP.md"])
    expect(sharePointDocuments(items, "0FGONE")).toBeNull()
  })

  it("does not loop on folders that hold each other", () => {
    const loop = tree(
      folder("0FA", "A", "0FB"),
      folder("0FB", "B", "0FA"),
      file("01X", "X.md", "0FA"),
    )
    expect(sharePointDocuments(loop, undefined)).toEqual([])
  })

  it("keeps the link by id and the link by folders of an Office file", () => {
    const { content } = document(
      "Plan.docx",
      "# Plan\r\n\r\nShip it.",
      "https://acme.sharepoint.com/sites/handbook/_layouts/15/Doc.aspx?sourcedoc=%7B1%7D&file=Plan.docx",
    )
    expect(content).toContain(
      "url: https://acme.sharepoint.com/sites/handbook/_layouts/15/Doc.aspx?sourcedoc=%7B1%7D&file=Plan.docx\n",
    )
    expect(content).toContain(
      "location: https://acme.sharepoint.com/sites/handbook/Shared%20Documents/Plan.docx\n",
    )
    expect(content).toContain("# Plan\n\nShip it.")
  })

  it("has no email address in a name, a link or a text", () => {
    const { path, content } = document(
      "robin@example.com.txt",
      "Write to sam@example.com",
      "https://acme.sharepoint.com/sites/handbook/robin%40example.com.txt",
    )
    expect(content).not.toMatch(/(?:@|%40)example/)
    expect(path).not.toContain("example")

    const image = imagePart(IMAGE)
    const [source] = image.data.serverProcessedContent.imageSources
    if (source) source.value = "/sites/a/SiteAssets/robin%40example.com.png"
    const one = page([image], { title: "Ask robin@example.com" })
    expect(sharePointPageImages(one, HANDBOOK)[0]?.path).toBe(
      `assets/${IMAGE}--email-removed.png`,
    )
    expect(
      sharePointPageFile({ site, page: one, copied: new Set() }).path,
    ).not.toContain("example")
  })

  it("cuts a very long text", () => {
    const { content } = document("Long.txt", "line\n".repeat(200_000))
    expect(content.length).toBeLessThan(501_000)
    expect(content).toContain("_The text is cut here")
  })
})

describe("email addresses in the answers of Microsoft", () => {
  const forms = [
    ["plain", "robin@example.com"],
    ["encoded", "robin%40example.com"],
    ["encoded two times", "robin%2540example.com"],
  ] as const
  const leak = /robin(?:@|%40|%2540|-40|-)?example/i

  it.each(forms)("does not write a %s address of a page", (_name, address) => {
    const url = `https://acme.sharepoint.com/sites/${address}/a`
    const image = imagePart(IMAGE)
    const content = image.data.serverProcessedContent
    const one = page(
      [
        textPart(
          `<p>${address} <a href="${url}">${address}</a> <a href="/sites/${address}">b</a> ${url}</p><img src="${url}.png" alt="${address}"><div data-imageurl="${url}.png" data-captiontext="${address}"></div>`,
        ),
        {
          data: {
            title: address,
            serverProcessedContent: {
              ...content,
              htmlStrings: [{ key: "a", value: `<b>${address}</b>` }],
              searchablePlainTexts: [{ key: "a", value: address }],
              links: [{ key: "a", value: url }],
              imageSources: [
                { key: "imageSource", value: `/a/${address}.png` },
              ],
            },
          },
        },
      ],
      {
        title: address,
        name: `${address}.aspx`,
        description: address,
        webUrl: url,
        lastModifiedBy: { user: { displayName: address } },
      },
    )
    const images = sharePointPageImages(one, HANDBOOK)
    expect(images).toHaveLength(1)
    for (const copied of [[], images.map(({ path }) => path)]) {
      const file = sharePointPageFile({
        site: { ...site, name: address },
        page: one,
        copied: new Set(copied),
      })
      expect(file.path).not.toMatch(leak)
      expect(file.content).not.toMatch(leak)
    }
  })

  it.each(forms)(
    "does not write a %s address of a document",
    (_name, address) => {
      const folder = { id: "0F1", name: address }
      const [found] =
        sharePointDocuments(
          tree(
            item({
              ...folder,
              folder: {},
              parentReference: { id: "ROOT" },
            }),
            item({
              id: "01PLAN",
              name: `${address}.docx`,
              file: {},
              webUrl: `https://acme.sharepoint.com/a/${address}.docx`,
              lastModifiedBy: { user: { displayName: address } },
              parentReference: { id: folder.id },
            }),
          ),
          undefined,
        ) ?? []
      if (!found) throw new Error("no document")
      for (const content of [
        { text: `${address} https://example.com/${address}` },
        { noText: "encrypted" as const },
      ]) {
        const file = sharePointDocumentFile({
          site: { ...site, name: address },
          library: {
            id: "b!AcmeHandbookDocumentsLibrary",
            name: address,
            folder,
          },
          libraryUrl: `https://acme.sharepoint.com/sites/handbook/${address}`,
          document: found,
          content,
        })
        expect(file.path).not.toMatch(leak)
        expect(file.content).not.toMatch(leak)
        expect(file.content).toContain("url: https://acme.sharepoint.com")
      }
    },
  )
})
