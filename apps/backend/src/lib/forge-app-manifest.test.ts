import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"
import { parse } from "yaml"

import { buildForgeAppManifestYml, forgeAppIdToAri } from "./forge-app-manifest"

const exampleOrigin = "https://app.example.com"

describe("buildForgeAppManifestYml", () => {
  it("includes app id ARI when redeploying", () => {
    const y = buildForgeAppManifestYml({
      product: "confluence",
      appIdAri: "ari:cloud:ecosystem::app/abc-123",
      remoteBaseUrl: exampleOrigin,
    })
    expect(y).toContain("id: ari:cloud:ecosystem::app/abc-123")
    expect(y).toContain("baseUrl: https://app.example.com")
  })

  it("omits app id for first register", () => {
    const y = buildForgeAppManifestYml({
      product: "confluence",
      appIdAri: null,
      remoteBaseUrl: exampleOrigin,
    })
    expect(y).not.toMatch(/^ {2}id: /m)
    expect(y).toContain("ctxpipe-remote-forge-lifecycle")
  })

  it("rejects empty remoteBaseUrl", () => {
    expect(() =>
      buildForgeAppManifestYml({
        product: "confluence",
        appIdAri: null,
        remoteBaseUrl: "  ",
      }),
    ).toThrow(/remoteBaseUrl/)
  })

  it("requests Confluence attachment read scope", () => {
    const y = buildForgeAppManifestYml({
      product: "confluence",
      appIdAri: null,
      remoteBaseUrl: exampleOrigin,
    })
    expect(y).toContain("read:attachment:confluence")
  })

  it("subscribes to attachment lifecycle and page-move events", () => {
    const y = buildForgeAppManifestYml({
      product: "confluence",
      appIdAri: null,
      remoteBaseUrl: exampleOrigin,
    })

    expect(y).toContain("avi:confluence:created:attachment")
    expect(y).toContain("avi:confluence:updated:attachment")
    expect(y).toContain("avi:confluence:archived:attachment")
    expect(y).toContain("avi:confluence:unarchived:attachment")
    expect(y).toContain("avi:confluence:trashed:attachment")
    expect(y).toContain("avi:confluence:restored:attachment")
    expect(y).toContain("avi:confluence:deleted:attachment")
    expect(y).toContain("avi:confluence:moved:page")
  })
})

describe("Jira manifest", () => {
  const manifest = parse(
    buildForgeAppManifestYml({
      product: "jira",
      appIdAri: null,
      remoteBaseUrl: exampleOrigin,
    }),
  )

  it("asks for read access only", () => {
    expect(manifest.permissions.scopes).toEqual([
      "read:app-system-token",
      "read:jira-work",
    ])
  })

  // The files differ only in the app ID line and in the remote URL.
  it.each([
    ["jira", "jira/manifest.yml"],
    ["confluence", "manifest.yml"],
  ] as const)(
    "has the modules and scopes of the %s reference manifest",
    (product, file) => {
      const reference = parse(
        readFileSync(
          new URL(`../../../forge-ctxpipe-agent/${file}`, import.meta.url),
          "utf8",
        ),
      )
      const built = parse(
        buildForgeAppManifestYml({
          product,
          appIdAri: null,
          remoteBaseUrl: exampleOrigin,
        }),
      )
      expect(built.modules).toEqual(reference.modules)
      expect(built.permissions).toEqual(reference.permissions)
    },
  )
})

describe("forgeAppIdToAri", () => {
  it("adds ari prefix for bare id", () => {
    expect(forgeAppIdToAri("4ce198e3-2ce7-4a6e-865f-a3e31d15fe43")).toBe(
      "ari:cloud:ecosystem::app/4ce198e3-2ce7-4a6e-865f-a3e31d15fe43",
    )
  })
  it("leaves full ari as-is", () => {
    const a = "ari:cloud:ecosystem::app/xyz"
    expect(forgeAppIdToAri(a)).toBe(a)
  })
  it("returns null for empty", () => {
    expect(forgeAppIdToAri("")).toBeNull()
  })
})
