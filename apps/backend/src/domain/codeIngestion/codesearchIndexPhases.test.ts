import { HttpResponse, http } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY } from "../../lib/memoryFitError.js"
import {
  CodesearchAdmissionBusyError,
  codesearchIndexCloneCheckout,
  codesearchIndexMergeScip,
  codesearchIndexScipLang,
  codesearchIndexZoekt,
} from "./codesearchIndexPhases.js"
import { RepositoryGoneError } from "./repositoryGone.js"

// A fetch failure is retryable, so the retry helper waits out about 111 s of
// backoff (11 attempts) before the phase catch remaps the error. It waits
// with node:timers/promises, which fake timers do not control, so here each
// wait ends at once.
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setTimeout: async <T>(_ms?: number, value?: T) => value,
}))

const server = useMswServer()
const base = "http://codesearch.test"

beforeEach(() => {
  vi.stubEnv("AUTH_SECRET", "test-only-auth-secret-with-at-least-32-characters")
  vi.stubEnv("CODESEARCH_URL", base)
  vi.stubEnv(
    "DATABASE_URL",
    "postgresql://ctxpipe:ctxpipe@127.0.0.1:5433/ctxpipe",
  )
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/**
 * An error for a handler to throw. MSW 3 gives it to `fetch` as the cause of
 * a `TypeError("fetch failed")`, the shape of a real network error of undici.
 */
function nodeError(message: string, code: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException
  error.code = code
  error.errno = -5
  return error
}

describe("codesearchIndexZoekt", () => {
  it("rewrites a fetch failure to the memory-fit message after the retries", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    let attempts = 0
    server.use(
      http.post(`${base}/:repositoryId/index/zoekt`, () => {
        attempts += 1
        throw nodeError("fetch failed", "EIO")
      }),
    )
    await expect(
      codesearchIndexZoekt({ repositoryId: "repo_1", orgId: "org_1" }),
    ).rejects.toThrow(CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY)
    expect(attempts).toBe(11)
  })

  it("rewrites an ECONNRESET cause to the memory-fit message after the retries", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    let attempts = 0
    server.use(
      http.post(`${base}/:repositoryId/index/zoekt`, () => {
        attempts += 1
        const error = nodeError("upstream closed", "EIO")
        error.cause = nodeError("read ECONNRESET", "ECONNRESET")
        throw error
      }),
    )
    await expect(
      codesearchIndexZoekt({ repositoryId: "repo_1", orgId: "org_1" }),
    ).rejects.toThrow(CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY)
    expect(attempts).toBe(11)
  })

  it("rewrites HTTP 500 exit 137 bodies to the memory-fit message", async () => {
    server.use(
      http.post(`${base}/:repositoryId/index/zoekt`, () =>
        HttpResponse.json(
          { error: "Command failed with exit code 137\nstderr: Killed" },
          { status: 500 },
        ),
      ),
    )
    await expect(
      codesearchIndexZoekt({ repositoryId: "repo_1", orgId: "org_1" }),
    ).rejects.toThrow(CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY)
  })

  it("throws CodesearchAdmissionBusyError on HTTP 429 without mapping to memory-fit", async () => {
    server.use(
      http.post(`${base}/:repositoryId/index/zoekt`, () =>
        HttpResponse.json(
          { error: "Index pipeline capacity exceeded" },
          { status: 429 },
        ),
      ),
    )
    await expect(
      codesearchIndexZoekt({ repositoryId: "repo_1", orgId: "org_1" }),
    ).rejects.toBeInstanceOf(CodesearchAdmissionBusyError)
  })

  it("throws RepositoryGoneError when codesearch says the repository is gone", async () => {
    server.use(
      http.post(`${base}/:repositoryId/index/zoekt`, () =>
        HttpResponse.json(
          {
            error: "Repository not found or access denied",
            code: "repository_not_found",
          },
          { status: 404 },
        ),
      ),
    )
    await expect(
      codesearchIndexZoekt({ repositoryId: "repo_1", orgId: "org_1" }),
    ).rejects.toBeInstanceOf(RepositoryGoneError)
  })
})

