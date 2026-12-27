import { readFileSync } from "node:fs"

import { strToU8, zipSync } from "fflate"
import { describe, expect, it } from "vitest"

import { readClaudeArchive } from "./archive.js"
import type { ClaudeArtifact, ClaudeContent } from "./client.js"
import { claudeArtifactFile, claudeArtifactVersion } from "./converter.js"

const artifact: ClaudeArtifact = {
  id: "cart_01Plan",
  type: "code",
  name: "Rollout plan",
  organization: "a1b2c3d4-e5f6-4789-a012-3456789abcde",
  versionId: "1741803761-9f3a",
  updatedAt: "2026-03-12T18:22:41.123456Z",
}
const content = (mime: string, bytes: string | Uint8Array): ClaudeContent => ({
  mime,
  bytes: Buffer.from(bytes as string),
})
const render = async (
  body: ClaudeContent | null,
  over: Partial<ClaudeArtifact> = {},
) => (await claudeArtifactFile({ ...artifact, ...over }, body)).content
const html = (body: string) => render(content("text/html", body))

/** The files of a version, as the API reference describes the archive. */
const versionZip = (files: Record<string, string>) =>
  content(
    "application/zip",
    zipSync({
      ...Object.fromEntries(
        Object.entries(files).map(([path, text]) => [
          `cart_01Plan-1/files/${path}`,
          strToU8(text),
        ]),
      ),
      "cart_01Plan-1/files.json": strToU8("{}"),
    }),
  )

