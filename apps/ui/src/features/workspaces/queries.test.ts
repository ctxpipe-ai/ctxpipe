import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { getApiClient } from "@/lib/api"

import { advanceTimersAndNetwork } from "../../../../../shared/msw-fake-timers.js"
import {
  clearAllConversationGitTreeSnapshots,
  readConversationGitTreeSnapshot,
  writeConversationGitTreeSnapshot,
} from "./conversation-git-tree-snapshot"
import {
  conversationGitTreeOptions,
  conversationTurnChangesOptions,
  deleteWorkspace,
  fetchWorkspaceGitTree,
  forgetDeletedWorkspace,
  landingWorkspace,
  refreshConversationAfterTurn,
  retryPrepareWorkspace,
  waitForConversationTitle,
  workspaceChatPrepareOptions,
  workspaceGitTreeOptions,
  workspaceGraphOptions,
  workspaceKeys,
} from "./queries"
import { installRelativeFetch } from "./relative-fetch-test"
import { installMemorySessionStorage } from "./session-storage-test"
import type { Workspace, WorkspaceListResponse } from "./types"
import { failedHydrateWorkspace } from "./workspace-fixtures"

function ws(id: string, slug: string): Workspace {
  return {
    id,
    orgId: "org_1",
    slug,
    displayName: slug,
    workspaceRepositoryUrl: `https://github.com/acme/${slug}`,
    rootPath: "",
    githubConnectionId: null,
    desiredGeneration: 1,
    desiredSha: null,
    defaultBranch: null,
    activeProjectionUrl: null,
    activeProjectionSha: null,
    indexedSha: null,
    writeStatus: "unknown",
    hydrateStatus: "pending",
    hydrateError: null,
    readOnlyReason: null,
    mostRecentConversationId: null,
    createdAt: "2026-08-15T00:00:00.000Z",
    updatedAt: "2026-08-15T00:00:00.000Z",
  }
}

describe("landingWorkspace", () => {
  it("returns null when the org has none", () => {
    const list: WorkspaceListResponse = {
      lastUsedWorkspaceId: null,
      items: [],
    }
    expect(landingWorkspace(list)).toBeNull()
  })

  it("prefers last-used when it still exists", () => {
    const a = ws("ws_a", "alpha")
    const b = ws("ws_b", "beta")
    expect(
      landingWorkspace({
        lastUsedWorkspaceId: "ws_b",
        items: [a, b],
      })?.slug,
    ).toBe("beta")
  })

  it("falls back to the first Workspace when last-used is gone", () => {
    const a = ws("ws_a", "alpha")
    expect(
      landingWorkspace({
        lastUsedWorkspaceId: "ws_missing",
        items: [a],
      })?.slug,
    ).toBe("alpha")
  })
})

const server = setupServer()
let restoreFetch = () => {}

describe("forgetDeletedWorkspace", () => {
  it("drops the Workspace from the list and the cached org activity", async () => {
    const client = new QueryClient()
    const list: WorkspaceListResponse = {
      lastUsedWorkspaceId: null,
      items: [ws("ws_a", "alpha"), ws("ws_b", "beta")],
    }
    client.setQueryData(workspaceKeys.list("acme"), list)
    client.setQueryData(workspaceKeys.orgActivity("acme", null), {})
    client.setQueryData(workspaceKeys.orgActivity("acme", "2026-08-22"), {})
    client.setQueryData(workspaceKeys.orgActivity("other", null), {})
    client.setQueryData(
      workspaceKeys.activityCommits("acme", null, { author: "Ada" }),
      {},
    )

    await forgetDeletedWorkspace(client, "acme", "ws_a")

    expect(
      client
        .getQueryData<WorkspaceListResponse>(workspaceKeys.list("acme"))
        ?.items.map((item) => item.id),
    ).toEqual(["ws_b"])
    expect(
      client.getQueryData(workspaceKeys.orgActivity("acme", null)),
    ).toBeUndefined()
    expect(
      client.getQueryData(workspaceKeys.orgActivity("acme", "2026-08-22")),
    ).toBeUndefined()
    expect(
      client.getQueryData(workspaceKeys.orgActivity("other", null)),
    ).toEqual({})
    // The paged commit list of the org is dropped too.
    expect(
      client.getQueryData(
        workspaceKeys.activityCommits("acme", null, { author: "Ada" }),
      ),
    ).toBeUndefined()
  })
})

