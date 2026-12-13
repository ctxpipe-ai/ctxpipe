import { describe, expect, it } from "vitest"

import { ingestChanges } from "./ingest-since.js"

/*
 * What changed since the base of a push run (CTX-2110, CTX-1101). The
 * practice documents come from the real `documentClass` of the
 * instruction-areas skill.
 */

const root = (path: string, more: Partial<{ manifests: string[] }> = {}) => ({
  path,
  manifests: more.manifests ?? [`${path}/package.json`],
  evidence: [],
})
const ROOTS = [root("."), root("apps/api"), root("apps/api/worker")]
const base = (
  more: Partial<{ partialRoots: string[]; partialSkills: string[] }> = {},
) => ({
  roots: new Set(ROOTS.map((r) => r.path)),
  partialRoots: new Set(more.partialRoots ?? []),
  partialSkills: new Set(more.partialSkills ?? []),
})

describe("ingestChanges", () => {
  it("gives a changed path to the deepest root that holds it", () => {
    expect(
      ingestChanges({
        roots: ROOTS,
        paths: ["apps/api/worker/src/job.ts"],
        base: base(),
      }),
    ).toEqual({
      unchangedRoots: [".", "apps/api"],
      instructionsChanged: false,
    })
    expect(
      ingestChanges({ roots: ROOTS, paths: ["tools/lint.sh"], base: base() })
        .unchangedRoots,
    ).toEqual(["apps/api", "apps/api/worker"])
  })

  it("changes a root when its manifest or evidence outside its folder changed", () => {
    const roots = [
      {
        path: "apps/api",
        manifests: ["apps/api/go.mod"],
        evidence: ["go.work"],
      },
      root("apps/web"),
    ]
    expect(
      ingestChanges({
        roots,
        paths: ["go.work"],
        base: { ...base(), roots: new Set(["apps/api", "apps/web"]) },
      }).unchangedRoots,
    ).toEqual(["apps/web"])
  })

  it("runs a root that was not a root of the base run, or whose step failed there", () => {
    expect(
      ingestChanges({
        roots: ROOTS,
        paths: [],
        base: { ...base(), roots: new Set([".", "apps/api"]) },
      }),
    ).toEqual({
      unchangedRoots: [".", "apps/api"],
      // The README of the new root is a practice document.
      instructionsChanged: true,
    })
    expect(
      ingestChanges({
        roots: ROOTS,
        paths: [],
        base: base({ partialRoots: ["apps/api"] }),
      }).unchangedRoots,
    ).toEqual([".", "apps/api/worker"])
  })

  it("changes the instructions for a practice document, also a deleted one, and for a failed instruction-areas step", () => {
    const changed = (paths: string[], partialSkills: string[] = []) =>
      ingestChanges({ roots: ROOTS, paths, base: base({ partialSkills }) })
        .instructionsChanged
    expect(changed(["AGENTS.md"])).toBe(true)
    expect(changed([".cursor/rules/testing.mdc"])).toBe(true)
    expect(changed(["apps/api/README.md"])).toBe(true)
    expect(changed(["docs/adr/0007-queues.md"])).toBe(true)
    // A README of a folder that is not a root, and code, are no documents.
    expect(changed(["apps/api/src/README.md", "apps/api/src/app.ts"])).toBe(
      false,
    )
    expect(changed([], ["instruction-areas"])).toBe(true)
    // A root of the base that this run removed, with its README.
    expect(
      ingestChanges({
        roots: ROOTS,
        paths: ["apps/old/README.md", "apps/old/package.json"],
        base: { ...base(), roots: new Set([...base().roots, "apps/old"]) },
      }).instructionsChanged,
    ).toBe(true)
    expect(changed([], ["datasources-infra"])).toBe(false)
  })
})
