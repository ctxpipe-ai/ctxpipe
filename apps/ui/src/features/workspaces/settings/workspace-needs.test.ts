import { describe, expect, it } from "vitest"

import type {
  PendingSourceChange,
  WorkspaceSource,
} from "@/features/workspace-sources/queries"
import { workspaceSourceFixture } from "@/mocks/workspace-sources-handlers"
import { upgradeItemFixture } from "@/mocks/workspace-upgrades-handlers"

import type { WorkspaceDetail } from "../types"
import {
  docsWorkspaceDetail,
  legacyOverlaySkippedFile,
} from "../workspace-fixtures"
import { workspaceNeeds } from "./workspace-needs"

const lostAccess: WorkspaceDetail = {
  ...docsWorkspaceDetail,
  writeStatus: "read_only",
  readOnlyReason: "The GitHub App has no access to this repository.",
  writeAccessFix: "github_access",
}

const githubSource = (
  repository: string,
  overrides: Partial<WorkspaceSource> = {},
) =>
  workspaceSourceFixture({
    path: `sources/github/${repository}.md`,
    provider: "github",
    connectionId: "con_1",
    scope: { repository },
    scopeSummary: repository,
    status: "out_of_access",
    statusDetail: `ctxpipe has no access to these repositories: ${repository}.`,
    ...overrides,
  })

const blockedUpgrade = upgradeItemFixture({
  status: "blocked",
  blockedReason: "write_access",
})

const change: PendingSourceChange = {
  path: "sources/linear/support.md",
  provider: "linear",
  action: "add",
  pullRequestUrl: "https://github.com/acme/docs/pull/31",
  createdAt: "2026-10-27T09:10:00.000Z",
}

const needs = (input: {
  workspace?: WorkspaceDetail
  writeAccess?: Parameters<typeof workspaceNeeds>[0]["writeAccess"]
  upgrades?: Parameters<typeof workspaceNeeds>[0]["upgrades"]
  sources?: WorkspaceSource[]
  pendingChanges?: PendingSourceChange[]
  fileError?: string
  failedReads?: ("upgrades" | "sources")[]
}) =>
  workspaceNeeds({
    workspace: input.workspace ?? docsWorkspaceDetail,
    writeAccess: input.writeAccess ?? "ok",
    upgrades: input.upgrades ?? [],
    sources: {
      items: input.sources ?? [],
      pendingChanges: input.pendingChanges ?? [],
      fileError: input.fileError ?? null,
    },
    failedReads: input.failedReads ?? [],
  })

