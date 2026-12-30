import { describe, expect, it } from "vitest"

import {
  classifyWorkspaceWriteHost,
  githubConnectionIdForWriteProbe,
  githubInstallationCanPush,
  githubRepoFullNameFromWorkspaceUrl,
  isProtectedDefaultBranchGithubError,
  nextPersistedWriteProbe,
  probeWorkspaceWriteAccess,
  WRITE_STATUS_REASONS,
  writeAccessFix,
  writeStatusFromClassification,
  writeStatusFromGithubProbeError,
} from "./write-status.js"

describe("githubRepoFullNameFromWorkspaceUrl", () => {
  it("parses https and ssh GitHub URLs", () => {
    expect(
      githubRepoFullNameFromWorkspaceUrl(
        "https://github.com/acme/knowledge.git",
      ),
    ).toBe("acme/knowledge")
    expect(
      githubRepoFullNameFromWorkspaceUrl("git@github.com:acme/knowledge.git"),
    ).toBe("acme/knowledge")
  })

  it("returns null for other hosts", () => {
    expect(
      githubRepoFullNameFromWorkspaceUrl("https://gitlab.com/acme/knowledge"),
    ).toBeNull()
  })
})

describe("writeStatusFromClassification", () => {
  it("marks non-GitHub remotes read-only", () => {
    expect(
      writeStatusFromClassification({
        workspaceRepositoryUrl: "https://gitlab.com/example/knowledge",
        githubConnectionId: "con_1",
      }),
    ).toEqual({
      writeStatus: "read_only",
      readOnlyReason: WRITE_STATUS_REASONS.nonGithubHost,
    })
    expect(
      classifyWorkspaceWriteHost("https://gitlab.com/example/knowledge"),
    ).toBe("other")
  })

  it("marks GitHub without an installation connection read-only", () => {
    expect(
      writeStatusFromClassification({
        workspaceRepositoryUrl: "https://github.com/acme/docs",
        githubConnectionId: null,
      }),
    ).toEqual({
      writeStatus: "read_only",
      readOnlyReason: WRITE_STATUS_REASONS.githubNotConnected,
    })
  })

  it("marks GitHub with a connection unknown until a live probe", () => {
    expect(
      writeStatusFromClassification({
        workspaceRepositoryUrl: "https://github.com/acme/docs",
        githubConnectionId: "con_gh",
      }),
    ).toEqual({ writeStatus: "unknown", readOnlyReason: null })
  })
})

describe("writeStatusFromGithubProbeError", () => {
  it("maps 404 to not-in-installation", () => {
    expect(writeStatusFromGithubProbeError({ status: 404 })).toEqual({
      writeStatus: "read_only",
      readOnlyReason: WRITE_STATUS_REASONS.notInInstallation,
    })
  })

  it.each([
    {
      name: "a token for a repository that the installation does not have (422)",
      status: 422,
      message:
        "There is at least one repository that does not exist or is not accessible to the parent installation.",
      reason: WRITE_STATUS_REASONS.notInInstallation,
    },
    {
      name: "a suspended installation (403)",
      status: 403,
      message: "This installation has been suspended",
      reason: WRITE_STATUS_REASONS.notInInstallation,
    },
    {
      name: "a permission that the installation does not have (422)",
      status: 422,
      message:
        "The permissions requested are not granted to this installation.",
      reason: WRITE_STATUS_REASONS.contentsWriteDenied,
    },
  ])("maps $name to lost access", ({ status, message, reason }) => {
    expect(writeStatusFromGithubProbeError({ status, message })).toEqual({
      writeStatus: "read_only",
      readOnlyReason: reason,
    })
  })

  it("does not freeze the Workspace when only the default branch is protected", () => {
    expect(
      isProtectedDefaultBranchGithubError({
        status: 403,
        message: "Required status checks on protected branch",
      }),
    ).toBe(true)
    expect(
      writeStatusFromGithubProbeError({
        status: 403,
        message: "Required status checks on protected branch",
      }),
    ).toEqual({ writeStatus: "writable", readOnlyReason: null })
    expect(
      writeStatusFromGithubProbeError({
        status: 403,
        message: "Repository ruleset prevents this push",
      }),
    ).toEqual({ writeStatus: "writable", readOnlyReason: null })
    expect(
      writeStatusFromGithubProbeError({ status: 403 }).readOnlyReason,
    ).toBe(WRITE_STATUS_REASONS.contentsWriteDenied)
  })
})

