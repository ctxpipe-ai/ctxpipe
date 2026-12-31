import { describe, expect, it, vi } from "vitest"

import { upgradeItemFixture } from "@/mocks/workspace-upgrades-handlers"

import type { WorkspaceUpgradeItem } from "./queries"
import {
  upgradesState,
  formatHealthLine,
  legacyKnowledgeCopy,
  upgradeBlockedCopy,
  upgradeCanCancel,
  upgradeCanCheck,
  upgradeCanStart,
  upgradeGroup,
  upgradeGroups,
  upgradeHistoryLine,
  upgradeIsCheckingFormat,
  upgradeNotices,
  upgradeSpendLine,
  upgradeStartedMessage,
  upgradeStartWaitsCopy,
  upgradeStatusLabel,
  upgradeWaitingCopy,
} from "./upgrade-copy"

const item = (status: WorkspaceUpgradeItem["status"]) =>
  ({ status }) as WorkspaceUpgradeItem

describe("upgrade copy", () => {
  it("says when the user can start an item that waits, and only then", () => {
    for (const status of ["awaiting_operator", "failed", "canceled"] as const) {
      expect(upgradeStartWaitsCopy(item(status), true)).toBe(
        "You can start it after the check or the fix at the top of this page.",
      )
      expect(upgradeStartWaitsCopy(item(status), false)).toBeNull()
    }
    // No Start of its own: the block or the pull request names the next step.
    expect(upgradeStartWaitsCopy(item("blocked"), true)).toBeNull()
    expect(upgradeStartWaitsCopy(item("pr_open"), true)).toBeNull()
  })

  it("shows each notice one time, actions first, and keeps report lines out", () => {
    const risk = { kind: "risk" as const, text: "Some links are removed." }
    const action = { kind: "action" as const, text: "Fix the sources file." }
    const notices = upgradeNotices({
      steps: [
        {
          format: 1,
          title: "Export and sources",
          commitSha: null,
          report: ["notes/a.md: link 1 is removed."],
          notices: [risk, action],
        },
        // A step of a run before notices has none.
        { format: 2, title: "Sources", commitSha: null, report: ["x"] },
        {
          format: 3,
          title: "Ownership",
          commitSha: null,
          report: [],
          notices: [risk],
        },
      ],
    })
    expect(notices).toEqual([action, risk])
  })

  it("words the start toast for each item kind", () => {
    expect(upgradeStartedMessage({ kind: "format" })).toMatch(/pull request/)
    expect(upgradeStartedMessage({ kind: "reingest" })).not.toMatch(
      /pull request/,
    )
  })

  it("starts only a waiting, failed or canceled item", () => {
    expect(upgradeCanStart(item("awaiting_operator"))).toBe(true)
    expect(upgradeCanStart(item("failed"))).toBe(true)
    expect(upgradeCanStart(item("canceled"))).toBe(true)
    expect(upgradeCanStart(item("queued"))).toBe(false)
    expect(upgradeCanStart(item("blocked"))).toBe(false)
  })

  it("cancels only a queued or running re-ingestion (CTX-1507)", () => {
    for (const status of ["queued", "running"] as const) {
      expect(upgradeCanCancel({ kind: "reingest", status })).toBe(true)
      // A git upgrade only opens a pull request: it has no cancel.
      expect(upgradeCanCancel({ kind: "format", status })).toBe(false)
    }
    for (const status of ["awaiting_operator", "failed", "canceled"] as const)
      expect(upgradeCanCancel({ kind: "reingest", status })).toBe(false)
    const canceled = upgradeItemFixture({
      kind: "reingest",
      status: "canceled",
      repositories: [
        {
          repository: "acme/api",
          sha: "abc1234",
          runId: "run_1",
          status: "pending",
          report: [],
          spendUsd: 0.4,
          spendUnknown: false,
        },
      ],
    })
    expect(upgradeStatusLabel(canceled)).toBe("Canceled")
    expect(upgradeGroup(canceled, 3)).toBe("needs_you")
    // A canceled run spends no more.
    expect(upgradeSpendLine(canceled)).toBe("Spend: $0.40")
  })

  it("words the health line for each format state", () => {
    expect(formatHealthLine(null, 3)).toMatch(/has not read/)
    expect(formatHealthLine(-1, 3)).toBe(
      "The format file in the repository is not valid. Fix .ctxpipe/workspace.yaml: it must hold format, an integer of 0 or more.",
    )
    expect(formatHealthLine(1, 3)).toBe(
      "The repository uses format 1. ctxpipe reads format 3.",
    )
    expect(formatHealthLine(3, 3)).toBe("Format 3")
    expect(formatHealthLine(4, 3)).toBe(
      "The repository uses format 4. ctxpipe reads format 3. This Workspace needs a newer ctxpipe version. Ask the operator of ctxpipe to update it.",
    )
  })

  it("words a blocked item for its kind and reason, and prefers the note of the server", () => {
    const blocked = (
      kind: WorkspaceUpgradeItem["kind"],
      blockedReason: string | null,
      note: string | null = null,
    ) => upgradeBlockedCopy({ kind, blockedReason, note, targetFormat: 3 })
    expect(blocked("format", "write_access").title).toBe(
      "ctxpipe cannot open the upgrade pull request",
    )
    expect(blocked("reingest", "write_access").title).toBe(
      "ctxpipe cannot publish the re-ingestion",
    )
    expect(blocked("reingest", "write_access").body).not.toMatch(/pull request/)
    expect(blocked("reingest", "needs_format").title).toBe(
      "Apply the format upgrade first",
    )
    // One action, also when the server note names two: the note is not used.
    expect(
      blocked(
        "reingest",
        "needs_format",
        "Re-ingestion needs format 3. Merge the format upgrade first.",
      ).body,
    ).toBe(
      "Re-ingestion needs format 3. Finish the format upgrade, then press Check again.",
    )
    expect(blocked("reingest", "sandbox_unavailable").body).toMatch(
      /no ingest sandbox/,
    )
    expect(blocked("reingest", "ingestion_v2_off").body).toMatch(
      /valid format file/,
    )
    // A remote that is not GitHub: the note names the cause.
    expect(
      blocked("format", "write_access", "This remote is not GitHub.").body,
    ).toBe("This remote is not GitHub.")
    // No reason and no note: the body is never empty.
    expect(blocked("format", null)).toEqual({
      title: "The upgrade cannot start",
      body: "ctxpipe cannot start this item now.",
    })
  })

  it("names what an open item waits for, and the next step of a blocked re-ingestion", () => {
    expect(
      upgradeWaitingCopy({
        status: "pr_open",
        pullRequest: { number: 7, url: "https://example.com/pull/7" },
      }),
    ).toMatch(/waits for you to merge pull request #7/)
    expect(
      upgradeWaitingCopy({ status: "awaiting_operator", pullRequest: null }),
    ).toBeNull()
    expect(
      upgradeWaitingCopy(
        {
          status: "running",
          pullRequest: null,
          waitingForSlot: {
            reason: "The slots are full.",
            since: "2026-10-20T10:00:00.000Z",
          },
        },
        Date.parse("2026-10-20T11:05:30.000Z"),
      ),
    ).toBe(
      "The slots are full. ctxpipe has waited 1 h 5 min and checks again every minute. The run starts when its turn comes.",
    )
    const blocked = {
      kind: "reingest",
      status: "blocked",
      blockedReason: "needs_format",
    } as WorkspaceUpgradeItem
    expect(upgradeCanCheck(blocked)).toBe(true)
    // The block on the write access can be stale after the access came back.
    expect(upgradeCanCheck({ ...blocked, blockedReason: "write_access" })).toBe(
      true,
    )
    expect(
      upgradeCanCheck({ ...blocked, blockedReason: "sandbox_unavailable" }),
    ).toBe(false)
    expect(upgradeCanCheck(item("pr_open"))).toBe(true)
    expect(upgradeCanCheck(item("awaiting_operator"))).toBe(false)
  })

  it("tags a merged pull request and a running re-ingestion for what they do", () => {
    const tag = (overrides: Partial<WorkspaceUpgradeItem>) =>
      upgradeStatusLabel(upgradeItemFixture(overrides))
    expect(
      tag({ status: "pr_open", mergedAt: "2026-10-20T11:00:00.000Z" }),
    ).toBe("Merged. Reading the new format")
    expect(tag({ status: "running", kind: "reingest" })).toBe(
      "Re-ingesting the sources",
    )
    expect(tag({ status: "running", kind: "format" })).toBe(
      "Preparing the pull request",
    )
  })

  it("gives no wait line for a merged pull request: its progress block says what ctxpipe does", () => {
    expect(
      upgradeWaitingCopy({
        status: "pr_open",
        pullRequest: null,
        mergedAt: "2026-10-20T11:00:00.000Z",
      }),
    ).toBeNull()
  })
})

describe("a re-ingestion that waits for the scan after the format changed (CTX-944)", () => {
  const blockedForFormat = {
    kind: "reingest",
    status: "blocked",
    blockedReason: "needs_format",
    targetFormat: 3,
    waitingForSlot: null,
  } as const

  it("is checking when the Workspace has the format that the item needs", () => {
    expect(upgradeIsCheckingFormat(blockedForFormat, 3)).toBe(true)
    expect(upgradeIsCheckingFormat(blockedForFormat, 4)).toBe(true)
    expect(upgradeStatusLabel(blockedForFormat, 3)).toBe(
      "Checking the new format",
    )
  })

  it("stays blocked while the format is lower, unread or not valid", () => {
    expect(upgradeIsCheckingFormat(blockedForFormat, 2)).toBe(false)
    expect(upgradeIsCheckingFormat(blockedForFormat, null)).toBe(false)
    expect(upgradeIsCheckingFormat(blockedForFormat, -1)).toBe(false)
    expect(upgradeStatusLabel(blockedForFormat, 2)).toBe("Blocked")
  })

  it("does not change a block for another reason or another kind", () => {
    expect(
      upgradeIsCheckingFormat(
        { ...blockedForFormat, blockedReason: "write_access" },
        3,
      ),
    ).toBe(false)
    expect(
      upgradeIsCheckingFormat({ ...blockedForFormat, kind: "format" }, 3),
    ).toBe(false)
  })

  it("names the target format in the needs-format line", () => {
    const blocked = (targetFormat: number) =>
      upgradeBlockedCopy({
        kind: "reingest",
        blockedReason: "needs_format",
        note: "Merge the format upgrade first, or give write access.",
        targetFormat,
      })
    expect(blocked(3).body).toContain("needs format 3.")
    expect(blocked(4).body).toContain("needs format 4.")
  })

  it("does not ask for the format upgrade when the Workspace has the format", () => {
    const item = { ...blockedForFormat, note: null }
    // The check after the hydrate did not finish: the block is stale.
    expect(upgradeBlockedCopy(item, 3)).toEqual({
      title: "ctxpipe did not finish the format check",
      body: "The Workspace has format 3 now, but this item did not see it yet. Press Check again.",
    })
    // A lower or unread format keeps the needs-format line.
    expect(upgradeBlockedCopy(item, 2).body).toContain("needs format 3.")
    expect(upgradeBlockedCopy(item, null).body).toContain("needs format 3.")
  })
})

describe("the Status group says if the user must act (CTX-980)", () => {
  const fixture = upgradeItemFixture

  it("puts each item that waits for a person in Needs you", () => {
    expect(upgradeGroup(fixture({ status: "awaiting_operator" }), 3)).toBe(
      "needs_you",
    )
    expect(upgradeGroup(fixture({ status: "failed" }), 3)).toBe("needs_you")
    expect(upgradeGroup(fixture({ status: "blocked" }), 3)).toBe("needs_you")
    expect(
      upgradeGroup(
        fixture({
          status: "pr_open",
          pullRequest: { number: 5, url: "https://github.com/a/b/pull/5" },
        }),
        3,
      ),
    ).toBe("needs_you")
  })

  it("puts each item that ctxpipe works on in Working now", () => {
    expect(upgradeGroup(fixture({ status: "queued" }), 3)).toBe("working")
    expect(upgradeGroup(fixture({ status: "running" }), 3)).toBe("working")
    expect(
      upgradeGroup(
        fixture({
          status: "running",
          waitingForSlot: { reason: "Full.", since: "2026-10-16T10:00:00Z" },
        }),
        3,
      ),
    ).toBe("working")
    expect(
      upgradeGroup(
        fixture({ status: "pr_open", mergedAt: "2026-10-16T10:00:00Z" }),
        3,
      ),
    ).toBe("working")
    // A re-ingestion that waits for the scan after the format changed.
    expect(
      upgradeGroup(
        fixture({
          kind: "reingest",
          status: "blocked",
          blockedReason: "needs_format",
          targetFormat: 3,
        }),
        3,
      ),
    ).toBe("working")
    // ctxpipe has not read the format of the tip yet: a wait on ctxpipe.
    expect(
      upgradeGroup(
        fixture({
          kind: "reingest",
          status: "blocked",
          blockedReason: "ingestion_v2_off",
        }),
        3,
      ),
    ).toBe("working")
    expect(upgradeGroup(fixture({ status: "completed" }), 3)).toBe("done")
  })

  const needsFormat = fixture({
    key: "reingest-bundle",
    kind: "reingest",
    status: "blocked",
    blockedReason: "needs_format",
    targetFormat: 3,
    steps: [],
  })

  it("puts a re-ingestion that waits for an open format upgrade in the group of that upgrade, and counts it one time", () => {
    // Merged, not read yet: ctxpipe works, and nobody must act.
    const merged = upgradeGroups(
      [
        fixture({ status: "pr_open", mergedAt: "2026-10-16T10:00:00Z" }),
        needsFormat,
      ],
      2,
      new Set(),
    )
    expect(merged.lists.working.map((item) => item.key)).toEqual([
      "format-3",
      "reingest-bundle",
    ])
    expect(merged.lists.needs_you).toEqual([])
    expect(merged.count).toEqual({ needs_you: 0, working: 1 })
    // Not merged yet: one thing needs you, the merge.
    const open = upgradeGroups(
      [
        fixture({
          status: "pr_open",
          pullRequest: { number: 5, url: "https://github.com/a/b/pull/5" },
        }),
        needsFormat,
      ],
      2,
      new Set(),
    )
    expect(open.lists.needs_you).toHaveLength(2)
    expect(open.count).toEqual({ needs_you: 1, working: 0 })
    expect(open.asks.map((item) => item.key)).toEqual(["format-3"])
    // With no open format item, the re-ingestion counts for itself.
    expect(upgradeGroups([needsFormat], 2, new Set()).count).toEqual({
      needs_you: 1,
      working: 0,
    })
  })

  it("does not ask for an item that a person canceled", () => {
    const groups = upgradeGroups(
      [fixture({ kind: "reingest", status: "canceled" })],
      3,
      new Set(),
    )
    expect(groups.lists.needs_you).toHaveLength(1)
    expect(groups.asks).toEqual([])
  })

  it("does not ask for an item that no step of the user unblocks", () => {
    const blocked = (blockedReason: string) =>
      upgradeGroups(
        [fixture({ kind: "reingest", status: "blocked", blockedReason })],
        3,
        new Set(),
      ).asks
    expect(blocked("sandbox_unavailable")).toEqual([])
    expect(blocked("write_access")).toHaveLength(1)
  })

  it("says that a check of the format can still find something", () => {
    const checking = (...items: WorkspaceUpgradeItem[]) =>
      upgradeGroups(items, 3, new Set()).checking
    expect(checking(needsFormat)).toBe(true)
    expect(
      checking(fixture({ status: "pr_open", mergedAt: "2026-10-16T10:00Z" })),
    ).toBe(true)
    expect(checking(fixture({ status: "running" }))).toBe(false)
    expect(checking(fixture({ status: "awaiting_operator" }))).toBe(false)
  })

  it("moves a checking state older than a minute back to Needs you", () => {
    const groups = upgradeGroups([needsFormat], 3, new Set(["reingest-bundle"]))
    expect(groups.groupOf.get("reingest-bundle")).toBe("needs_you")
    expect(groups.count).toEqual({ needs_you: 1, working: 0 })
    expect(
      upgradeGroups([needsFormat], 3, new Set()).groupOf.get("reingest-bundle"),
    ).toBe("working")
  })

  it("gives the most urgent state of the upgrades", () => {
    const state = (needs_you: number, working: number) =>
      upgradesState({
        count: { needs_you, working },
        formatVersion: 3,
        codeFormat: 3,
      })
    expect(state(1, 1)).toBe("needs_you")
    expect(state(0, 1)).toBe("working")
    expect(state(0, 0)).toBe("up_to_date")
  })

  it("counts the format health in the state", () => {
    const state = (formatVersion: number | null) =>
      upgradesState({
        count: { needs_you: 0, working: 0 },
        formatVersion,
        codeFormat: 3,
      })
    // ctxpipe cannot read the format file: a person must fix it.
    expect(state(-1)).toBe("needs_you")
    expect(state(4)).toBe("needs_you")
    // Below the newest format with no item yet: the scan finds the upgrade.
    expect(state(1)).toBe("checking_format")
    expect(state(null)).toBe("up_to_date")
    expect(state(3)).toBe("up_to_date")
  })

  it("says the spend of a re-ingestion so far, and 'at least' when a part is unknown", () => {
    const repository = (
      spendUsd: number | null,
      spendUnknown = false,
    ): WorkspaceUpgradeItem["repositories"][number] => ({
      repository: "acme/api",
      sha: null,
      runId: null,
      status: "done",
      report: [],
      spendUsd,
      spendUnknown,
    })
    expect(
      upgradeSpendLine(
        fixture({
          kind: "reingest",
          repositories: [repository(1.2), repository(0.05)],
        }),
      ),
    ).toBe("Spend so far: $1.25")
    expect(
      upgradeSpendLine(
        fixture({
          kind: "reingest",
          repositories: [repository(1.2), repository(null, true)],
        }),
      ),
    ).toBe("Spend so far: at least $1.20")
    expect(
      upgradeSpendLine(
        fixture({ kind: "reingest", repositories: [repository(null)] }),
      ),
    ).toBeNull()
    // An applied re-ingestion spends no more.
    expect(
      upgradeSpendLine(
        fixture({
          kind: "reingest",
          status: "completed",
          repositories: [repository(1.2)],
        }),
      ),
    ).toBe("Spend: $1.20")
    expect(upgradeSpendLine(fixture({ kind: "format" }))).toBeNull()
  })

  it("gives History a count and the date of the last applied item", () => {
    expect(
      upgradeHistoryLine([
        fixture({ updatedAt: "2026-10-12T10:00:00.000Z" }),
        fixture({ updatedAt: "2026-10-21T10:00:00.000Z" }),
      ]),
    ).toBe("History · 2 applied, last on Oct 21")
    expect(upgradeHistoryLine([fixture()])).toBe(
      "History · 1 applied, last on Oct 16",
    )
    // The date is the UTC day in each time zone of the user. Auckland is
    // already on the next day at this time.
    vi.stubEnv("TZ", "Pacific/Auckland")
    expect(
      upgradeHistoryLine([fixture({ updatedAt: "2026-10-21T23:30:00.000Z" })]),
    ).toBe("History · 1 applied, last on Oct 21")
    vi.unstubAllEnvs()
  })
})

describe("legacyKnowledgeCopy", () => {
  it("names the count and the action when the repository lacks main-era knowledge", () => {
    expect(legacyKnowledgeCopy(12, 0)).toEqual({
      title: "12 knowledge files are not in the repository",
      body: expect.stringMatching(
        /To add it to the repository, merge the format upgrade, then start the re-ingestion\.$/,
      ),
    })
    expect(legacyKnowledgeCopy(1, null)?.title).toBe(
      "1 knowledge file is not in the repository",
    )
  })

  it("at format 3, where the format upgrade is merged, names only the re-ingestion", () => {
    expect(legacyKnowledgeCopy(3, 3)?.body).toMatch(
      /To add it to the repository, start the re-ingestion\.$/,
    )
  })

  it("shows nothing when the Workspace has none, or before ctxpipe counts it", () => {
    expect(legacyKnowledgeCopy(0, 0)).toBeNull()
    expect(legacyKnowledgeCopy(null, 0)).toBeNull()
  })
})
