import { describe, expect, it } from "vitest"

import { parseSourceEntry, summarizeSourceScope } from "../sources-file.js"

const SITE =
  "acme.sharepoint.com,11111111-2222-4333-8444-00000000000a,11111111-2222-4333-8444-00000000000b"
const LIBRARY = "b!AcmeHandbookDocumentsLibrary"
const site = (over: Record<string, unknown> = {}) => ({
  id: SITE,
  name: "Handbook",
  pages: true,
  libraries: [{ id: LIBRARY, name: "Documents" }],
  ...over,
})
const entry = (scope: Record<string, unknown>) =>
  parseSourceEntry({
    id: "handbook",
    provider: "sharepoint",
    connection: "con_abc123",
    ...scope,
  })
const library = (over: Record<string, unknown>) =>
  site({ libraries: [{ id: LIBRARY, name: "Documents", ...over }] })

describe("SharePoint source scope", () => {
  it.each([
    ["pages and a library", site()],
    ["only pages", site({ libraries: [] })],
    [
      "one folder of a library",
      library({ folder: { id: "01SPECS00001", name: "Specs" } }),
    ],
  ])("accepts %s", (_name, value) => {
    expect(entry({ sites: [value] }).ok).toBe(true)
  })

  it.each([
    ["no site", []],
    ["nothing of a site", [site({ pages: false, libraries: [] })]],
    ["a site two times", [site(), site()]],
    // The ids are parts of a request path.
    [
      "another host",
      [site({ id: SITE.replace("sharepoint.com", "evil.com") })],
    ],
    ["a host with a path", [site({ id: `x/../${SITE}` })]],
    ["a site id with a path", [site({ id: `${SITE}/drives` })]],
    ["a personal OneDrive", [site({ id: SITE.replace("acme", "acme-my") })]],
    [
      "a name with an email address",
      [site({ name: "Robin robin@example.com" })],
    ],
    [
      "a name with an encoded email address",
      [library({ name: "robin%40example.com" })],
    ],
    ["a library id with a path", [library({ id: `${LIBRARY}/../root` })]],
    ["a short library id", [library({ id: "b!x" })]],
    [
      "a folder id with a path",
      [library({ folder: { id: "..", name: "Up" } })],
    ],
    ["an unknown field", [site({ token: "x" })]],
  ])("refuses %s", (_name, sites) => {
    expect(entry({ sites }).ok).toBe(false)
  })

  it("refuses a library two times", () => {
    const one = { id: LIBRARY, name: "Documents" }
    expect(entry({ sites: [site({ libraries: [one, one] })] })).toMatchObject({
      ok: false,
      detail: expect.stringContaining("List each document library one time"),
    })
  })

  it("says how many sites it has", () => {
    expect(summarizeSourceScope("sharepoint", { sites: [site()] })).toBe(
      "1 SharePoint site",
    )
  })
})