// A sandbox index run holds the time of each SCIP indexer, so the Zoekt
// phase answers 202 and the backend reads it back, as for a SCIP language.
// An older codesearch answers 200 when the phase is done: the backend takes
// both, so the deploy order of the two does not matter.
describe("codesearchIndexZoekt when the phase is accepted", () => {
  it("returns when an older codesearch answers 200, with no read back", async () => {
    let polls = 0
    server.use(
      http.post(`${base}/:repositoryId/index/zoekt`, () =>
        HttpResponse.json({ ok: true }),
      ),
      http.get(`${base}/:repositoryId/index/zoekt`, () => {
        polls += 1
        return HttpResponse.json({ status: "succeeded" })
      }),
    )
    await expect(
      codesearchIndexZoekt({ repositoryId: "repo_1", orgId: "org_1" }),
    ).resolves.toBeUndefined()
    expect(polls).toBe(0)
  })

  it("asks for 202, waits out a headers timeout and returns when the phase succeeds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    let polls = 0
    let prefer: string | null = null
    server.use(
      http.post(`${base}/:repositoryId/index/zoekt`, ({ request }) => {
        prefer = request.headers.get("prefer")
        return HttpResponse.json(
          { ok: true, status: "running" },
          { status: 202 },
        )
      }),
      http.get(`${base}/:repositoryId/index/zoekt`, () => {
        polls += 1
        if (polls === 1) return HttpResponse.json({ status: "running" })
        if (polls === 2) {
          const error = nodeError("fetch failed", "UND_ERR_HEADERS_TIMEOUT")
          error.cause = nodeError(
            "Headers Timeout Error",
            "UND_ERR_HEADERS_TIMEOUT",
          )
          throw error
        }
        return HttpResponse.json({ status: "succeeded" })
      }),
    )
    await expect(
      codesearchIndexZoekt({ repositoryId: "repo_1", orgId: "org_1" }),
    ).resolves.toBeUndefined()
    // codesearch answers 202 only to a client that asks for it (RFC 7240).
    expect(prefer).toBe("respond-async")
    expect(polls).toBe(3)
  })

  it("throws the error of a failed phase, with the memory-fit message for a memory failure", async () => {
    server.use(
      http.post(`${base}/:repositoryId/index/zoekt`, () =>
        HttpResponse.json({ ok: true, status: "running" }, { status: 202 }),
      ),
      http.get(`${base}/:repositoryId/index/zoekt`, () =>
        HttpResponse.json({
          status: "failed",
          error: "The index run did not end before its deadline",
        }),
      ),
    )
    await expect(
      codesearchIndexZoekt({ repositoryId: "repo_1", orgId: "org_1" }),
    ).rejects.toThrow("The index run did not end before its deadline")

    server.use(
      http.get(`${base}/:repositoryId/index/zoekt`, () =>
        HttpResponse.json({
          status: "failed",
          error: "zoekt-index failed with exit code 137",
        }),
      ),
    )
    await expect(
      codesearchIndexZoekt({ repositoryId: "repo_1", orgId: "org_1" }),
    ).rejects.toThrow(CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY)
  })

  it("throws when codesearch lost the phase", async () => {
    server.use(
      http.post(`${base}/:repositoryId/index/zoekt`, () =>
        HttpResponse.json({ ok: true, status: "running" }, { status: 202 }),
      ),
      http.get(`${base}/:repositoryId/index/zoekt`, () =>
        HttpResponse.json({ error: "not started" }, { status: 404 }),
      ),
    )
    await expect(
      codesearchIndexZoekt({ repositoryId: "repo_1", orgId: "org_1" }),
    ).rejects.toThrow("codesearch index zoekt status was lost")
  })
})

