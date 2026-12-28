import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import {
  advanceTimersAndNetwork,
  settleNetwork,
} from "../../../../../shared/msw-fake-timers.js"
import { installRelativeFetch } from "../workspaces/relative-fetch-test"
import {
  type ConnectionUsageResponse,
  connectionUsageOptions,
  type PendingSourceChange,
  type WorkspaceSourceListResponse,
  workspaceSourcesOptions,
} from "./queries"

// TanStack Query starts a refetchInterval timer only when `window` exists. It
// reads `window` once at import, so set it before the imports run.
vi.hoisted(() => {
  Object.assign(globalThis, { window: globalThis })
})

const server = setupServer()
// Steps of the 5 s poll: one poll per step at most.
const advance = (ms: number) =>
  advanceTimersAndNetwork({ vi, server }, ms, 5_000)
let restoreFetch = () => {}

/**
 * What the server answers for one read: the pull requests still open, or
 * after the merge, nothing until the Workspace records the source.
 */
type ReadState = { open: number[] } | "merged" | "projected"

const pull = (number: number): PendingSourceChange => ({
  path: `linear-${number}`,
  provider: "linear",
  action: "add",
  pullRequestUrl: `https://github.com/acme/context/pull/${number}`,
  createdAt: "2026-10-14T05:31:11Z",
})

function usage(state: ReadState): ConnectionUsageResponse {
  if (state === "merged") return { items: [] }
  const projected = state === "projected"
  return {
    items: [
      {
        workspaceId: "ws_context",
        workspaceSlug: "context",
        workspaceName: "context",
        stat: projected ? "1 Linear team" : "",
        sources: projected
          ? [
              {
                path: "sources/linear/linear-40.md",
                provider: "linear",
                status: "ok",
                scopeSummary: "1 Linear team",
              },
            ]
          : [],
        pendingChanges: projected ? [] : state.open.map(pull),
      },
    ],
  }
}

function sources(state: ReadState): WorkspaceSourceListResponse {
  return {
    path: "sources",
    revision: null,
    fileError: null,
    items: [],
    canEdit: true,
    pendingChanges: typeof state === "object" ? state.open.map(pull) : [],
  }
}

/** One list query and the route that answers it. */
type ListQuery = {
  observer: (
    queryClient: QueryClient,
  ) => Pick<QueryObserver, "subscribe" | "refetch">
  path: string
  body: (state: ReadState) => object
}

const usedIn: ListQuery = {
  observer: (queryClient) =>
    new QueryObserver(
      queryClient,
      connectionUsageOptions("acme", "con_linear"),
    ),
  path: "/acme/api/v1/connectors/con_linear/workspaces",
  body: usage,
}

describe("refresh after a source pull request merges", () => {
  beforeAll(() => {
    server.listen({ onUnhandledFrame: "error" })
    restoreFetch = installRelativeFetch()
  })
  afterAll(() => {
    server.close()
    restoreFetch()
  })

  /** Observes one list query. `state(hit)` is the server answer per read. */
  async function observe(
    list: ListQuery,
    state: (hit: number) => ReadState,
    run: (probe: {
      hits: () => number
      refetch: () => Promise<unknown>
    }) => Promise<void>,
  ) {
    let hits = 0
    let firstRead = () => {}
    const read = new Promise<void>((resolve) => {
      firstRead = resolve
    })
    server.use(
      http.get(`http://localhost:3000${list.path}`, () => {
        hits += 1
        firstRead()
        return HttpResponse.json(list.body(state(hits)))
      }),
    )
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const observer = list.observer(queryClient)
    const unsubscribe = observer.subscribe(() => {})
    try {
      // A wait in real time: `vi.waitFor` would move the fake clock.
      await read
      await settleNetwork({ server })
      await run({ hits: () => hits, refetch: () => observer.refetch() })
    } finally {
      unsubscribe()
      queryClient.clear()
      vi.useRealTimers()
    }
  }

  // Read 1: the pull request is open. Read 2 (the user comes back after the
  // merge): neither the pull request nor the source. Read 3 on: the source.
  const afterMerge = (hit: number): ReadState =>
    hit === 1 ? { open: [40] } : hit === 2 ? "merged" : "projected"

  it("polls Used in until the merged source shows, then stops", async () => {
    await observe(usedIn, afterMerge, async ({ hits, refetch }) => {
      await refetch()
      expect(hits()).toBe(2)
      await advance(5_000)
      expect(hits()).toBe(3)

      // The window is 2 minutes: 5 s reads for 115 s more, then it stops.
      await advance(115_000)
      expect(hits()).toBeGreaterThan(20)
      await advance(10_000)
      const capped = hits()
      expect(capped).toBeLessThanOrEqual(27)
      await advance(10 * 60_000)
      expect(hits()).toBe(capped)
    })
  })

  it("polls the Sources list after a merge too", async () => {
    const sourcesList: ListQuery = {
      observer: (queryClient) =>
        new QueryObserver(
          queryClient,
          workspaceSourcesOptions("acme", "context"),
        ),
      path: "/acme/api/v1/workspaces/context/sources",
      body: sources,
    }
    await observe(sourcesList, afterMerge, async ({ hits, refetch }) => {
      await refetch()
      await advance(5_000)
      expect(hits()).toBe(3)
    })
  })

  // The merge step of a setup dialog reads the list with its own poll
  // (PullRequestsToMerge). It sees the pull request open, then the merge. The
  // user closes the dialog and opens Workspace settings, which reads the
  // same list. The app keeps a read fresh for 60 s, so the page does not read
  // again on mount: only the poll can show the merged source.
  it("polls the Sources list that opens after the setup dialog saw the merge", async () => {
    let hits = 0
    server.use(
      http.get(
        "http://localhost:3000/acme/api/v1/workspaces/context/sources",
        () => {
          hits += 1
          return HttpResponse.json(sources(afterMerge(hits)))
        },
      ),
    )
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    })
    try {
      const dialog = new QueryObserver(queryClient, {
        ...workspaceSourcesOptions("acme", "context"),
        refetchInterval: false,
      })
      const closeDialog = dialog.subscribe(() => {})
      await vi.waitFor(() => expect(hits).toBe(1))
      await dialog.refetch()
      expect(hits).toBe(2)
      closeDialog()

      const settings = new QueryObserver(
        queryClient,
        workspaceSourcesOptions("acme", "context"),
      )
      const closeSettings = settings.subscribe(() => {})
      await vi.advanceTimersByTimeAsync(5_000)
      expect(hits).toBe(3)
      closeSettings()
    } finally {
      queryClient.clear()
      vi.useRealTimers()
    }
  })

  it("polls when one of two open pull requests merges", async () => {
    await observe(
      usedIn,
      (hit) => (hit === 1 ? { open: [40, 41] } : { open: [41] }),
      async ({ hits, refetch }) => {
        await refetch()
        await advance(5_000)
        expect(hits()).toBe(3)
      },
    )
  })

  it("does not poll a list that had no open pull request", async () => {
    await observe(
      usedIn,
      () => "merged",
      async ({ hits, refetch }) => {
        await refetch()
        await advance(60_000)
        expect(hits()).toBe(2)
      },
    )
  })
})