describe("workspace query HTTP helpers", () => {
  beforeAll(() => {
    installMemorySessionStorage()
    server.listen({ onUnhandledFrame: "error" })
    restoreFetch = installRelativeFetch()
  })
  afterEach(() => server.resetHandlers())
  afterAll(() => {
    server.close()
    restoreFetch()
  })

  it("asks again for the turn changes while the turn still holds the conversation", async () => {
    let calls = 0
    server.use(
      http.get("*/api/v1/conversations/conv_1/turns", () => {
        calls += 1
        return calls < 3
          ? HttpResponse.json({ error: "turn_running" }, { status: 409 })
          : HttpResponse.json({
              items: [{ runId: "run_1", turn: 1, files: [] }],
              syncs: [],
            })
      }),
    )
    const client = new QueryClient()
    const data = await client.fetchQuery(
      conversationTurnChangesOptions("acme", "conv_1"),
    )
    expect(calls).toBe(3)
    expect(data.items.map((item) => item.runId)).toEqual(["run_1"])
  }, 10_000)

  it("asks for the turn changes less often the longer the turn runs", async () => {
    // The API client loads lazily; fake timers do not run that load.
    await getApiClient()
    vi.useFakeTimers()
    try {
      const at: number[] = []
      const started = Date.now()
      server.use(
        http.get("*/api/v1/conversations/conv_1/turns", () => {
          at.push(Date.now() - started)
          return HttpResponse.json({ error: "turn_running" }, { status: 409 })
        }),
      )
      const client = new QueryClient()
      const reading = client
        .fetchQuery(conversationTurnChangesOptions("acme", "conv_1"))
        .catch(() => "gave up")
      await advanceTimersAndNetwork({ vi, server }, 61_000)
      // A finished turn refreshes this read; the retries only cover a turn
      // that records its changes late.
      expect(at.length).toBeLessThanOrEqual(8)
      await advanceTimersAndNetwork({ vi, server }, 300_000)
      await expect(reading).resolves.toBe("gave up")
    } finally {
      vi.useRealTimers()
    }
  }, 10_000)

  it("reads the turn changes at once when the turn ends, also while a retry waits", async () => {
    // The API client loads lazily; fake timers do not run that load.
    await getApiClient()
    vi.useFakeTimers()
    try {
      let ended = false
      server.use(
        http.get("*/api/v1/conversations/conv_1/turns", () =>
          ended
            ? HttpResponse.json({
                items: [{ runId: "run_1", turn: 1, files: [] }],
                syncs: [],
              })
            : HttpResponse.json({ error: "turn_running" }, { status: 409 }),
        ),
      )
      const client = new QueryClient()
      const observer = new QueryObserver(
        client,
        conversationTurnChangesOptions("acme", "conv_1"),
      )
      const unsubscribe = observer.subscribe(() => {})
      // The retry waits are now long (8 s, then 15 s).
      await advanceTimersAndNetwork({ vi, server }, 20_000)
      ended = true
      expect(observer.getCurrentResult().failureCount).toBeGreaterThan(3)
      await refreshConversationAfterTurn(client, "acme", "conv_1")
      await advanceTimersAndNetwork({ vi, server }, 100)
      expect(observer.getCurrentResult().data?.items).toHaveLength(1)
      unsubscribe()
    } finally {
      vi.useRealTimers()
    }
  })

  it("sends no turn-changes request until the conversation has started", async () => {
    let calls = 0
    server.use(
      http.get("*/api/v1/conversations/conv_new/turns", () => {
        calls += 1
        return HttpResponse.json({ items: [], syncs: [] })
      }),
    )
    const client = new QueryClient()
    const observer = new QueryObserver(
      client,
      conversationTurnChangesOptions("acme", "conv_new", false),
    )
    const unsubscribe = observer.subscribe(() => {})
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(calls).toBe(0)

    observer.setOptions(
      conversationTurnChangesOptions("acme", "conv_new", true),
    )
    await vi.waitFor(() => expect(calls).toBe(1))
    unsubscribe()
  })

  it("reads the conversation until the backend has saved its title", async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      server.use(
        http.get("*/api/v1/conversations/conv_1", () => {
          calls += 1
          return HttpResponse.json({
            conversation: {
              id: "conv_1",
              name: calls < 3 ? "New conversation" : "Ledger answer",
              source: "ui",
              lastMessageAt: "2026-08-16T09:30:00.000Z",
              orgId: "org_1",
              userId: null,
              workspaceId: "ws_1",
              createdAt: "2026-08-16T09:30:00.000Z",
              updatedAt: "2026-08-16T09:30:00.000Z",
            },
            messages: [],
          })
        }),
      )
      const waiting = waitForConversationTitle("acme", "conv_1", "ws_1", {
        signal: new AbortController().signal,
      })
      await advanceTimersAndNetwork({ vi, server }, 1500)
      await advanceTimersAndNetwork({ vi, server }, 1500)
      await advanceTimersAndNetwork({ vi, server }, 1500)
      await expect(waiting).resolves.toBe("Ledger answer")
      expect(calls).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it("stops reading for a title when the signal aborts", async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      server.use(
        http.get("*/api/v1/conversations/conv_1", () => {
          calls += 1
          return HttpResponse.json({ error: "unused" }, { status: 500 })
        }),
      )
      const controller = new AbortController()
      const waiting = waitForConversationTitle("acme", "conv_1", "ws_1", {
        signal: controller.signal,
      })
      controller.abort()
      await expect(waiting).resolves.toBeNull()
      expect(calls).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("returns pending after a successful retry", async () => {
    server.use(
      http.post(
        "http://localhost:3000/:orgSlug/api/v1/workspaces/:workspaceSlug/retry-prepare",
        () =>
          HttpResponse.json({
            ...failedHydrateWorkspace,
            hydrateStatus: "pending",
            hydrateError: null,
          }),
      ),
    )
    const result = await retryPrepareWorkspace("acme", "knowledge-failed")
    expect(result.hydrateStatus).toBe("pending")
    expect(result.hydrateError).toBeNull()
  })

  it("surfaces evlog { message } when { error } is absent", async () => {
    server.use(
      http.delete(
        "http://localhost:3000/:orgSlug/api/v1/workspaces/:workspaceSlug",
        () =>
          HttpResponse.json(
            { message: "Connection terminated unexpectedly" },
            { status: 500 },
          ),
      ),
    )
    await expect(deleteWorkspace("acme", "docs", "Docs")).rejects.toThrow(
      "Connection terminated unexpectedly",
    )
  })

  it("prefers { error } over { message } for delete failures", async () => {
    server.use(
      http.delete(
        "http://localhost:3000/:orgSlug/api/v1/workspaces/:workspaceSlug",
        () =>
          HttpResponse.json(
            {
              error: "Type the Workspace display name to confirm delete",
              message: "Bad Request",
            },
            { status: 400 },
          ),
      ),
    )
    await expect(deleteWorkspace("acme", "docs", "wrong")).rejects.toThrow(
      "Type the Workspace display name to confirm delete",
    )
  })

  it("returns an empty tree when files/tree is not ready to browse", async () => {
    let hits = 0
    server.use(
      http.get(
        "http://localhost:3000/:orgSlug/api/v1/workspaces/:workspaceSlug/files/tree",
        () => {
          hits += 1
          return HttpResponse.json(
            { error: "This Workspace has no git SHA to browse yet." },
            { status: 409 },
          )
        },
      ),
    )
    await expect(fetchWorkspaceGitTree("acme", "knowledge")).resolves.toEqual({
      sha: "",
      paths: [],
    })
    expect(hits).toBe(1)
  })

  it("uses the shared query retry policy for files/tree", () => {
    expect(
      workspaceGitTreeOptions("acme", "knowledge", "").retry,
    ).toBeUndefined()
  })

  it("uses the shared query retry policy for graph", () => {
    expect(workspaceGraphOptions("acme", "knowledge").retry).toBeUndefined()
  })

  it("persists a successful conversation sandbox tree snapshot", async () => {
    clearAllConversationGitTreeSnapshots()
    server.use(
      http.get(
        "http://localhost:3000/:orgSlug/api/v1/conversations/:conversationId/files/tree",
        () =>
          HttpResponse.json({
            sha: "sandboxsha",
            paths: ["e2e-live-note.md"],
            branch: "ctxpipe/chat/conv_1/1",
          }),
      ),
    )
    const options = conversationGitTreeOptions("acme", "conv_1")
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const tree = await queryClient.fetchQuery(options)
    expect(tree.paths).toEqual(["e2e-live-note.md"])
    expect(readConversationGitTreeSnapshot("conv_1")).toEqual({
      sha: "sandboxsha",
      paths: ["e2e-live-note.md"],
      branch: "ctxpipe/chat/conv_1/1",
    })
    clearAllConversationGitTreeSnapshots()
  })

  it("keeps the Query cache on 409 and replaces it on the next 200", async () => {
    clearAllConversationGitTreeSnapshots()
    let hits = 0
    server.use(
      http.get(
        "http://localhost:3000/:orgSlug/api/v1/conversations/:conversationId/files/tree",
        () => {
          hits += 1
          if (hits === 2) {
            return HttpResponse.json(
              { error: "missing_sandbox" },
              { status: 409 },
            )
          }
          if (hits === 1) {
            return HttpResponse.json({
              sha: "HEAD",
              paths: ["AGENTS.md"],
              branch: "ctxpipe/chat/conv_1/1",
            })
          }
          return HttpResponse.json({
            sha: "livesha",
            paths: ["AGENTS.md", "e2e.md"],
            branch: "ctxpipe/chat/conv_1/1",
          })
        },
      ),
    )
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const options = conversationGitTreeOptions("acme", "conv_1")
    await queryClient.fetchQuery(options)
    const kept = await queryClient.fetchQuery(options)
    expect(kept.paths).toEqual(["AGENTS.md"])
    expect(
      queryClient.getQueryState(
        workspaceKeys.conversationGitTree("acme", "conv_1"),
      )?.status,
    ).toBe("success")
    expect(readConversationGitTreeSnapshot("conv_1")?.paths).toEqual([
      "AGENTS.md",
    ])
    const replaced = await queryClient.fetchQuery(options)
    expect(replaced.paths).toEqual(["AGENTS.md", "e2e.md"])
    expect(readConversationGitTreeSnapshot("conv_1")?.paths).toEqual([
      "AGENTS.md",
      "e2e.md",
    ])
    clearAllConversationGitTreeSnapshots()
  })

  it("returns an unreadied tree on 409 when Query cache is empty", async () => {
    clearAllConversationGitTreeSnapshots()
    server.use(
      http.get(
        "http://localhost:3000/:orgSlug/api/v1/conversations/:conversationId/files/tree",
        () => HttpResponse.json({ error: "missing_sandbox" }, { status: 409 }),
      ),
    )
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const tree = await queryClient.fetchQuery(
      conversationGitTreeOptions("acme", "conv_1"),
    )
    expect(tree).toEqual({
      sha: "HEAD",
      paths: [],
      // The branch is unknown until the sandbox answers (it may be …/2).
      branch: "",
      ready: false,
      busy: false,
    })
    expect(readConversationGitTreeSnapshot("conv_1")).toBeUndefined()
    clearAllConversationGitTreeSnapshots()
  })

  it("keeps the previous conversation tree until the next snapshot is ready", () => {
    clearAllConversationGitTreeSnapshots()
    const previous = {
      sha: "prevsha",
      paths: ["AGENTS.md"],
      branch: "ctxpipe/chat/conv_1/1",
      ready: true as const,
    }
    const nextSnapshot = {
      sha: "nextsha",
      paths: ["README.md"],
      branch: "ctxpipe/chat/conv_2/1",
      ready: true as const,
    }
    const placeholder = conversationGitTreeOptions(
      "acme",
      "conv_2",
    ).placeholderData
    expect(typeof placeholder).toBe("function")
    if (typeof placeholder !== "function") return
    expect(placeholder(previous, undefined)).toEqual(previous)
    writeConversationGitTreeSnapshot("conv_2", nextSnapshot)
    expect(placeholder(previous, undefined)).toEqual({
      sha: "nextsha",
      paths: ["README.md"],
      branch: "ctxpipe/chat/conv_2/1",
    })
    clearAllConversationGitTreeSnapshots()
  })

  it("treats a 204 chat prepare as Query success", async () => {
    let hits = 0
    let workspaceId: string | null = null
    server.use(
      http.post(
        "http://localhost:3000/:orgSlug/api/v1/conversations/:conversationId/prepare",
        async ({ request }) => {
          hits += 1
          const body = (await request.json()) as { workspaceId?: string }
          workspaceId = body.workspaceId ?? null
          return new HttpResponse(null, { status: 204 })
        },
      ),
    )
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    await expect(
      queryClient.fetchQuery(
        workspaceChatPrepareOptions("acme", "conv_1", "ws_1"),
      ),
    ).resolves.toBeNull()
    expect(
      queryClient.getQueryState(
        workspaceKeys.chatPrepare("acme", "conv_1", "ws_1"),
      )?.status,
    ).toBe("success")
    expect(hits).toBe(1)
    expect(workspaceId).toBe("ws_1")
  })

  it("waits for a chat prepare that takes longer than the default timeout", async () => {
    server.use(
      http.post(
        "http://localhost:3000/:orgSlug/api/v1/conversations/:conversationId/prepare",
        () => new HttpResponse(null, { status: 204 }),
      ),
    )
    // A new hosted sandbox needs about 40 seconds. Each timeout of a minute
    // or less has already passed when the answer comes.
    vi.stubGlobal(
      "AbortSignal",
      class extends AbortSignal {
        static override timeout(ms: number) {
          return ms <= 60_000
            ? AbortSignal.abort(
                new DOMException("signal timed out", "TimeoutError"),
              )
            : new AbortController().signal
        }
      },
    )
    try {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      })
      await expect(
        queryClient.fetchQuery(
          workspaceChatPrepareOptions("acme", "conv_1", "ws_1"),
        ),
      ).resolves.toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    {
      name: "the at-capacity message of a 429",
      status: 429,
      body: {
        error:
          "Workspace chat is at capacity: your organization already has 50 chats running.",
      },
      shown: "already has 50 chats running",
    },
    {
      name: "the message of a chat that needs a GitHub connection",
      status: 503,
      body: {
        code: "github_connection_required",
        error: "Chat needs a GitHub connection.",
      },
      shown: "Chat needs a GitHub connection.",
    },
    {
      name: "a general message for each other failure",
      status: 503,
      body: { error: "Agent Vault is not reachable" },
      shown: "Failed to prepare workspace chat",
    },
  ])("shows $name of a chat prepare", async ({ status, body, shown }) => {
    server.use(
      http.post(
        "http://localhost:3000/:orgSlug/api/v1/conversations/:conversationId/prepare",
        () => HttpResponse.json(body, { status }),
      ),
    )
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    await expect(
      queryClient.fetchQuery(
        workspaceChatPrepareOptions("acme", "conv_1", "ws_1"),
      ),
    ).rejects.toThrow(shown)
  })
})

describe("refreshConversationAfterTurn", () => {
  it("marks the Files tree, status, turn changes, pull request and every Diff pane query stale", async () => {
    const client = new QueryClient()
    const keys = [
      workspaceKeys.conversationGitTree("acme", "conv_1"),
      workspaceKeys.conversationGitStatus("acme", "conv_1"),
      workspaceKeys.conversationTurnChanges("acme", "conv_1"),
      workspaceKeys.conversationPullRequest("acme", "conv_1"),
      workspaceKeys.conversationGitDiff("acme", "conv_1"),
      workspaceKeys.conversationGitDiff("acme", "conv_1", "run_1"),
    ]
    const otherDiff = workspaceKeys.conversationGitDiff("acme", "conv_2")
    for (const key of [...keys, otherDiff]) client.setQueryData(key, {})
    await refreshConversationAfterTurn(client, "acme", "conv_1")
    for (const key of keys) {
      expect(client.getQueryState(key)?.isInvalidated, String(key)).toBe(true)
    }
    expect(client.getQueryState(otherDiff)?.isInvalidated).toBe(false)
  })
})