describe("codesearchIndexCloneCheckout", () => {
  const checkout = {
    targetHash: "b".repeat(40),
    ingestMode: "partial" as const,
    changedPaths: ["a.txt"],
    deletedPaths: [],
    renames: [],
  }

  // The first clone of a large repository takes minutes, and codesearch
  // closes a request with no answer after 10 s (CTX-1985).
  it("asks for 202 and reads the clone of its target and base back", async () => {
    let prefer: string | null = null
    const reads: string[] = []
    server.use(
      http.post(`${base}/:repositoryId/index/clone-checkout`, ({ request }) => {
        prefer = request.headers.get("prefer")
        return HttpResponse.json(
          { ok: true, status: "running" },
          { status: 202 },
        )
      }),
      http.get(`${base}/:repositoryId/index/clone-checkout`, ({ request }) => {
        reads.push(new URL(request.url).search)
        if (reads.length === 1) return HttpResponse.json({ status: "running" })
        return HttpResponse.json({ status: "succeeded", checkout })
      }),
    )
    await expect(
      codesearchIndexCloneCheckout(
        { repositoryId: "repo_1", orgId: "org_1" },
        { targetHash: "b".repeat(40), fromHash: "a".repeat(40) },
      ),
    ).resolves.toEqual(checkout)
    expect(prefer).toBe("respond-async")
    expect(reads).toEqual([
      `?targetHash=${"b".repeat(40)}&fromHash=${"a".repeat(40)}`,
      `?targetHash=${"b".repeat(40)}&fromHash=${"a".repeat(40)}`,
    ])
  })

  it("returns the answer of an older codesearch, with no read back", async () => {
    let reads = 0
    server.use(
      http.post(`${base}/:repositoryId/index/clone-checkout`, () =>
        HttpResponse.json({ ok: true, ...checkout }),
      ),
      http.get(`${base}/:repositoryId/index/clone-checkout`, () => {
        reads += 1
        return HttpResponse.json({ status: "succeeded", checkout })
      }),
    )
    await expect(
      codesearchIndexCloneCheckout(
        { repositoryId: "repo_1", orgId: "org_1" },
        {},
      ),
    ).resolves.toEqual(checkout)
    expect(reads).toBe(0)
  })

  it("throws the git error of a failed clone", async () => {
    server.use(
      http.post(`${base}/:repositoryId/index/clone-checkout`, () =>
        HttpResponse.json({ ok: true, status: "running" }, { status: 202 }),
      ),
      http.get(`${base}/:repositoryId/index/clone-checkout`, () =>
        HttpResponse.json({
          status: "failed",
          error: "fatal: could not read Username for 'https://git.example'",
        }),
      ),
    )
    await expect(
      codesearchIndexCloneCheckout(
        { repositoryId: "repo_1", orgId: "org_1" },
        {},
      ),
    ).rejects.toThrow("could not read Username")
  })
})

describe("codesearchIndexScipLang", () => {
  it("rewrites a fetch failure to the memory-fit message after the retries", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    let attempts = 0
    server.use(
      http.post(`${base}/:repositoryId/index/scip/:language`, () => {
        attempts += 1
        throw nodeError("fetch failed", "EIO")
      }),
    )
    await expect(
      codesearchIndexScipLang(
        { repositoryId: "repo_1", orgId: "org_1" },
        "go",
        ["go"],
      ),
    ).rejects.toThrow(CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY)
    expect(attempts).toBe(11)
  })

  it("rewrites an ECONNRESET cause to the memory-fit message after the retries", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    let attempts = 0
    server.use(
      http.post(`${base}/:repositoryId/index/scip/:language`, () => {
        attempts += 1
        const error = nodeError("upstream closed", "EIO")
        error.cause = nodeError("read ECONNRESET", "ECONNRESET")
        throw error
      }),
    )
    await expect(
      codesearchIndexScipLang(
        { repositoryId: "repo_1", orgId: "org_1" },
        "go",
        ["go"],
      ),
    ).rejects.toThrow(CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY)
    expect(attempts).toBe(11)
  })

  it("rewrites HTTP 500 exit 137 bodies to the memory-fit message", async () => {
    server.use(
      http.post(`${base}/:repositoryId/index/scip/:language`, () =>
        HttpResponse.json(
          { error: "Command failed with exit code 137\nstderr: Killed" },
          { status: 500 },
        ),
      ),
    )
    await expect(
      codesearchIndexScipLang(
        { repositoryId: "repo_1", orgId: "org_1" },
        "go",
        ["go"],
      ),
    ).rejects.toThrow(CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY)
  })
})

