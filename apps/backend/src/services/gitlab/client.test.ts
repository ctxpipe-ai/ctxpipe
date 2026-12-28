import { HttpResponse, http } from "msw"
import { afterEach, describe, expect, it, vi } from "vitest"

import { advanceTimersAndNetwork } from "../../../../../shared/msw-fake-timers.js"
import { useMswServer } from "../../../test/msw.js"
import {
  GitlabUnauthorizedError,
  gitlabTokenReadsCode,
  verifyGitlabToken,
} from "./client.js"

const API = "https://gitlab.com/api/v4"
const server = useMswServer()

/** GitLab with one token, its scopes, and the number of its projects. */
function gitlab(scopes: string[], projects = 1) {
  server.use(
    http.get(`${API}/personal_access_tokens/self`, ({ request }) =>
      request.headers.get("authorization") === "Bearer good"
        ? HttpResponse.json({
            id: 1,
            name: "ctxpipe",
            scopes,
            active: true,
            expires_at: "2027-06-30",
          })
        : HttpResponse.json({ message: "401 Unauthorized" }, { status: 401 }),
    ),
    http.get(`${API}/projects`, ({ request }) => {
      const { searchParams } = new URL(request.url)
      expect(searchParams.get("membership")).toBe("true")
      // Reporter reads the code of a private project; Guest does not.
      expect(searchParams.get("min_access_level")).toBe("20")
      return HttpResponse.json(Array.from({ length: projects }, () => ({})))
    }),
  )
}

afterEach(() => {
  vi.useRealTimers()
})

describe("verifyGitlabToken", () => {
  it("accepts a token with the two read scopes and gives its name and last day", async () => {
    gitlab(["read_repository", "read_api"])
    expect(await verifyGitlabToken("good")).toEqual({
      ok: true,
      name: "ctxpipe",
      expiresAt: "2027-06-30",
    })
  })

  it.each([
    [["api", "read_repository"], "Remove these scopes from the token: api."],
    [
      ["read_api", "read_repository", "write_repository"],
      "Remove these scopes from the token: write_repository.",
    ],
    [["read_api"], "Give the token these scopes: read_repository."],
  ])("refuses the scopes %j", async (scopes, reason) => {
    gitlab(scopes)
    expect(await verifyGitlabToken("good")).toEqual({
      ok: false,
      error: expect.stringContaining(reason),
    })
  })

  it("refuses a token that GitLab does not know, and one that reads no code", async () => {
    gitlab(["read_api", "read_repository"], 0)
    expect(await verifyGitlabToken("bad")).toEqual({
      ok: false,
      error: expect.stringContaining("does not accept this access token"),
    })
    expect(await verifyGitlabToken("good")).toEqual({
      ok: false,
      error: expect.stringContaining("cannot read the code of any project"),
    })
  })
})

describe("gitlabTokenReadsCode", () => {
  const branches = `${API}/projects/:path/repository/branches`

  it("asks for the branches of the full project path", async () => {
    server.use(
      http.get(branches, ({ params }) =>
        params.path === "acme/platform/web"
          ? HttpResponse.json([{ name: "main" }])
          : HttpResponse.json({}, { status: 404 }),
      ),
    )
    expect(await gitlabTokenReadsCode("good", "acme/platform/web")).toBe(true)
    expect(await gitlabTokenReadsCode("good", "acme/other")).toBe(false)
  })

  it("follows a renamed or moved project to its id, and no other redirect", async () => {
    const seen: string[] = []
    server.use(
      http.get(branches, ({ params }) => {
        seen.push(String(params.path))
        if (params.path === "42") return HttpResponse.json([])
        const to =
          params.path === "acme/old"
            ? `${API}/projects/42/repository/branches?per_page=1`
            : "https://gitlab.example.org/api/v4/projects/42/repository/branches"
        return new HttpResponse(null, {
          status: 301,
          headers: { location: to },
        })
      }),
    )
    expect(await gitlabTokenReadsCode("good", "acme/old")).toBe(true)
    await expect(gitlabTokenReadsCode("good", "acme/other")).rejects.toThrow(
      "GitLab project check failed (301)",
    )
    expect(seen).toEqual(["acme/old", "42", "acme/other"])
  })

  it("throws for a refused token and for an outage, which are not a missing project", async () => {
    server.use(
      http.get(branches, () => HttpResponse.json({}, { status: 401 }), {
        once: true,
      }),
      http.get(branches, () => HttpResponse.json({}, { status: 502 })),
    )
    await expect(gitlabTokenReadsCode("bad", "acme/web")).rejects.toThrow(
      GitlabUnauthorizedError,
    )
    await expect(gitlabTokenReadsCode("good", "acme/web")).rejects.toThrow(
      "GitLab project check failed (502)",
    )
  })

  it("waits for the time of a rate limit and sends the request again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    let calls = 0
    server.use(
      http.get(branches, () => {
        calls += 1
        return calls === 1
          ? new HttpResponse(null, {
              status: 429,
              headers: { "retry-after": "20" },
            })
          : HttpResponse.json([])
      }),
    )
    const read = gitlabTokenReadsCode("good", "acme/web")
    await advanceTimersAndNetwork({ server, vi }, 19_000)
    expect(calls).toBe(1)
    await advanceTimersAndNetwork({ server, vi }, 1_000)
    expect(await read).toBe(true)
    expect(calls).toBe(2)
  })
})