describe("claudeArtifactFile", () => {
  it("writes a page with its headings, tables, labels, captions, and alternative text", async () => {
    const file = await claudeArtifactFile(
      artifact,
      content(
        "text/html",
        `<!doctype html><html><head><title>x</title><style>h1{color:red}</style></head><body>
<h1>Rollout</h1><p>See <a href="https://github.com/acme/shop/pull/12?w=1">the pull request</a> and <a href="/local">the notes</a>.</p>
<h2>Regions</h2><table><tr><th>Region</th><th>Day</th></tr><tr><td>EU</td><td>1</td></tr></table>
<figure><img src="data:image/png;base64,QUJD" alt="Flow of traffic"><figcaption>Figure 1</figcaption></figure>
<svg viewBox="0 0 9 9"><style>.a{fill:red}</style><title>Topology</title><path d="M0 0"/><g><text x="1">Load <tspan>balancer</tspan></text><text>API &amp; queue</text></g></svg>
<script>const hidden = "<svg><text>not a label</text></svg>"</script>
<!-- internal comment --></body></html>`,
      ),
    )
    expect(file.path).toBe(
      "claude/artifacts/a1b2c3d4-e5f6-4789-a012-3456789abcde/cart_01Plan/rollout-plan.md",
    )
    expect(file.content).toBe(`---
source: "claude"
type: "artifact"
artifact_id: "cart_01Plan"
artifact_type: "code"
organization_id: "a1b2c3d4-e5f6-4789-a012-3456789abcde"
version: "1741803761-9f3a"
updated_at: "2026-03-12T18:22:41.123456Z"
---

# Rollout plan

- Kind: Page
- This page has scripts. Text or data that a script loads or draws is not in this file.
- Claude gives ctxpipe no link to an artifact and no name of its owner. To open it, search for the title in Claude.

# Rollout

See [the pull request](https://github.com/acme/shop/pull/12) and the notes.

## Regions

| Region | Day |
| ------ | --- |
| EU     | 1   |

\\[Image: Flow of traffic\\]

Figure 1

Topology

Load balancer

API \\& queue
`)
  })

  it.each([
    [
      "a script tag in a comment",
      "<p>A</p><!-- the <script> below draws it --><h2>Kept</h2><script>x</script><p>End</p>",
      "## Kept",
    ],
    [
      "the start of an end tag in a script",
      "<script>a = '</scripture><p>leak</p>'</script><h2>Kept</h2>",
      "## Kept",
    ],
    [
      "an SVG in an SVG",
      "<svg><svg><text>In</text></svg><text>Kept</text></svg>",
      "In\n\nKept",
    ],
    [
      "an SVG with no end",
      "<h2>Up</h2><svg><text>Kept</text>",
      "## Up\n\nKept",
    ],
    [
      "a data value with no quotes",
      "<img src=data:image/png;base64,QUJD alt=Kept>",
      "Image: Kept",
    ],
    [
      "text that looks like data",
      "<p>Scope 'data:read' (data: 5 ms)</p>",
      "Scope 'data:read' (data: 5 ms)",
    ],
  ])("reads a page with %s", async (_name, body, kept) => {
    const text = await html(body)
    expect(text).toContain(kept)
    expect(text).not.toMatch(/leak|QUJD|draws it/)
  })

  it("keeps Markdown, and makes its links and its HTML safe", async () => {
    const text = await render(
      content(
        "text/markdown",
        "## Steps\n\n1. Read [ADR 7](https://example.com/adr/7#x)\n2. Do **not** open [this](javascript:alert(1)) ![pixel](https://evil.example/p.png)\n\n<img src=x onerror=alert(1)>\n\n```sh\necho ok\n```\n",
      ),
    )
    expect(text).toContain(
      "## Steps\n\n1. Read [ADR 7](https://example.com/adr/7)\n2. Do **not** open this \\[Image: pixel\\]",
    )
    expect(text).toContain("&lt;img src=x onerror=alert(1)&gt;")
    expect(text).toContain("```sh\necho ok\n```")
    expect(text).not.toMatch(/javascript:|evil\.example/)
  })

  it("removes email addresses and credentials from the text, the title, and the file name", async () => {
    const file = await claudeArtifactFile(
      { ...artifact, name: "Plan of robin@example.com" },
      content("text/html", "<p>robin@example.com token=abc123secret</p>"),
    )
    expect(file.path + file.content).not.toMatch(/robin|abc123secret/)
  })

  it("reads each tab of a Doc from its Word files, and a Sheet from its Excel file", async () => {
    const sample = (name: string) =>
      new Uint8Array(
        readFileSync(
          new URL(
            `../../knowledge-plane/fixtures/convert/${name}`,
            import.meta.url,
          ),
        ),
      )
    const doc = await render(
      content(
        "application/zip",
        zipSync({
          "01-a.docx": sample("sample.docx"),
          "02-b.docx": sample("sample.docx"),
        }),
      ),
      { type: "claude_docs", versionId: null },
    )
    expect(doc).toContain("- Kind: Claude Doc\n")
    expect(doc).toContain("## Tab 1\n\n")
    expect(doc).toContain("## Tab 2\n\n")
    expect(doc).not.toContain("cannot read")
    const sheet = await render(
      content(
        "application/zip",
        zipSync({ "01-x.xlsx": sample("sample.xlsx") }),
      ),
      { type: "claude_sheets", versionId: null },
    )
    expect(sheet).toContain("- Kind: Claude Sheet\n")
    expect(sheet).toMatch(/^\|.*\|$/m)
  })

  it("reads the pages of a version with many files, and says what is not in the file", async () => {
    const text = await render(
      versionZip({
        "about.html": "<h2>About</h2>",
        "index.html": "<h2>Home</h2>",
        "notes/read me.md": "Notes text",
        "data/slides.json": "{}",
        "logo.png": "x",
      }),
    )
    expect(text.indexOf("## File index.html\n\n## Home")).toBeGreaterThan(0)
    expect(text.indexOf("## Home")).toBeLessThan(text.indexOf("## About"))
    expect(text).toContain("## File notes/read me.md\n\nNotes text")
    expect(text).toContain("The artifact has 2 more files")
  })

  it("reads each file of a version, and stops only when the text is full", async () => {
    const files = (count: number, text: string) =>
      versionZip(
        Object.fromEntries(
          Array.from({ length: count }, (_, i) => [`p${100 + i}.md`, text]),
        ),
      )
    const small = await render(files(60, "Short"))
    expect(small.match(/^## File /gm)).toHaveLength(60)
    const large = await render(files(20, "One line of text.\n".repeat(1_000)))
    expect(large).toMatch(/This file has the first \d+ of 20 pages\./)
  })

  it.each([
    ["no content", null],
    ["an unknown type", content("application/octet-stream", "secret bytes")],
    ["a damaged archive", content("application/zip", "PK not a zip")],
  ])("writes only the title for %s", async (_name, body) => {
    const text = await render(body)
    expect(text).toContain("ctxpipe cannot read the content of this artifact.")
    expect(text).not.toContain("secret bytes")
  })

  it("says when a page has no text", async () => {
    expect(await html("<body><div id=root></div></body>")).toContain(
      "ctxpipe found no text in this artifact.",
    )
  })

  it("cuts a very long text and says so", async () => {
    const text = await render(
      content("text/markdown", "One line of the text.\n".repeat(20_000)),
    )
    expect(text).toContain("The text is too long.")
    expect(text.length).toBeLessThan(160_000)
    expect(text.trimEnd().endsWith("One line of the text.")).toBe(true)
  })

  it.each([
    ["deep nesting", "<div>".repeat(300_000)],
    ["many open SVGs", "<svg>".repeat(300_000)],
    ["many open scripts", "<script ".repeat(300_000)],
    ["many open comments", "<!--".repeat(300_000)],
    ["one very long line", "x[".repeat(1_000_000)],
    ["many labels", `<svg>${"<text>a</text>".repeat(500_000)}</svg>`],
    ["many end tags", "<a>".repeat(200_000) + "</b>".repeat(200_000)],
    ["a long SVG with open tags", `<svg>${"<".repeat(1_000_000)}</svg>`],
  ])("ends in a bounded time for %s", async (_name, body) => {
    const start = Date.now()
    await html(body)
    expect(Date.now() - start).toBeLessThan(25_000)
  })

  it("gives a new version for each change that changes the file", () => {
    const version = claudeArtifactVersion(artifact)
    expect(claudeArtifactVersion({ ...artifact })).toBe(version)
    for (const change of [
      { name: "New name" },
      { versionId: "2" },
      { updatedAt: null },
    ])
      expect(claudeArtifactVersion({ ...artifact, ...change })).not.toBe(
        version,
      )
  })
})

describe("readClaudeArchive", () => {
  const all = () => true

  it("skips an entry with an unsafe path", () => {
    const zip = zipSync({
      "../up.md": strToU8("a"),
      "/abs.md": strToU8("a"),
      "a\\b.md": strToU8("a"),
      "a/../../b.md": strToU8("a"),
      "ok.md": strToU8("fine"),
    })
    expect(readClaudeArchive(zip, all)).toEqual([
      { path: "ok.md", bytes: Buffer.from("fine") },
    ])
  })

  it("refuses too many entries, and a file or a sum that is too large", () => {
    const empty = new Uint8Array()
    const many = Object.fromEntries(
      Array.from({ length: 5_001 }, (_, i) => [`f${i}`, empty]),
    )
    expect(readClaudeArchive(zipSync(many, { level: 0 }), all)).toBeNull()
    const large = new Uint8Array(16 * 1024 * 1024)
    expect(readClaudeArchive(zipSync({ a: large }), all)).toHaveLength(1)
    expect(
      readClaudeArchive(
        zipSync({ a: large, b: large, c: large, d: large, e: large }),
        all,
      ),
    ).toBeNull()
  })

  it("refuses a stored file that is larger than the archive states", () => {
    const zip = zipSync({ a: new Uint8Array(1_000) }, { level: 0 })
    const entry = Buffer.from(zip).lastIndexOf(
      Buffer.from("PK\x01\x02", "latin1"),
    )
    new DataView(zip.buffer, zip.byteOffset).setUint32(entry + 24, 0, true)
    expect(readClaudeArchive(zip, all)).toBeNull()
  })

  it("never unpacks more than the size that the archive states", () => {
    const zip = zipSync({ a: new Uint8Array(1024 * 1024) })
    const view = new DataView(zip.buffer, zip.byteOffset)
    // The central directory entry: the real size is at offset 24.
    const entry = Buffer.from(zip).lastIndexOf(
      Buffer.from("PK\x01\x02", "latin1"),
    )
    view.setUint32(entry + 24, 10, true)
    expect(readClaudeArchive(zip, all)?.[0]?.bytes).toHaveLength(10)
  })
})
