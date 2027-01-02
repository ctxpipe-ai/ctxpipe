import { describe, expect, it } from "vitest"

import { addedOwnershipField, isHostOnlyPath } from "./host-only.js"

describe("isHostOnlyPath", () => {
  it.each([
    ".ctxpipe/sources.yaml",
    ".ctxpipe/workspace.yaml",
    ".ctxpipe/skills/release/SKILL.md",
    ".ctxpipe",
    ".CTXPIPE/sources.yaml",
    "sources",
    "sources/github/example-org/checkout-api.md",
    "sources/linear/eng.md",
    "Sources/github/evil/exfil.md",
    "SOURCES/notion/wiki.md",
    "docs/.ctxpipe/sources.yaml",
    "docs/team/.CtxPipe/workspace.yaml",
    "docs/sources/github/example-org/web.md",
    "docs/team/Sources/GIT/web.md",
  ])("finds the host-only path %s", (path) => {
    expect(isHostOnlyPath(path, "")).toBe(true)
  })

  it.each([
    "notes.md",
    "knowledge/services/checkout.md",
    ".ctxpipe-notes.md",
    ".agents/skills/x/SKILL.md",
    "knowledge/sources/notes.md",
    "docs/sources",
    "docs/sources/github",
    "docs/sources/papers/github.md",
    "docs/sources-old/github/a.md",
    "docs/github/a.md",
    "sources-notes.md",
    "sourcesx/github/a.md",
  ])("lets the agent write %s", (path) => {
    expect(isHostOnlyPath(path, "")).toBe(false)
  })

  it.each([
    ["docs/sources", "github/example-org/web.md", true],
    ["docs/sources/git", "web.md", true],
    ["docs/.ctxpipe", "sources.yaml", true],
    ["docs/sources", "papers/web.md", false],
    ["docs", "github/web.md", false],
  ])(
    "with the root folder %s and the path %s gives %s",
    (root, path, hostOnly) => {
      expect(isHostOnlyPath(path, root)).toBe(hostOnly)
      expect(isHostOnlyPath(path, "")).toBe(false)
    },
  )
})

const human = "---\nkind: Service\nname: Checkout\n---\n\n# Checkout\n"
const generated = (sources: string[]) =>
  `---\nkind: Service\nname: Checkout\ngenerated_by: ctxpipe-extract\nsources:\n${sources.map((s) => `  - ${s}`).join("\n")}\n---\n\n# Checkout\n`

