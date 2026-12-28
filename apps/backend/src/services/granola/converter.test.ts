import { describe, expect, it } from "vitest"

import {
  granolaNoteFile,
  granolaNotePath,
  type GranolaNote,
} from "./converter.js"

const folder = { id: "fol_AAAAAAAAAAAAAA", name: "Product decisions" }
const note = (overrides: Partial<GranolaNote> = {}): GranolaNote => ({
  id: "not_00000000000001",
  title: "Checkout retry review",
  createdAt: "2026-10-20T15:30:00.000Z",
  updatedAt: "2026-10-20T16:45:00.000Z",
  url: "https://notes.granola.ai/d/f3e45e0f",
  attendees: ["Oat Benson", "raisin@example.com", " ", "Raisin Patel"],
  folderIds: [folder.id],
  summary: "### Decisions\n\n- Retry **three** times",
  links: [],
  ...overrides,
})
const content = (overrides: Partial<GranolaNote> = {}) =>
  String(granolaNoteFile(folder, note(overrides)).content)

describe("granolaNoteFile", () => {
  it("writes the summary with its date, folder, people and links", () => {
    expect(
      granolaNoteFile(
        folder,
        note({
          links: [
            {
              url: "https://linear.app/acme/issue/ENG-42/retry?tab=1",
              label: "ENG-42",
            },
            {
              url: "https://linear.app/acme/issue/ENG-42/retry",
              label: "Again",
            },
          ],
        }),
      ),
    ).toEqual({
      path: "granola/folders/fol_AAAAAAAAAAAAAA/2026-10-20-checkout-retry-review--not_00000000000001.md",
      content: `---
source: "granola"
granola_id: "not_00000000000001"
folder_id: "fol_AAAAAAAAAAAAAA"
url: "https://notes.granola.ai/d/f3e45e0f"
created_at: "2026-10-20T15:30:00.000Z"
updated_at: "2026-10-20T16:45:00.000Z"
---

# Checkout retry review

- Date: 2026-10-20
- Folder: Product decisions
- Attendees: Oat Benson, Raisin Patel

### Decisions

- Retry **three** times

## Links

- [ENG-42](https://linear.app/acme/issue/ENG-42/retry)
`,
    })
  })

  it("writes a note with no title and no summary", () => {
    const file = granolaNoteFile(folder, note({ title: null, summary: "" }))
    expect(file.path).toContain("/2026-10-20-untitled-note--not_")
    expect(file.content).toContain("# Untitled note\n")
  })

  it("leaves out the links that join a call, and unsafe links", () => {
    const text = content({
      links: [
        "https://acme.zoom.us/j/99999?pwd=secret",
        "https://meet.google.com/abc-defg-hij",
        "https://teams.microsoft.com/l/meetup-join/1",
        "http://example.com/plain",
        "data:text/html,x",
        "mailto:oat@example.com",
        "https://example.com/u/oat%40example.com",
      ].map((url) => ({ url, label: "A link" })),
    })
    expect(text).not.toContain("## Links")
    expect(text).not.toMatch(/zoom|meet\.google|teams\.microsoft|data:|@/)
  })

  it("leaves out the links that join a call in each text", () => {
    const joins = [
      "https://meet.google.com/abc-defg-hij",
      "https://acme.zoom.us/j/99999",
      "teams.microsoft.com/l/meetup-join/1",
      "https://whereby.com/meetup-join",
      "https://gotomeet.me/meetup-join",
      "https://tel.meet/abc-defg-hij?pin=123",
      "https://8x8.vc/meetup-join",
      "https://app.goto.com/meeting/99999",
      "https://g.co/meet/abc-defg-hij",
      "https://teams.cloud.microsoft/l/meetup-join/1",
    ]
    for (const join of joins) {
      const file = granolaNoteFile(
        { ...folder, name: `Folder ${join}` },
        note({
          title: `Weekly ${join}`,
          summary: `[Join](${join}) or [${join}](${join}), <${join}>, ${join}.\n\n[1]: ${join}\n\nAgreed: ship it.`,
          links: [
            { url: "https://example.com/doc", label: `Doc ${join}` },
            { url: join, label: "Call" },
          ],
        }),
      )
      const text = `${file.path}\n${file.content}`
      expect(text).not.toMatch(
        /abc-defg-hij|99999|meetup-join|zoom|google|microsoft|whereby|goto|g\.co/,
      )
      expect(text).toContain("Join or")
      expect(text).not.toContain("[Call]")
      expect(text).toContain("Agreed: ship it.")
    }
    // The name of a call tool, with no address, is normal text.
    expect(content({ summary: "Move from zoom.us to Meet." })).toContain(
      "Move from zoom.us to Meet.",
    )
  })

  it("removes email addresses, phone numbers, and credentials from the summary", () => {
    const text = content({
      title: "Call with oat@example.com",
      summary:
        "Mail oat@example.com or call +61 400 000 000.\n\n[Report](https://example.com/r?token=s3cret) and [file](https://user:pw@example.com/f)",
    })
    expect(text).not.toMatch(/oat@|400 000|s3cret|user:pw/)
    expect(text).toContain("[Report](https://example.com/r)")
    // The file name must not hold the address either.
    expect(
      granolaNotePath(folder.id, note({ title: "oat@example.com" })),
    ).not.toContain("oat")
    const encoded = granolaNoteFile(
      folder,
      note({ title: "Call with oat%40example%2Ecom" }),
    )
    expect(`${encoded.path}\n${encoded.content}`).not.toMatch(/oat|example-com/)
  })

  it("keeps an image as text, and makes HTML inert", () => {
    const text = content({
      summary:
        '![A chart](https://files.example.com/signed?x=1)\n\n<script>alert(1)</script>\n\n<img src="https://example.com/x.png">',
    })
    expect(text).toContain("[Image: A chart")
    expect(text).not.toMatch(/files\.example\.com|<script|<img/)
  })

  it("cuts a very long summary at a line end, in a short time", () => {
    const started = performance.now()
    const text = content({ summary: "[a\n![b\n".repeat(100_000) })
    expect(performance.now() - started).toBeLessThan(5_000)
    expect(text.length).toBeLessThan(400_000)
    expect(text).toContain("The rest of this summary is in Granola.")
  })

  it("keeps each person and link, and says when a very long list is cut", () => {
    const list = (length: number) => ({
      attendees: Array.from({ length }, (_, n) => `Person ${n}`),
      links: Array.from({ length }, (_, n) => ({
        url: `https://example.com/${n}`,
        label: `Doc ${n}`,
      })),
    })
    const text = content(list(300))
    expect(text).toContain("Person 299")
    expect(text).toContain("- [Doc 299](https://example.com/299)")
    expect(text).not.toContain("The rest is in Granola.")
    const cut = content(list(20_000))
    expect(cut.length).toBeLessThan(250_000)
    expect(cut.match(/The rest is in Granola\./g)).toHaveLength(2)
  })

  it("cuts a very long summary of one line between two words", () => {
    const text = content({
      summary: `Decided: ship it. ${"word ".repeat(30_000)}`,
    })
    expect(text).toContain("Decided: ship it.")
    expect(text).toContain("The rest of this summary is in Granola.")
    expect(text).not.toMatch(/\bwor?\b/)
    expect(text.length).toBeLessThan(110_000)
  })

  it.each([
    [
      "Chinese text",
      "\u6c7a\u5b9a\u4e8b\u9805".repeat(30_000),
      "\u6c7a\u5b9a\u4e8b\u9805",
    ],
    ["emoji", "\u{1F600}".repeat(60_000), "\u{1F600}"],
    ["one long word", "x".repeat(100_010), "xxxx"],
    ["a cut email", `${"x/".repeat(49_994)}oat@example.com`, "x/"],
    ["a cut login", `${"x/".repeat(49_993)}https://oat:pw@example.com`, "x/"],
    ["a cut phone number", `${"x/".repeat(49_996)}+61400000000`, "x/"],
  ])("cuts a very long summary with no space: %s", (_name, summary, kept) => {
    const started = performance.now()
    const text = content({ summary })
    expect(performance.now() - started).toBeLessThan(5_000)
    expect(text).toContain(kept.repeat(20))
    expect(text).toContain("The rest of this summary is in Granola.")
    expect(text).not.toMatch(/oat|pw|614/)
    expect(text.isWellFormed()).toBe(true)
  })

  it("does not let a title or a folder name add front matter or a heading", () => {
    const file = granolaNoteFile(
      { ...folder, name: "A\n## B" },
      note({ title: "One\n---\n# Two [x](https://example.com)" }),
    )
    const lines = String(file.content).split("\n")
    expect(lines.filter((text) => text === "---")).toHaveLength(2)
    expect(lines.filter((text) => /^#{1,2} /.test(text))).toHaveLength(1)
  })
})
