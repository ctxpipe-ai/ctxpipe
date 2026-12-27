import { describe, expect, it } from "vitest"

import { GOOGLE_DRIVE_MIME_TYPES } from "../../domain/workspace-sources/providers/google-drive.js"
import {
  CONNECTOR_ENTITY_MAX_ASSETS,
  createConnectorAssetBytePool,
} from "../connectors/assets.js"
import type { GoogleDriveFile } from "./client.js"
import {
  googleDriveFileChanges,
  googleDriveFileRoot,
  withoutEmailAddresses,
} from "./converter.js"

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

const driveFile = (overrides: Partial<GoogleDriveFile> = {}) => ({
  id: "1AbcDEFghi01",
  name: "Launch plan",
  mimeType: GOOGLE_DRIVE_MIME_TYPES.document,
  createdTime: "2026-10-01T08:00:00.000Z",
  modifiedTime: "2026-10-14T08:00:00.000Z",
  owners: [{ displayName: "Robin Lee" }],
  ...overrides,
})

const convert = (
  text: string | null,
  overrides?: Partial<GoogleDriveFile>,
  assetPool = createConnectorAssetBytePool(),
) => {
  const [index, ...assets] = googleDriveFileChanges({
    file: driveFile(overrides),
    text,
    assetPool,
  })
  return { path: index?.path, content: index?.content ?? "", assets }
}

describe("googleDriveFileRoot", () => {
  it("names the folder by the title in the source file and the file id", () => {
    expect(
      googleDriveFileRoot({ id: "1AbcDEFghi01", title: "Launch plan" }),
    ).toBe("google-drive/files/launch-plan--1AbcDEFghi01/")
    expect(googleDriveFileRoot({ id: "1AbcDEFghi01", title: "???" })).toBe(
      "google-drive/files/untitled--1AbcDEFghi01/",
    )
  })
})

