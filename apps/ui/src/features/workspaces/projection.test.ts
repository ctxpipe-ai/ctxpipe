import { describe, expect, it } from "vitest"

import {
  workspaceHydrateInFlight,
  workspaceHydrateView,
  workspacePollMs,
  workspacePrepareNeedsPoll,
  workspaceProjectionReady,
  writeAccessPollMs,
} from "./projection"

const loaded = {
  hydrateStatus: "ready",
  desiredSha: "aaa",
  activeProjectionSha: "aaa",
  hydrateError: null,
  writeStatus: "writable",
  readOnlyReason: null,
  conversationWritable: true,
}
const blocked = {
  writeStatus: "read_only",
  readOnlyReason: "No access.",
  conversationWritable: false,
}
const checking = {
  writeStatus: "unknown",
  readOnlyReason: null,
  conversationWritable: false,
}
const filesFailed = {
  hydrateStatus: "failed",
  hydrateError: "No access.",
}

const lostRepository = {
  id: "lnk_1",
  workspaceId: "ws_1",
  gitUrl: "https://github.com/acme/app",
  desiredRef: null,
  desiredSha: "aaa",
  indexedSha: null,
  createdAt: "2026-10-01T10:00:00.000Z",
  indexingStatus: "failed" as const,
  indexingError:
    "ctxpipe has no access to this repository. Connect GitHub to this Workspace, then retry.",
}

describe("workspacePollMs", () => {
  it.each([
    ["stops when the files are loaded and writes work", {}, false],
    [
      "stops when conversations open pull requests",
      { ...blocked, conversationWritable: true },
      false,
    ],
    ["is slow while something blocks writes", blocked, 30_000],
    [
      "is slow after a failed check",
      { ...checking, readOnlyReason: "GitHub returned an error." },
      30_000,
    ],
    ["is fast while a check runs", checking, 2000],
    [
      "is fast while a check runs and no files ever loaded",
      { ...checking, ...filesFailed, activeProjectionSha: null },
      2000,
    ],
    ["is slow while access is back but the files failed", filesFailed, 30_000],
    [
      "is slow while a linked repository has no access",
      { linkedRepositories: [lostRepository] },
      30_000,
    ],
    [
      "is slow while a skipped file waits for a fix in Git",
      { skippedFiles: [{ path: "a.md", reason: "malformed" as const }] },
      30_000,
    ],
    [
      "stops when no one can fix the skipped files",
      {
        skippedFiles: [
          {
            path: "a.md",
            reason: "malformed" as const,
            source: "legacy-overlay" as const,
          },
          { path: "b.md", reason: "duplicate_repository" as const },
        ],
      },
      false,
    ],
    [
      "stops when a linked repository failed for another cause",
      {
        linkedRepositories: [
          { ...lostRepository, indexingError: "The parser stopped." },
        ],
      },
      false,
    ],
    [
      "is fast while the files load",
      { ...blocked, hydrateStatus: "pending", desiredSha: "bbb" },
      2000,
    ],
  ])("%s", (_name, state, expected) => {
    expect(workspacePollMs({ ...loaded, ...state }, { stalled: false })).toBe(
      expected,
    )
  })

  it("is slow when a check takes too long", () => {
    expect(workspacePollMs({ ...loaded, ...checking }, { stalled: true })).toBe(
      30_000,
    )
  })
})

describe("writeAccessPollMs", () => {
  it("does not wait for the files", () => {
    expect(
      writeAccessPollMs({ ...loaded, ...filesFailed }, { stalled: false }),
    ).toBe(false)
  })
})

describe("workspaceProjectionReady", () => {
  it("is ready once a projection SHA exists", () => {
    expect(workspaceProjectionReady({ activeProjectionSha: null })).toBe(false)
    expect(workspaceProjectionReady({ activeProjectionSha: "abc" })).toBe(true)
  })
})