describe("codesearchIndexScipLang when the phase is accepted", () => {
  it("waits out a headers timeout and returns when the phase succeeds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    let polls = 0
    server.use(
      http.post(`${base}/:repositoryId/index/scip/:language`, () =>
        HttpResponse.json({ ok: true, status: "running" }, { status: 202 }),
      ),
      http.get(`${base}/:repositoryId/index/scip/:language`, () => {
        polls += 1
        if (polls === 1) {
          const error = nodeError("fetch failed", "UND_ERR_HEADERS_TIMEOUT")
          error.cause = nodeError(
            "Headers Timeout Error",
            "UND_ERR_HEADERS_TIMEOUT",
          )
          throw error
        }
        return HttpResponse.json({ status: "succeeded" })
      }),
    )
    await expect(
      codesearchIndexScipLang(
        { repositoryId: "repo_1", orgId: "org_1" },
        "typescript",
        ["typescript"],
      ),
    ).resolves.toEqual({})
    expect(polls).toBe(2)
  })

  it("returns the incomplete-shard note from a settled phase", async () => {
    server.use(
      http.post(`${base}/:repositoryId/index/scip/:language`, () =>
        HttpResponse.json({ ok: true, status: "running" }, { status: 202 }),
      ),
      http.get(`${base}/:repositoryId/index/scip/:language`, () =>
        HttpResponse.json({
          status: "succeeded",
          issue: "1 of 44 projects could not be indexed",
        }),
      ),
    )
    await expect(
      codesearchIndexScipLang(
        { repositoryId: "repo_1", orgId: "org_1" },
        "typescript",
        ["typescript"],
      ),
    ).resolves.toEqual({
      issue: "1 of 44 projects could not be indexed",
    })
  })
})

describe("codesearchIndexScipLang result", () => {
  it("returns the public issue of an incomplete shard", async () => {
    server.use(
      http.post(`${base}/:repositoryId/index/scip/:language`, () =>
        HttpResponse.json({ ok: true, issue: "1 of 3 projects failed" }),
      ),
    )
    await expect(
      codesearchIndexScipLang(
        { repositoryId: "repo_1", orgId: "org_1" },
        "typescript",
        ["typescript"],
      ),
    ).resolves.toEqual({ issue: "1 of 3 projects failed" })
  })
})

describe("codesearchIndexMergeScip", () => {
  // The merge and the upload of a large index can pass the 10 s after which
  // codesearch closes a request (CTX-2068).
  it("asks for 202 and reads the shard count of the merge back", async () => {
    let prefer: string | null = null
    let reads = 0
    server.use(
      http.post(`${base}/:repositoryId/index/merge-scip`, ({ request }) => {
        prefer = request.headers.get("prefer")
        return HttpResponse.json(
          { ok: true, status: "running" },
          { status: 202 },
        )
      }),
      http.get(`${base}/:repositoryId/index/merge-scip`, () => {
        reads += 1
        if (reads === 1) return HttpResponse.json({ status: "running" })
        return HttpResponse.json({ status: "succeeded", shardCount: 3 })
      }),
    )
    await expect(
      codesearchIndexMergeScip({ repositoryId: "repo_1", orgId: "org_1" }, [
        "go",
      ]),
    ).resolves.toEqual({ shardCount: 3 })
    expect(prefer).toBe("respond-async")
    expect(reads).toBe(2)
  })

  it("sends an empty languagesToMerge array so merge omits leftover shards", async () => {
    let body: unknown
    server.use(
      http.post(
        `${base}/:repositoryId/index/merge-scip`,
        async ({ request }) => {
          body = await request.json()
          return HttpResponse.json({ ok: true, shardCount: 0 })
        },
      ),
    )

    await expect(
      codesearchIndexMergeScip(
        { repositoryId: "repo_1", orgId: "org_1" },
        ["go", "typescript"],
        [],
      ),
    ).resolves.toEqual({ ok: true, shardCount: 0 })
    expect(body).toEqual({
      detectedLanguages: ["go", "typescript"],
      languagesToMerge: [],
    })
  })

  it("omits languagesToMerge when the caller does not override shards", async () => {
    let body: unknown
    server.use(
      http.post(
        `${base}/:repositoryId/index/merge-scip`,
        async ({ request }) => {
          body = await request.json()
          return HttpResponse.json({ ok: true, shardCount: 1 })
        },
      ),
    )

    await expect(
      codesearchIndexMergeScip({ repositoryId: "repo_1", orgId: "org_1" }, [
        "go",
      ]),
    ).resolves.toEqual({ ok: true, shardCount: 1 })
    expect(body).toEqual({ detectedLanguages: ["go"] })
  })
})