describe("googleDriveFileChanges", () => {
  it("writes the metadata and the text of a document", () => {
    const { path, content, assets } = convert("\uFEFFShip it.\r\n\r\nSoon.\r\n")
    expect(path).toBe("index.md")
    expect(assets).toEqual([])
    expect(content).toBe(
      [
        "---",
        "source: google-drive",
        "type: document",
        "id: 1AbcDEFghi01",
        "url: https://docs.google.com/document/d/1AbcDEFghi01",
        "title: Launch plan",
        "owner: Robin Lee",
        "createdAt: 2026-10-01T08:00:00.000Z",
        "updatedAt: 2026-10-14T08:00:00.000Z",
        "---",
        "",
        "# Launch plan",
        "",
        "Ship it.",
        "",
        "Soon.",
        "",
      ].join("\n"),
    )
  })

  it("leaves out the owner of a file in a shared drive", () => {
    expect(convert("Text", { owners: undefined }).content).not.toContain(
      "owner:",
    )
  })

  it("removes email addresses from the title, the owner and the text", () => {
    const { content } = convert(
      "Ask [Robin](mailto:robin@example.com) or robin\\_lee@example\\-mail.com.",
      {
        name: "Notes for robin@example.com",
        owners: [{ displayName: "robin@example.com" }],
      },
    )
    expect(content).toContain("Ask Robin or [email removed].")
    expect(content).not.toMatch(/@example/)
  })

  it("writes each image one time as a file, from both link forms", () => {
    const { content, assets } = convert(
      [
        "![Chart][image1] and ![Same][image2]",
        `![Inline](data:image/png;base64,${PNG})`,
        "",
        `[image1]: <data:image/png;base64,${PNG}>`,
        `[image2]: <data:image/png;base64,${PNG}>`,
      ].join("\n"),
    )
    expect(assets).toHaveLength(1)
    const name = assets[0]?.path
    expect(name).toMatch(/^assets\/[0-9a-f]{16}\.png$/)
    expect(content).toContain(`![Chart](${name}) and ![Same](${name})`)
    expect(content).toContain(`![Inline](${name})`)
    expect(content).not.toContain("base64")
  })

  it("writes a text for an image that it does not copy", () => {
    const { content, assets } = convert(
      [
        `![Drawing](data:image/svg+xml;base64,${PNG})`,
        "![Remote](https://example.com/x_(1).png)",
        "![By reference][image1]",
        "",
        "[image1]: https://example.com/y.png",
      ].join("\n"),
    )
    expect(assets).toEqual([])
    expect(content).toContain("_Image not copied: Drawing_")
    expect(content).toContain("_Image not copied: Remote_")
    expect(content).toContain("_Image not copied: By reference_")
  })

  it("keeps no URL of an image that it does not copy", () => {
    const { content } = convert(
      [
        "![One][image1](a note), ![two][], ![Three], ![Four][next] and ![Both][both]",
        '![Five [5]]( <https://example.com/private-5.png> "Title" ) and [![Six](https://example.com/private-6.png)](https://example.com/page)',
        "",
        "[A link][both], [another][site] and ![no image]",
        "",
        "> ![Quote][quote]",
        ">",
        "> [quote]: https://example.com/private-7.png",
        "",
        "[image1]: https://example.com/private-1.png",
        "[TWO]: <https://example.com/private-2.png>",
        "[three]: https://example.com/private-3.png",
        "  'Title'",
        "[next]:",
        "  https://example.com/private-4.png",
        "[both]: https://example.com/both",
        "[site]: https://example.com/site",
        "",
        '<img src="https://example.com/private-8.png">',
      ].join("\n"),
    )
    expect(content).not.toMatch(/private-|Title/)
    for (const alt of ["One", "two", "Three", "Four", "Both", "Six", "Quote"])
      expect(content).toContain(`_Image not copied: ${alt}_`)
    expect(content).toContain("_Image not copied: Five [5]_")
    expect(content).toContain("](https://example.com/page)")
    expect(content).toContain("[A link][both], [another][site] and ![no image]")
    expect(content).toContain("[both]: https://example.com/both")
    expect(content).toContain("[site]: https://example.com/site")
  })

  it("keeps the images of the export beside an image that it does not copy", () => {
    const { content, assets } = convert(
      `![Chart](data:image/png;base64,${PNG}) ![Remote](https://example.com/x.png)`,
    )
    expect(content).toContain(
      `![Chart](${assets[0]?.path}) _Image not copied: Remote_`,
    )
  })

  it("cuts a long document that has an image from another place", () => {
    const { content } = convert(
      `![Remote](https://example.com/x.png)\n${"A line of text.\n".repeat(10_000)}`,
    )
    expect(content).toContain("_Image not copied: Remote_")
    expect(content).toContain("_The text is cut here")
    expect(content.length).toBeLessThan(51_000)
  })

  it("stops at the image limit of one file", () => {
    const images = Array.from(
      { length: CONNECTOR_ENTITY_MAX_ASSETS + 1 },
      (_, i) =>
        `![I](data:image/png;base64,${Buffer.from(`image ${i}`).toString("base64")})`,
    )
    const { content, assets } = convert(images.join("\n"))
    expect(assets).toHaveLength(CONNECTOR_ENTITY_MAX_ASSETS)
    expect(content.match(/_Image not copied: I_/g)).toHaveLength(1)
  })

  it("writes a sheet as a CSV block that its text cannot close", () => {
    const { content } = convert("name,note\napp,```\n", {
      mimeType: GOOGLE_DRIVE_MIME_TYPES.spreadsheet,
    })
    expect(content).toContain("type: spreadsheet")
    expect(content).toContain("_This file holds the first sheet only.")
    expect(content).toContain("````csv\nname,note\napp,```\n````")
  })

  it("keeps the text of slides and sheets as it is", () => {
    const text = " ,1\\.5\n[a](mailto:x),2\n\n"
    expect(
      convert(text, { mimeType: GOOGLE_DRIVE_MIME_TYPES.spreadsheet }).content,
    ).toContain("```csv\n ,1\\.5\n[a](mailto:x),2\n\n```")
    expect(
      convert(text, { mimeType: GOOGLE_DRIVE_MIME_TYPES.presentation }).content,
    ).toContain("\n\n ,1\\.5\n[a](mailto:x),2\n")
  })

  it("reads a sheet with very many backtick runs", () => {
    const { content } = convert("` ".repeat(240_000), {
      mimeType: GOOGLE_DRIVE_MIME_TYPES.spreadsheet,
    })
    expect(content).toContain("```csv\n` `")
  })

  it.each([
    "![x](y) > ",
    "[![",
    "![",
    "![a]",
    "[a]",
    "[a]: b\n",
    "![](",
    "![a][",
    "![](a(b)",
    "[a](mailto:",
    "[",
    "`",
  ])(
    "reads a very long line of %j in a short time",
    (part) => {
      const start = performance.now()
      convert(part.repeat(1_000_000))
      // Quadratic work on this line takes hours.
      expect(performance.now() - start).toBeLessThan(10_000)
    },
    30_000,
  )

  it("says when a file is empty, very long, or too large to export", () => {
    expect(convert("").content).toContain("_This file has no text._")
    const long = convert("A line of text.\n".repeat(40_000)).content
    expect(long.length).toBeLessThan(501_000)
    expect(long).toContain("_The text is cut here")
    const tooLarge = convert(null).content
    expect(tooLarge).toContain("larger than the 10 MB that Google exports")
    expect(tooLarge).toContain(
      "https://docs.google.com/document/d/1AbcDEFghi01",
    )
  })
})

describe("withoutEmailAddresses", () => {
  it("keeps an SSH clone URL and a name with @", () => {
    const text = "git@github.com:acme/web.git and @robin and a@b"
    expect(withoutEmailAddresses(text)).toBe(text)
  })

  it("reads a long text with no spaces", () => {
    const text = "文".repeat(5_000_000)
    expect(withoutEmailAddresses(text)).toBe(text)
  })

  it("removes an address with letters that are not ASCII", () => {
    expect(withoutEmailAddresses("jörg@exämple.de")).toBe("[email removed]")
  })
})