describe("workspaceNeeds", () => {
  it("is empty when nothing needs the user", () => {
    expect(needs({ sources: [githubSource("acme/app", { status: "ok" })] })) //
      .toEqual([])
  })

  it("shows one item for one lost GitHub access that stops several parts", () => {
    expect(
      needs({
        workspace: { ...lostAccess, hydrateStatus: "failed" },
        writeAccess: "blocked",
        upgrades: [
          blockedUpgrade,
          upgradeItemFixture({
            key: "reingest-3",
            kind: "reingest",
            status: "blocked",
            blockedReason: "write_access",
          }),
        ],
        sources: [githubSource("acme/app"), githubSource("acme/web")],
      }),
    ).toEqual([
      {
        kind: "write_access",
        repositories: ["acme/app", "acme/web"],
        stops: [
          "the knowledge graph",
          "the format upgrade",
          "the re-ingestion",
        ],
      },
    ])
  })

  it("keeps a source of another connection apart, because its fix is on another account", () => {
    expect(
      needs({
        workspace: lostAccess,
        writeAccess: "blocked",
        sources: [githubSource("other/app", { connectionId: "con_2" })],
      }).map((need) => need.kind),
    ).toEqual(["write_access", "source_access"])
  })

  it("shows a repository that the index could not read, one time", () => {
    const [linked] = docsWorkspaceDetail.linkedRepositories
    if (!linked) throw new Error("The fixture has no linked repository")
    const workspace: WorkspaceDetail = {
      ...docsWorkspaceDetail,
      linkedRepositories: [
        {
          ...linked,
          gitUrl: "https://github.com/acme/app",
          indexingStatus: "failed",
          indexingError:
            "ctxpipe has no access to this repository. Add the repository to the GitHub App installation, or reconnect GitHub, then refresh.",
        },
      ],
    }
    const item = {
      kind: "source_access",
      connectionId: "con_1",
      repositories: ["acme/app"],
      stops: [],
    }
    for (const status of ["ok", "out_of_access"] as const)
      expect(
        needs({ workspace, sources: [githubSource("acme/app", { status })] }),
      ).toEqual([item])
    expect(needs({ workspace })).toEqual([
      { ...item, connectionId: workspace.githubConnectionId },
    ])
  })

  it("puts a re-ingestion that failed on the access under the lost access", () => {
    const failed = upgradeItemFixture({
      kind: "reingest",
      status: "failed",
      failure: {
        code: "source_access",
        step: "read_source",
        repository: "acme/app",
        summary: "Not found",
      },
    })
    expect(
      needs({ sources: [githubSource("acme/app")], upgrades: [failed] }),
    ).toEqual([
      {
        kind: "source_access",
        connectionId: "con_1",
        repositories: ["acme/app"],
        stops: ["the re-ingestion"],
      },
    ])
    // The access is back: now a new start is the step.
    expect(needs({ upgrades: [failed] })).toEqual([
      { kind: "upgrade", item: failed },
    ])
  })

  it("shows a block on the write access by itself when ctxpipe can write again", () => {
    expect(needs({ upgrades: [blockedUpgrade] })).toEqual([
      { kind: "upgrade", item: blockedUpgrade },
    ])
  })

  it("waits for the check that runs now before it shows a block on the write access", () => {
    expect(
      needs({ writeAccess: "checking", upgrades: [blockedUpgrade] }),
    ).toEqual([])
  })

  it("does not hide a failed graph under a cause that does not stop the read", () => {
    expect(
      needs({
        workspace: {
          ...lostAccess,
          writeAccessFix: "format_file",
          hydrateStatus: "failed",
        },
        writeAccess: "blocked",
      }).map((need) => need.kind),
    ).toEqual(["write_access", "graph_failed"])
  })

  it("groups the sources by the step that fixes them", () => {
    const linear = (path: string, overrides: Partial<WorkspaceSource>) =>
      workspaceSourceFixture({ path, provider: "linear", ...overrides })
    const lost = linear("sources/linear/eng.md", { status: "out_of_access" })
    const lostToo = linear("sources/linear/ops.md", { status: "out_of_access" })
    const removed = linear("sources/linear/old.md", {
      status: "connection_missing",
    })
    const invalid = linear("sources/linear/bad.md", {
      status: "invalid",
      statusDetail: "Unknown key: team",
    })
    expect(
      needs({
        sources: [lost, removed, invalid, lostToo],
        fileError: "version must be 1",
      }),
    ).toEqual([
      { kind: "source_connection", sources: [lost, lostToo] },
      { kind: "source_connection", sources: [removed] },
      {
        kind: "source_files",
        files: [
          { path: ".ctxpipe/sources.yaml", detail: "version must be 1" },
          { path: "sources/linear/bad.md", detail: "Unknown key: team" },
        ],
      },
    ])
  })

  it("shows each pull request one time", () => {
    expect(
      needs({
        pendingChanges: [change, { ...change, path: "sources/linear/ops.md" }],
      }),
    ).toEqual([
      { kind: "source_merges", changes: 2, urls: [change.pullRequestUrl] },
    ])
  })

  it("has no item when a user can fix none of the skipped files", () => {
    const fixable = { path: "knowledge/tax.md", reason: "malformed" as const }
    expect(
      needs({
        workspace: {
          ...docsWorkspaceDetail,
          skippedFiles: [legacyOverlaySkippedFile],
        },
      }),
    ).toEqual([])
    expect(
      needs({
        workspace: {
          ...docsWorkspaceDetail,
          skippedFiles: [legacyOverlaySkippedFile, fixable],
        },
      }),
    ).toEqual([
      { kind: "skipped_files", files: [legacyOverlaySkippedFile, fixable] },
    ])
  })

  it("shows a read that failed, because the list can miss an item", () => {
    expect(needs({ failedReads: ["sources"] })).toEqual([
      { kind: "read_failed", part: "sources" },
    ])
  })
})