describe("workspaceHydrateView", () => {
  it("is waiting for a tip while pending with no desired SHA", () => {
    expect(
      workspaceHydrateView({
        hydrateStatus: "pending",
        desiredSha: null,
        hydrateError: null,
      }),
    ).toBe("waiting_for_tip")
    expect(
      workspaceHydrateInFlight({
        hydrateStatus: "pending",
        desiredSha: null,
        hydrateError: null,
      }),
    ).toBe(true)
  })

  it("is hydrating when a desired SHA is not the active projection", () => {
    expect(
      workspaceHydrateView({
        hydrateStatus: "pending",
        desiredSha: "abc123def456",
        activeProjectionSha: null,
        hydrateError: null,
      }),
    ).toBe("hydrating")
    expect(
      workspaceHydrateInFlight({
        hydrateStatus: "pending",
        desiredSha: "bbb",
        activeProjectionSha: "aaa",
      }),
    ).toBe(true)
    expect(
      workspaceHydrateView({
        hydrateStatus: "ready",
        desiredSha: "bbb",
        activeProjectionSha: "aaa",
        hydrateError: null,
      }),
    ).toBe("hydrating")
  })

  it("is failed when pending still carries a hydrateError", () => {
    expect(
      workspaceHydrateView({
        hydrateStatus: "pending",
        desiredSha: "87797371c413",
        activeProjectionSha: null,
        hydrateError:
          "Could not resolve the git tip for this workspace repository.",
      }),
    ).toBe("failed")
    expect(
      workspacePrepareNeedsPoll({
        hydrateStatus: "pending",
        desiredSha: "87797371c413",
        activeProjectionSha: null,
        hydrateError:
          "Could not resolve the git tip for this workspace repository.",
      }),
    ).toBe(false)
  })

  it("is failed when hydrateStatus is failed", () => {
    expect(
      workspaceHydrateView({
        hydrateStatus: "failed",
        desiredSha: null,
        hydrateError: "getLogger: no logger in context.",
      }),
    ).toBe("failed")
    expect(
      workspaceHydrateInFlight({
        hydrateStatus: "failed",
        desiredSha: null,
        hydrateError: "getLogger: no logger in context.",
      }),
    ).toBe(false)
  })

  it("is ready when status is ready and SHAs match", () => {
    expect(
      workspaceHydrateView({
        hydrateStatus: "ready",
        desiredSha: "aaa",
        activeProjectionSha: "aaa",
        hydrateError: null,
      }),
    ).toBe("ready")
    expect(
      workspaceHydrateInFlight({
        hydrateStatus: "ready",
        desiredSha: "aaa",
        activeProjectionSha: "aaa",
      }),
    ).toBe(false)
  })
})

describe("workspacePrepareNeedsPoll", () => {
  it("keeps polling until export-backed chat is ready, except a failed prepare", () => {
    expect(
      workspacePrepareNeedsPoll({
        hydrateStatus: "ready",
        desiredSha: "aaa",
        activeProjectionSha: "aaa",
      }),
    ).toBe(false)
    expect(
      workspacePrepareNeedsPoll({
        hydrateStatus: "failed",
        desiredSha: "aaa",
        activeProjectionSha: null,
      }),
    ).toBe(false)
    expect(
      workspacePrepareNeedsPoll({
        hydrateStatus: "ready",
        desiredSha: "aaa",
        activeProjectionSha: "aaa",
        writeStatus: "read_only",
      }),
    ).toBe(false)
    expect(
      workspacePrepareNeedsPoll({
        hydrateStatus: "failed",
        desiredSha: "bbb",
        activeProjectionSha: "aaa",
      }),
    ).toBe(false)
  })

  it("keeps polling a ready Workspace while write access is still unknown", () => {
    expect(
      workspacePrepareNeedsPoll({
        hydrateStatus: "ready",
        desiredSha: "aaa",
        activeProjectionSha: "aaa",
        writeStatus: "unknown",
      }),
    ).toBe(true)
    expect(
      workspacePrepareNeedsPoll({
        hydrateStatus: "ready",
        desiredSha: "aaa",
        activeProjectionSha: "aaa",
        writeStatus: "writable",
      }),
    ).toBe(false)
  })
})

describe("workspacePrepareNeedsPoll graph phase", () => {
  const ready = {
    hydrateStatus: "ready",
    desiredSha: "aaa",
    activeProjectionSha: "aaa",
    hydrateError: null,
  }

  it("keeps polling after ready while the graph phase is pending", () => {
    expect(
      workspacePrepareNeedsPoll({
        ...ready,
        hydratePhases: { graph: { kind: "pending" } },
      }),
    ).toBe(true)
  })

  it("stops polling once the graph phase is ready", () => {
    expect(
      workspacePrepareNeedsPoll({
        ...ready,
        hydratePhases: { graph: { kind: "ready" } },
      }),
    ).toBe(false)
  })
})
