import { HttpResponse, http } from "msw"
import { beforeEach, describe, expect, it } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { bitbucketApi } from "../../test/bitbucket-api.js"
import {
  BitbucketRateLimitError,
  BitbucketUnauthorizedError,
  bitbucketGet,
  bitbucketTokenReadsCode,
  listBitbucketRepositories,
  verifyBitbucketToken,
} from "./client.js"

const { fake, handlers } = bitbucketApi()
const server = useMswServer(...handlers)

let left = 0
/** The requests that the connection still has. */
const take = async () => {
  left -= 1
  return left >= 0
}

beforeEach(() => {
  left = 5
  fake.tokens = new Map([["good", ["acme/web", "acme/api"]]])
  fake.withoutPullRequests.clear()
  fake.scopes = undefined
  fake.left = Number.POSITIVE_INFINITY
  fake.requests.length = 0
  fake.received.length = 0
  fake.gitChecks = 0
})

describe("verifyBitbucketToken", () => {
  const take = async () => true

  it("accepts a token that reads the code and the pull requests, with two requests and no list", async () => {
    expect(await verifyBitbucketToken("good", "acme/web", take)).toBeNull()
    expect(fake.requests).toEqual(["branches acme/web", "list acme/web 1"])
  })

  it("refuses a wrong token, a repository out of reach, and a used-up hour", async () => {
    expect(await verifyBitbucketToken("wrong", "acme/web", take)).toContain(
      "does not accept this access token",
    )
    expect(await verifyBitbucketToken("good", "globex/web", take)).toContain(
      "cannot read globex/web",
    )
    fake.left = 0
    expect(await verifyBitbucketToken("good", "acme/web", take)).toContain(
      "no request left for ctxpipe in this hour",
    )
  })

  it("names the missing scope", async () => {
    fake.withoutPullRequests.add("good")
    expect(await verifyBitbucketToken("good", "acme/web", take)).toContain(
      "scope to read pull requests",
    )
  })

  it.each([
    ["repository, pullrequest:write", "pullrequest:write"],
    ["repository:admin, pullrequest", "repository:admin"],
    [
      "read:repository:bitbucket, write:repository:bitbucket",
      "write:repository:bitbucket",
    ],
    // ctxpipe does not need these, also when they only read.
    ["repository, pullrequest, email", "email"],
    ["account, repository, pullrequest", "account"],
    ["read:repository:bitbucket, read:user:bitbucket", "read:user:bitbucket"],
    // These two write, and their names do not say it.
    ["repository, pullrequest, webhook", "webhook"],
    ["repository, pullrequest, pipeline:variable", "pipeline:variable"],
  ])(
    "refuses the scopes %s when Bitbucket shows them",
    async (scopes, extra) => {
      fake.scopes = scopes
      expect(await verifyBitbucketToken("good", "acme/web", take)).toContain(
        `Remove these scopes from the token: ${extra}.`,
      )
    },
  )

  it.each([
    "repository, pullrequest",
    "read:repository:bitbucket, read:pullrequest:bitbucket",
  ])("accepts the scopes %s", async (scopes) => {
    fake.scopes = scopes
    expect(await verifyBitbucketToken("good", "acme/web", take)).toBeNull()
  })
})

describe("bitbucketGet", () => {
  // "Bearer authentication removes the need to provide the Atlassian email tied
  // to the API token": https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/
  it("sends an API token as a Bearer token, with no email address", async () => {
    let authorization: string | null = null
    server.use(
      http.get("https://api.bitbucket.org/2.0/who", ({ request }) => {
        authorization = request.headers.get("authorization")
        return HttpResponse.json({})
      }),
    )
    await bitbucketGet("ATATT-api-token", "/who")
    expect(authorization).toBe("Bearer ATATT-api-token")
  })

  it("follows no redirect, so the token stays on the API host", async () => {
    let elsewhere = 0
    server.use(
      http.get("https://api.bitbucket.org/2.0/moved", () =>
        HttpResponse.text("", {
          status: 302,
          headers: { location: "https://other.example.org/moved" },
        }),
      ),
      http.get("https://other.example.org/moved", () => {
        elsewhere += 1
        return HttpResponse.json({})
      }),
    )
    expect((await bitbucketGet("good", "/moved")).status).toBe(302)
    expect(elsewhere).toBe(0)
  })

  it("does not wait at a rate limit, and shows no token in an error", async () => {
    fake.left = 0
    const limited = await bitbucketGet("good", "/repositories/acme").catch(
      (error: unknown) => error,
    )
    expect(limited).toBeInstanceOf(BitbucketRateLimitError)
    const refused = await bitbucketGet(
      "secret-value",
      "/repositories/acme",
    ).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(BitbucketUnauthorizedError)
    expect(String((refused as Error).stack)).not.toContain("secret-value")
  })
})

describe("bitbucketTokenReadsCode", () => {
  it("counts only the API request, and sends none when the hour is used up", async () => {
    expect(await bitbucketTokenReadsCode("good", "acme/web", take)).toBe(true)
    expect(left).toBe(5)
    expect(await bitbucketTokenReadsCode("good", "globex/web", take)).toBe(
      false,
    )
    expect(left).toBe(4)
    left = 0
    fake.requests.length = 0
    await expect(
      bitbucketTokenReadsCode("good", "globex/web", take),
    ).rejects.toBeInstanceOf(BitbucketRateLimitError)
    expect(fake.requests).toEqual([])
  })

  it("asks only git when git gives the repository", async () => {
    expect(await bitbucketTokenReadsCode("good", "acme/web", take)).toBe(true)
    expect(fake.gitChecks).toBe(1)
    expect(fake.requests).toEqual([])
  })

  it("asks the API why git refused: out of reach, or a token that ended", async () => {
    expect(await bitbucketTokenReadsCode("good", "globex/web", take)).toBe(
      false,
    )
    await expect(
      bitbucketTokenReadsCode("ended", "acme/web", take),
    ).rejects.toBeInstanceOf(BitbucketUnauthorizedError)
  })

  it("throws for an outage of git, so that a private repository does not look out of reach", async () => {
    server.use(
      http.get("https://bitbucket.org/:workspace/:name/info/refs", () =>
        HttpResponse.text("", { status: 503 }),
      ),
    )
    await expect(
      bitbucketTokenReadsCode("good", "acme/web", take),
    ).rejects.toThrow("git check failed (503)")
  })
})

describe("listBitbucketRepositories", () => {
  it("lists the workspace, and always the repository of the setup", async () => {
    expect(await listBitbucketRepositories("good", "acme/web", take)).toEqual([
      "acme/web",
      "acme/api",
    ])
    server.use(
      http.get("https://api.bitbucket.org/2.0/repositories/acme", () =>
        HttpResponse.json({ type: "error" }, { status: 403 }),
      ),
    )
    expect(await listBitbucketRepositories("good", "acme/web", take)).toEqual([
      "acme/web",
    ])
  })

  it("gives only the repository of the setup for a workspace with no other one", async () => {
    fake.tokens.set("good", [])
    expect(await listBitbucketRepositories("good", "acme/web", take)).toEqual([
      "acme/web",
    ])
  })
})