describe("githubInstallationCanPush", () => {
  it("treats GitHub App contents:write as push, not only the user push bit", () => {
    expect(githubInstallationCanPush({ contents: "write" })).toBe(true)
    expect(githubInstallationCanPush({ contents: "admin" })).toBe(true)
    expect(githubInstallationCanPush({ push: true })).toBe(true)
    expect(githubInstallationCanPush({ admin: true })).toBe(true)
    expect(githubInstallationCanPush({ maintain: true })).toBe(true)
    expect(githubInstallationCanPush({ contents: "read", pull: true })).toBe(
      false,
    )
    expect(githubInstallationCanPush({ push: false, pull: true })).toBe(false)
    expect(githubInstallationCanPush(undefined)).toBe(false)
  })
})

describe("githubConnectionIdForWriteProbe", () => {
  it("reuses the existing connection when the request omits one", () => {
    expect(
      githubConnectionIdForWriteProbe({
        requested: undefined,
        existing: "con_gh",
      }),
    ).toBe("con_gh")
    expect(
      githubConnectionIdForWriteProbe({
        requested: null,
        existing: "con_gh",
      }),
    ).toBeNull()
  })
})

describe("probeWorkspaceWriteAccess", () => {
  it("stays unknown on GitHub until a permission reader runs", async () => {
    await expect(
      probeWorkspaceWriteAccess({
        workspaceRepositoryUrl: "https://gitlab.com/acme/docs",
        githubConnectionId: "con_gh",
      }),
    ).resolves.toMatchObject({
      writeStatus: "read_only",
      defaultBranch: null,
    })
    await expect(
      probeWorkspaceWriteAccess({
        workspaceRepositoryUrl: "https://github.com/acme/docs",
        githubConnectionId: "con_gh",
      }),
    ).resolves.toEqual({
      writeStatus: "unknown",
      readOnlyReason: null,
      defaultBranch: null,
    })
    await expect(
      probeWorkspaceWriteAccess({
        workspaceRepositoryUrl: "https://github.com/acme/docs",
        githubConnectionId: null,
      }),
    ).resolves.toMatchObject({
      writeStatus: "read_only",
      readOnlyReason: WRITE_STATUS_REASONS.githubNotConnected,
    })
  })

  it("uses the GitHub permission reader when provided", async () => {
    const fetchWriteView = async () => ({
      defaultBranch: "main",
      canPush: true,
    })
    await expect(
      probeWorkspaceWriteAccess({
        workspaceRepositoryUrl: "https://github.com/acme/docs",
        githubConnectionId: "con_gh",
        orgId: "org_1",
        fetchWriteView,
      }),
    ).resolves.toEqual({
      writeStatus: "writable",
      readOnlyReason: null,
      defaultBranch: "main",
    })
    await expect(
      probeWorkspaceWriteAccess({
        workspaceRepositoryUrl: "https://github.com/acme/docs",
        githubConnectionId: "con_gh",
        orgId: "org_1",
        fetchWriteView: async () => ({
          defaultBranch: "main",
          canPush: false,
        }),
      }),
    ).resolves.toEqual({
      writeStatus: "read_only",
      readOnlyReason: WRITE_STATUS_REASONS.contentsWriteDenied,
      defaultBranch: "main",
    })
  })
})

describe("nextPersistedWriteProbe", () => {
  const failed = {
    writeStatus: "unknown",
    readOnlyReason: WRITE_STATUS_REASONS.checkFailed,
  } as const
  const lost = {
    writeStatus: "read_only",
    readOnlyReason: WRITE_STATUS_REASONS.notInInstallation,
  } as const
  const writable = { writeStatus: "writable", readOnlyReason: null } as const

  it.each(["writable", "read_only"])(
    "keeps the stored status (%s) when GitHub does not answer",
    (currentStatus) => {
      expect(
        nextPersistedWriteProbe({ currentStatus, probe: failed }),
      ).toBeNull()
    },
  )

  it("records a failed check when no answer is known", () => {
    expect(
      nextPersistedWriteProbe({ currentStatus: "unknown", probe: failed }),
    ).toEqual(failed)
  })

  it("records each answer of GitHub at once", () => {
    expect(
      nextPersistedWriteProbe({ currentStatus: "writable", probe: lost }),
    ).toEqual(lost)
    expect(
      nextPersistedWriteProbe({ currentStatus: "read_only", probe: writable }),
    ).toEqual(writable)
  })
})

describe("writeAccessFix", () => {
  it.each([
    ["notInInstallation", "github_access"],
    ["contentsWriteDenied", "github_access"],
    ["githubNotConnected", "select_repository"],
    ["nonGithubHost", "select_repository"],
    ["formatInvalid", "format_file"],
    ["checkFailed", "check_again"],
    ["protectedBranch", null],
    ["formatAhead", "upgrade_ctxpipe"],
  ] as const)("%s: %s", (reason, fix) => {
    expect(writeAccessFix(WRITE_STATUS_REASONS[reason])).toBe(fix)
  })

  it("gives no fix when nothing blocks the Workspace", () => {
    expect(writeAccessFix(null)).toBeNull()
  })
})