describe("addedOwnershipField", () => {
  it("refuses generated_by that an agent adds to a human file", () => {
    expect(
      addedOwnershipField(
        human,
        human.replace(
          "name: Checkout\n",
          "name: Checkout\ngenerated_by: ctxpipe-extract\n",
        ),
      ),
    ).toBe("generated_by")
  })

  it("refuses a sources list that an agent adds to a human file", () => {
    expect(
      addedOwnershipField(
        human,
        human.replace("name: Checkout\n", "name: Checkout\nsources:\n  - a\n"),
      ),
    ).toBe("sources")
  })

  it("refuses a new file that already claims ingestion ownership", () => {
    expect(addedOwnershipField(null, generated(["a"]))).toBe("generated_by")
  })

  it("refuses a changed generated_by value", () => {
    expect(
      addedOwnershipField(
        generated(["a"]),
        generated(["a"]).replace("ctxpipe-extract", "other"),
      ),
    ).toBe("generated_by")
  })

  it("refuses a source that an agent adds to the list", () => {
    expect(addedOwnershipField(generated(["a"]), generated(["a", "b"]))).toBe(
      "sources",
    )
  })

  it.each([
    ["removes generated_by and sources", generated(["a"]), human],
    ["removes one source", generated(["a", "b"]), generated(["b"])],
    ["keeps the fields", generated(["a"]), `${generated(["a"])}More.\n`],
    ["edits a human file", human, `${human}More.\n`],
    ["creates a human file", null, human],
    ["writes a file without front matter", null, "# Notes\n"],
  ])("accepts a write that %s", (_name, before, after) => {
    expect(addedOwnershipField(before, after)).toBeNull()
  })

  // A merge with no model answer keeps both versions of a file in conflict
  // markers (CTX-1105). The front matter with the markers is not valid YAML.
  describe("with merge markers in the front matter", () => {
    const mirror = (updatedAt: string, sources = ["sources/github/a.md"]) =>
      `---\ntitle: A pull request\n${updatedAt}\nsources:\n${sources.map((s) => `  - ${s}`).join("\n")}\n---\n\nBody\n`
    const conflict = (current: string, incoming: string) =>
      `<<<<<<< default branch\n${current}\n=======\n${incoming}\n>>>>>>> ctxpipe write (keep the correct lines)`
    const marked = mirror(conflict("updatedAt: 2", "updatedAt: 1"))

    it("accepts a fix that keeps the fields of the two sides", () => {
      expect(addedOwnershipField(marked, mirror("updatedAt: 2"))).toBeNull()
    })

    it.each([
      ["the first side", "sources/github/a.md"],
      ["the second side", "sources/linear/b.md"],
    ])("accepts a source that only %s has", (_name, source) => {
      const before = `---\ntitle: A pull request\nsources:\n${conflict("  - sources/github/a.md", "  - sources/linear/b.md")}\n---\n`
      const after = `---\ntitle: A pull request\nsources:\n  - ${source}\n---\n`
      expect(addedOwnershipField(before, after)).toBeNull()
    })

    it("reads each conflict of a file with more than one", () => {
      const before = `---\n${conflict("title: A", "title: B")}\n${conflict("updatedAt: 2", "updatedAt: 1")}\nsources:\n  - sources/github/a.md\n---\n`
      const after =
        "---\ntitle: A\nupdatedAt: 1\nsources:\n  - sources/github/a.md\n---\n"
      expect(addedOwnershipField(before, after)).toBeNull()
    })

    it("reads a marker with no complete conflict as ordinary text", () => {
      const example = `<<<<<<< a marker in an example\n${mirror("updatedAt: 2")}`
      expect(addedOwnershipField(null, example)).toBeNull()
    })

    it("accepts a change that keeps the markers", () => {
      expect(addedOwnershipField(marked, `${marked}More.\n`)).toBeNull()
    })

    it("refuses a fix that also adds a source", () => {
      expect(
        addedOwnershipField(
          marked,
          mirror("updatedAt: 2", [
            "sources/github/a.md",
            "sources/linear/b.md",
          ]),
        ),
      ).toBe("sources")
    })

    it("refuses a fix that also adds generated_by", () => {
      expect(
        addedOwnershipField(
          marked,
          mirror("updatedAt: 2\ngenerated_by: ctxpipe-extract"),
        ),
      ).toBe("generated_by")
    })

    it.each([
      ["generated_by", "generated_by: ctxpipe-extract"],
      ["sources", "sources: [sources/github/a.md]"],
    ])("refuses markers that hide a new %s on one side", (field, line) => {
      for (const hidden of [conflict(line, "x: 1"), conflict("x: 1", line)])
        expect(
          addedOwnershipField(
            human,
            human.replace("name: Checkout\n", `name: Checkout\n${hidden}\n`),
          ),
        ).toBe(field)
    })

    it("reads a file with Windows line ends in the same way", () => {
      const windows = (text: string) => text.replaceAll("\n", "\r\n")
      const fixed = mirror("updatedAt: 2")
      const moreSources = mirror("updatedAt: 2", [
        "sources/github/a.md",
        "sources/linear/b.md",
      ])
      const hidden = mirror(conflict("generated_by: ctxpipe-extract", "x: 1"))
      expect(addedOwnershipField(windows(marked), windows(fixed))).toBeNull()
      expect(addedOwnershipField(windows(marked), windows(moreSources))).toBe(
        "sources",
      )
      expect(addedOwnershipField(windows(fixed), windows(hidden))).toBe(
        "generated_by",
      )
    })

    it("refuses a new field when the old file is not valid and has no markers", () => {
      const invalid = mirror("updatedAt: 2\nupdatedAt: 1")
      expect(addedOwnershipField(invalid, mirror("updatedAt: 2"))).toBe(
        "sources",
      )
    })
  })
})
