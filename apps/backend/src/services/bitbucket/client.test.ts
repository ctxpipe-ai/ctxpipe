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

beforeEach(() => {
  fake.tokens = new Map([["good", ["acme/web", "acme/api"]]])
  fake.withoutPullRequests.clear()
  fake.scopes = undefined
  fake.left = Number.POSITIVE_INFINITY
  fake.requests.length = 0
  fake.received.length = 0
  fake.gitChecks = 0
})

describe("verifyBitbucketToken", () => {
  it("accepts a token that reads the code and the pull requests, with two requests and no list", async () => {
    expect(await verifyBitbucketToken("good", "acme/web")).toBeNull()
    expect(fake.requests).toEqual(["branches acme/web", "list acme/web 1"])
  })

  it("refuses a wrong token, a repository out of reach, and a used-up hour", async () => {
    expect(await verifyBitbucketToken("wrong", "acme/web")).toContain(
      "does not accept this access token",
    )
    expect(await verifyBitbucketToken("good", "globex/web")).toContain(
      "cannot read globex/web",
    )
    fake.left = 0
    expect(await verifyBitbucketToken("good", "acme/web")).toContain(
      "no request left in this hour",
    )
  })

  it("names the missing scope", async () => {
    fake.withoutPullRequests.add("good")
    expect(await verifyBitbucketToken("good", "acme/web")).toContain(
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
  ])(
    "refuses the scopes %s when Bitbucket shows them",
    async (scopes, extra) => {
      fake.scopes = scopes
      expect(await verifyBitbucketToken("good", "acme/web")).toContain(
        `Remove these scopes from the token: ${extra}.`,
      )
    },
  )

  it.each([
    "repository, pullrequest",
    "read:repository:bitbucket, read:pullrequest:bitbucket",
  ])("accepts the scopes %s", async (scopes) => {
    fake.scopes = scopes
    expect(await verifyBitbucketToken("good", "acme/web")).toBeNull()
  })
})

describe("bitbucketGet", () => {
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
  it("asks only git when git gives the repository", async () => {
    expect(await bitbucketTokenReadsCode("good", "acme/web")).toBe(true)
    expect(fake.gitChecks).toBe(1)
    expect(fake.requests).toEqual([])
  })

  it("asks the API why git refused: out of reach, or a token that ended", async () => {
    expect(await bitbucketTokenReadsCode("good", "globex/web")).toBe(false)
    await expect(
      bitbucketTokenReadsCode("ended", "acme/web"),
    ).rejects.toBeInstanceOf(BitbucketUnauthorizedError)
  })

  it("throws for an outage of git, so that a private repository does not look out of reach", async () => {
    server.use(
      http.get("https://bitbucket.org/:workspace/:name/info/refs", () =>
        HttpResponse.text("", { status: 503 }),
      ),
    )
    await expect(bitbucketTokenReadsCode("good", "acme/web")).rejects.toThrow(
      "git 503",
    )
  })
})

describe("listBitbucketRepositories", () => {
  it("lists the workspace, and always the repository of the setup", async () => {
    expect(await listBitbucketRepositories("good", "acme/web")).toEqual([
      "acme/web",
      "acme/api",
    ])
    server.use(
      http.get("https://api.bitbucket.org/2.0/repositories/acme", () =>
        HttpResponse.json({ type: "error" }, { status: 403 }),
      ),
    )
    expect(await listBitbucketRepositories("good", "acme/web")).toEqual([
      "acme/web",
    ])
  })

  it("gives only the repository of the setup for a workspace with no other one", async () => {
    fake.tokens.set("good", [])
    expect(await listBitbucketRepositories("good", "acme/web")).toEqual([
      "acme/web",
    ])
  })
})
